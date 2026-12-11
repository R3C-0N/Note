//! Collage d'images et annulation des collages (décisions du 27/11/2026,
//! section 8, `docs/decisions-2026-11-27.md`).
//!
//! - **Canal d'octets** : la commande `paste_image` reçoit l'image en corps
//!   binaire (`tauri::ipc::Request`, `InvokeBody::Raw`). `Request` n'a pas
//!   d'implémentation specta : la commande est servie par un second
//!   gestionnaire, aiguillé par nom ([`crate::invoke_handler`]), et son
//!   enveloppe TypeScript est écrite à la main (`ui/src/lib/pasteTransport.ts`).
//!   Aucun nom n'est transmis : workspace, page et confirmation passent en
//!   en-têtes ; le format vient de la signature des octets (note-core).
//! - **Annulation** : chaque fichier créé par un collage (ou un dépôt en copie
//!   sur l'éditeur) reçoit un **jeton** ([`PasteRegistry`], en mémoire, par
//!   workspace ouvert). Le front ne renvoie que ce jeton, jamais un chemin.
//!   Annuler met le fichier de côté dans `.note/paste-undo/<jeton>/` (s'il est
//!   inchangé, au même chemin, sans autre page qui y renvoie) ; rétablir le
//!   remet en place. Les fichiers mis de côté sont **purgés dans la corbeille
//!   Windows**, jamais de suppression définitive ([`crate::recycle`]) : jeton relâché (`releasePastes`), jeton évincé
//!   (plus de [`MAX_PASTES`]), fermeture du workspace, et à l'ouverture (reste
//!   d'une session interrompue).

use std::collections::{HashMap, VecDeque};
use std::path::Path;
use std::sync::{Arc, Mutex};

use note_core::FileStamp;
use note_core::paste::{CONFIRM_PASTE_BYTES, MAX_PASTE_BYTES};
use uuid::Uuid;

use crate::error::{AppError, AppResult, ErrorKind};

/// Nom IPC de la commande à corps binaire (`ui/src/lib/pasteTransport.ts`).
pub const PASTE_IMAGE_COMMAND: &str = "paste_image";
/// En-tête : id du workspace attendu.
pub const HEADER_WORKSPACE: &str = "x-note-workspace";
/// En-tête : id de la page qui reçoit l'image.
pub const HEADER_PAGE: &str = "x-note-page";
/// En-tête : `1` si l'utilisateur a confirmé un collage de plus de 50 Mo.
pub const HEADER_CONFIRMED: &str = "x-note-confirmed-large";

/// Jetons gardés au plus par workspace (les plus anciens sont évincés, et
/// leur fichier mis de côté purgé).
pub const MAX_PASTES: usize = 200;

/// Mise au rebut d'un fichier mis de côté (corbeille ; remplaçable en test).
pub type Discard = Arc<dyn Fn(&Path) -> std::io::Result<()> + Send + Sync>;

/// Mise au rebut par défaut : corbeille Windows, jamais de suppression
/// définitive ([`crate::recycle::recycle`] : en cas de doute, erreur et
/// fichier gardé).
pub fn default_discard() -> Discard {
    Arc::new(crate::recycle::recycle)
}

/// Refuse un collage trop gros, ou de plus de 50 Mo sans confirmation.
pub fn check_paste_size(len: u64, confirmed: bool) -> AppResult<()> {
    if len == 0 {
        return Err(AppError::new(ErrorKind::InvalidInput, "image collée vide"));
    }
    if len > MAX_PASTE_BYTES {
        return Err(AppError::new(
            ErrorKind::InvalidImport,
            format!(
                "image collée trop volumineuse ({} Mo, au plus {} Mo)",
                len.div_ceil(1 << 20),
                MAX_PASTE_BYTES >> 20
            ),
        ));
    }
    if len > CONFIRM_PASTE_BYTES && !confirmed {
        return Err(AppError::new(
            ErrorKind::InvalidInput,
            format!(
                "collage de {} Mo non confirmé (au-delà de {} Mo)",
                len.div_ceil(1 << 20),
                CONFIRM_PASTE_BYTES >> 20
            ),
        ));
    }
    Ok(())
}

/// Uuid lu dans l'en-tête `name`, sinon `invalidInput`.
pub fn header_uuid(headers: &tauri::http::HeaderMap, name: &str) -> AppResult<Uuid> {
    headers
        .get(name)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| Uuid::parse_str(v.trim()).ok())
        .ok_or_else(|| {
            AppError::new(
                ErrorKind::InvalidInput,
                format!("en-tête « {name} » absent ou invalide"),
            )
        })
}

/// `true` si l'en-tête de confirmation vaut `1`.
pub fn header_confirmed(headers: &tauri::http::HeaderMap) -> bool {
    headers
        .get(HEADER_CONFIRMED)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.trim() == "1")
}

/// Fichier créé par un collage (ou un dépôt en copie sur l'éditeur).
#[derive(Debug, Clone)]
pub struct PasteEntry {
    /// Page qui a reçu le lien.
    pub page: Uuid,
    /// Id actuel de la pièce jointe (uuid v5 du chemin).
    pub att: Uuid,
    /// Chemin relatif actuel.
    pub rel: String,
    /// Nom du fichier (dernier composant de `rel`).
    pub name: String,
    /// Empreinte prise à la création.
    pub stamp: FileStamp,
    /// `true` : mis de côté (`.note/paste-undo/<jeton>/`) par une annulation.
    pub stashed: bool,
    /// `true` : modifié pendant l'annulation et resté de côté (marqueur
    /// « à garder ») : jamais purgé, ni à l'éviction ni au relâchement.
    pub pinned: bool,
    /// `true` : une annulation ou un rétablissement est en cours sur ce jeton
    /// (deux Ctrl+Z concurrents : le second répond `busy`).
    pub busy: bool,
}

impl PasteEntry {
    /// Fichier à envoyer à la corbeille quand le jeton disparaît.
    pub fn purgeable(&self) -> bool {
        self.stashed && !self.pinned
    }
}

/// Jetons des collages du workspace ouvert (feuille : jamais d'autre verrou
/// pris en le tenant, sauf celui du store pendant une annulation).
#[derive(Debug, Default)]
pub struct PasteRegistry {
    entries: HashMap<Uuid, PasteEntry>,
    order: VecDeque<Uuid>,
}

impl PasteRegistry {
    /// Enregistre `entry` sous un nouveau jeton ; renvoie le jeton et les
    /// entrées évincées au-delà de [`MAX_PASTES`] (à purger si
    /// [`PasteEntry::purgeable`] ; une entrée occupée n'est jamais évincée).
    pub fn insert(&mut self, entry: PasteEntry) -> (Uuid, Vec<(Uuid, PasteEntry)>) {
        let token = Uuid::new_v4();
        self.entries.insert(token, entry);
        self.order.push_back(token);
        let mut evicted = Vec::new();
        while self.order.len() > MAX_PASTES {
            let Some(pos) = self
                .order
                .iter()
                .position(|t| self.entries.get(t).is_none_or(|e| !e.busy))
            else {
                break;
            };
            if let Some(old) = self.order.remove(pos)
                && let Some(e) = self.entries.remove(&old)
            {
                evicted.push((old, e));
            }
        }
        (token, evicted)
    }

    /// Prend le jeton pour une annulation ou un rétablissement : copie de
    /// l'entrée, marquée `busy` ; `Err(true)` si elle l'est déjà, `Err(false)`
    /// si le jeton est inconnu. Rendre par [`Self::release_busy`].
    pub fn begin(&mut self, token: &Uuid) -> Result<PasteEntry, bool> {
        match self.entries.get_mut(token) {
            Some(e) if e.busy => Err(true),
            Some(e) => {
                e.busy = true;
                Ok(e.clone())
            }
            None => Err(false),
        }
    }

    /// Fin d'une annulation ou d'un rétablissement (`update` appliqué d'abord).
    pub fn release_busy(&mut self, token: &Uuid, update: impl FnOnce(&mut PasteEntry)) {
        if let Some(e) = self.entries.get_mut(token) {
            update(e);
            e.busy = false;
        }
    }

    pub fn get(&self, token: &Uuid) -> Option<&PasteEntry> {
        self.entries.get(token)
    }

    pub fn get_mut(&mut self, token: &Uuid) -> Option<&mut PasteEntry> {
        self.entries.get_mut(token)
    }

    pub fn remove(&mut self, token: &Uuid) -> Option<PasteEntry> {
        self.order.retain(|t| t != token);
        self.entries.remove(token)
    }

    pub fn len(&self) -> usize {
        self.entries.len()
    }

    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }
}

/// Mise à jour appliquée à l'entrée quand la garde la rend.
type BusyUpdate = Box<dyn FnOnce(&mut PasteEntry) + Send>;

/// Garde « en cours » d'un jeton : le rend au registre (`busy = false`, mise à
/// jour éventuelle appliquée) quand elle est lâchée, **panique comprise** :
/// un jeton n'est jamais bloqué.
pub struct BusyGuard<'a> {
    reg: &'a Mutex<PasteRegistry>,
    token: Uuid,
    update: Option<BusyUpdate>,
}

impl BusyGuard<'_> {
    /// Mise à jour à appliquer à l'entrée au moment de la rendre.
    pub fn on_release(&mut self, f: impl FnOnce(&mut PasteEntry) + Send + 'static) {
        self.update = Some(Box::new(f));
    }
}

impl Drop for BusyGuard<'_> {
    fn drop(&mut self) {
        let update = self.update.take();
        let mut reg = self.reg.lock().unwrap_or_else(|e| e.into_inner());
        reg.release_busy(&self.token, |e| {
            if let Some(f) = update {
                f(e);
            }
        });
    }
}

/// Prend `token` (voir [`PasteRegistry::begin`]) sous une [`BusyGuard`].
pub fn begin_busy(
    reg: &Mutex<PasteRegistry>,
    token: Uuid,
) -> Result<(PasteEntry, BusyGuard<'_>), bool> {
    let entry = reg
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .begin(&token)?;
    Ok((
        entry,
        BusyGuard {
            reg,
            token,
            update: None,
        },
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(n: u8) -> PasteEntry {
        PasteEntry {
            page: Uuid::nil(),
            att: Uuid::nil(),
            rel: format!("{n}.png"),
            name: format!("{n}.png"),
            stamp: FileStamp {
                len: 1,
                modified: None,
                hash: None,
            },
            stashed: false,
            pinned: false,
            busy: false,
        }
    }

    #[test]
    fn registry_evicts_oldest_beyond_cap() {
        let mut r = PasteRegistry::default();
        let first = r.insert(entry(0)).0;
        for i in 1..MAX_PASTES {
            assert!(r.insert(entry(i as u8)).1.is_empty());
        }
        let (_, evicted) = r.insert(entry(255));
        assert_eq!(evicted.len(), 1);
        assert_eq!(evicted[0].0, first);
        assert_eq!(r.len(), MAX_PASTES);
        assert!(r.get(&first).is_none());
    }

    #[test]
    fn busy_entries_are_exclusive_and_never_evicted() {
        let mut r = PasteRegistry::default();
        let t = r.insert(entry(0)).0;
        assert!(r.begin(&t).is_ok());
        assert!(r.begin(&t).unwrap_err(), "second Ctrl+Z concurrent");
        assert!(!r.begin(&Uuid::new_v4()).unwrap_err());
        for i in 0..MAX_PASTES {
            let (_, evicted) = r.insert(entry(i as u8));
            assert!(
                evicted.iter().all(|(old, _)| *old != t),
                "entrée occupée évincée"
            );
        }
        assert!(r.get(&t).is_some());
        r.release_busy(&t, |e| e.stashed = true);
        assert!(r.begin(&t).is_ok());
        // Garde RAII : rendu même après une panique.
        let reg = Mutex::new(PasteRegistry::default());
        let t2 = reg.lock().unwrap().insert(entry(2)).0;
        let caught = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let (_, mut guard) = begin_busy(&reg, t2).unwrap();
            guard.on_release(|e| e.stashed = true);
            panic!("panique pendant l'annulation");
        }));
        assert!(caught.is_err());
        let (e, _guard) = begin_busy(&reg, t2).expect("jeton rendu malgré la panique");
        assert!(e.stashed);
        let mut pinned = entry(1);
        pinned.stashed = true;
        pinned.pinned = true;
        assert!(!pinned.purgeable());
    }

    #[test]
    fn size_rules() {
        assert!(check_paste_size(0, true).is_err());
        assert!(check_paste_size(CONFIRM_PASTE_BYTES, false).is_ok());
        let e = check_paste_size(CONFIRM_PASTE_BYTES + 1, false).unwrap_err();
        assert_eq!(e.kind, ErrorKind::InvalidInput);
        assert!(check_paste_size(CONFIRM_PASTE_BYTES + 1, true).is_ok());
        let e = check_paste_size(MAX_PASTE_BYTES + 1, true).unwrap_err();
        assert_eq!(e.kind, ErrorKind::InvalidImport);
    }

    #[test]
    fn headers_are_parsed_strictly() {
        let mut h = tauri::http::HeaderMap::new();
        assert!(header_uuid(&h, HEADER_PAGE).is_err());
        h.insert(HEADER_PAGE, "pas-un-uuid".parse().unwrap());
        assert!(header_uuid(&h, HEADER_PAGE).is_err());
        let id = Uuid::new_v4();
        h.insert(HEADER_PAGE, id.to_string().parse().unwrap());
        assert_eq!(header_uuid(&h, HEADER_PAGE).unwrap(), id);
        assert!(!header_confirmed(&h));
        h.insert(HEADER_CONFIRMED, "1".parse().unwrap());
        assert!(header_confirmed(&h));
    }
}
