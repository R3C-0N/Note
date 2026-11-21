//! Fichiers de configuration de la machine (dans `app_config_dir`) :
//!
//! - `workspaces.json` : registre des workspaces + workspace actif ;
//! - `settings.json` : réglages de l'app ;
//! - `sessions/<workspaceId>.json` : état de session par workspace.
//!
//! Fichiers JSON maison plutôt que `tauri-plugin-store` : schéma typé (serde),
//! écriture atomique, et testable sans runtime Tauri (un simple dossier suffit).
//! Un fichier illisible ou corrompu est traité comme absent (valeurs par défaut)
//! et n'empêche jamais l'app de démarrer.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use specta::Type;
use uuid::Uuid;

use crate::error::{AppError, AppResult, ErrorKind};

const REGISTRY_FILE: &str = "workspaces.json";
const SETTINGS_FILE: &str = "settings.json";
const SESSIONS_DIR: &str = "sessions";

/// Entrée du registre.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceEntry {
    pub id: Uuid,
    pub name: String,
    pub icon: String,
    /// Chemin absolu du dossier.
    pub root: PathBuf,
}

/// Registre des workspaces connus de cette machine.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Registry {
    pub workspaces: Vec<WorkspaceEntry>,
    pub active_id: Option<Uuid>,
}

impl Registry {
    pub fn get(&self, id: Uuid) -> Option<&WorkspaceEntry> {
        self.workspaces.iter().find(|w| w.id == id)
    }

    pub fn get_mut(&mut self, id: Uuid) -> Option<&mut WorkspaceEntry> {
        self.workspaces.iter_mut().find(|w| w.id == id)
    }

    /// Entrée dont le dossier est `root` (comparaison insensible à la casse
    /// et aux séparateurs, comme le système de fichiers Windows).
    pub fn find_by_root(&self, root: &Path) -> Option<&WorkspaceEntry> {
        let key = root_key(root);
        self.workspaces.iter().find(|w| root_key(&w.root) == key)
    }
}

fn root_key(p: &Path) -> String {
    let canon = fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf());
    canon
        .to_string_lossy()
        .replace('/', "\\")
        .trim_end_matches('\\')
        .trim_start_matches(r"\\?\")
        .to_lowercase()
}

/// Thème de l'app.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum Theme {
    #[default]
    System,
    Light,
    Dark,
}

/// Réglages de l'app (repris de l'app .NET). Objet complet en entrée comme en
/// sortie ; un fichier incomplet est complété par les valeurs par défaut.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct Settings {
    pub theme: Theme,
    pub spellcheck_enabled: bool,
    /// Code BCP 47 (`en-US`, `fr-FR`, ...).
    pub spellcheck_language: String,
    pub sidebar_collapsed: bool,
}

impl Default for Settings {
    fn default() -> Self {
        // Valeurs par défaut de LocalSettingsService.cs (SpellCheckEnabled = true,
        // SpellCheckLanguage = 0 = English).
        Self {
            theme: Theme::System,
            spellcheck_enabled: true,
            spellcheck_language: "en-US".into(),
            sidebar_collapsed: false,
        }
    }
}

impl Settings {
    fn normalized(mut self) -> Self {
        let lang = self.spellcheck_language.trim();
        self.spellcheck_language = if lang.is_empty() { Settings::default().spellcheck_language } else { lang.to_string() };
        self
    }
}

/// Onglet ouvert : la page de l'onglet et la pile de panneaux ouverts à sa droite
/// (liens internes suivis), de gauche à droite.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct TabState {
    pub page_id: Uuid,
    /// Panneaux empilés à droite de la page de l'onglet (liens suivis).
    pub panes: Vec<Uuid>,
}

/// État de session d'un workspace sur cette machine (restitué tel quel,
/// après filtrage des pages supprimées). Objet complet en entrée comme en sortie.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SessionState {
    pub open_tabs: Vec<TabState>,
    /// Index dans `openTabs`.
    pub active_tab: Option<u32>,
    /// Surcharge par workspace du réglage global (`null` = suivre le réglage).
    pub sidebar_collapsed: Option<bool>,
    /// Largeur de la barre latérale en px.
    pub sidebar_width: Option<f64>,
    /// Dossiers dépliés dans l'arbre.
    pub expanded_nodes: Vec<Uuid>,
    pub last_page_id: Option<Uuid>,
}

pub const MIN_SIDEBAR_WIDTH: f64 = 120.0;
pub const MAX_SIDEBAR_WIDTH: f64 = 1200.0;

impl SessionState {
    /// Validation légère : largeur bornée, `activeTab` dans les bornes.
    pub fn validated(mut self) -> Self {
        self.sidebar_width = self
            .sidebar_width
            .filter(|w| w.is_finite())
            .map(|w| w.clamp(MIN_SIDEBAR_WIDTH, MAX_SIDEBAR_WIDTH));
        self.clamp_active_tab();
        self
    }

    fn clamp_active_tab(&mut self) {
        let n = self.open_tabs.len();
        self.active_tab = match self.active_tab {
            _ if n == 0 => None,
            Some(i) if (i as usize) < n => Some(i),
            Some(_) => u32::try_from(n - 1).ok(),
            None => None,
        };
    }

    /// Retire les pages qui n'existent plus. L'onglet actif suit son onglet
    /// (ou se replie sur le précédent s'il a disparu).
    pub fn filtered(mut self, exists: &HashSet<Uuid>) -> Self {
        let active = self.active_tab.map(|i| i as usize);
        let mut new_active = None;
        let mut kept = Vec::with_capacity(self.open_tabs.len());
        for (i, mut tab) in std::mem::take(&mut self.open_tabs).into_iter().enumerate() {
            if !exists.contains(&tab.page_id) {
                continue;
            }
            tab.panes.retain(|p| exists.contains(p));
            if let Some(a) = active
                && i <= a
            {
                new_active = Some(kept.len());
            }
            kept.push(tab);
        }
        self.open_tabs = kept;
        // Pas d'onglet actif → reste sans onglet actif ; onglet actif (et ceux
        // d'avant) disparus → premier onglet restant.
        self.active_tab = match active {
            None => None,
            Some(_) if self.open_tabs.is_empty() => None,
            Some(_) => new_active.and_then(|i| u32::try_from(i).ok()).or(Some(0)),
        };
        self.expanded_nodes.retain(|id| exists.contains(id));
        self.last_page_id = self.last_page_id.filter(|id| exists.contains(id));
        self.validated()
    }
}

/// Accès aux fichiers de configuration d'un dossier.
///
/// Les écritures d'un même fichier sont sérialisées (un verrou par fichier) :
/// la dernière écriture reçue gagne, sans erreur de fichier temporaire partagé.
#[derive(Debug, Clone)]
pub struct ConfigStore {
    dir: PathBuf,
    write_locks: Arc<Mutex<HashMap<PathBuf, Arc<Mutex<()>>>>>,
}

impl ConfigStore {
    /// Ouvre le dossier de configuration et purge les temporaires orphelins
    /// (`*.tmp-*` de plus de [`ORPHAN_TMP_AGE`], laissés par un arrêt brutal).
    pub fn new(dir: impl Into<PathBuf>) -> Self {
        let store = Self { dir: dir.into(), write_locks: Arc::default() };
        purge_orphan_temps(&store.dir);
        purge_orphan_temps(&store.dir.join(SESSIONS_DIR));
        store
    }

    /// Verrou d'écriture du fichier `path`.
    fn file_lock(&self, path: &Path) -> Arc<Mutex<()>> {
        let mut locks = self.write_locks.lock().unwrap_or_else(|e| e.into_inner());
        Arc::clone(locks.entry(path.to_path_buf()).or_default())
    }

    /// Écrit `value` dans `path` sous le verrou de ce fichier.
    fn write<T: Serialize>(&self, path: &Path, value: &T) -> AppResult<()> {
        let file_lock = self.file_lock(path);
        let _guard = file_lock.lock().unwrap_or_else(|e| e.into_inner());
        write_json(path, value)
    }

    pub fn dir(&self) -> &Path {
        &self.dir
    }

    pub fn load_registry(&self) -> Registry {
        let mut reg: Registry = read_json(&self.dir.join(REGISTRY_FILE)).unwrap_or_default();
        // Dédoublonne les ids (fichier édité à la main).
        let mut seen = HashSet::new();
        reg.workspaces.retain(|w| seen.insert(w.id));
        if reg.active_id.is_some_and(|id| reg.get(id).is_none()) {
            reg.active_id = None;
        }
        reg
    }

    pub fn save_registry(&self, reg: &Registry) -> AppResult<()> {
        self.write(&self.dir.join(REGISTRY_FILE), reg)
    }

    pub fn load_settings(&self) -> Settings {
        read_json_lenient::<Settings>(&self.dir.join(SETTINGS_FILE)).normalized()
    }

    pub fn save_settings(&self, settings: Settings) -> AppResult<Settings> {
        let settings = settings.normalized();
        self.write(&self.dir.join(SETTINGS_FILE), &settings)?;
        Ok(settings)
    }

    fn session_path(&self, workspace: Uuid) -> PathBuf {
        self.dir.join(SESSIONS_DIR).join(format!("{workspace}.json"))
    }

    pub fn load_session(&self, workspace: Uuid) -> SessionState {
        read_json_lenient::<SessionState>(&self.session_path(workspace)).validated()
    }

    pub fn save_session(&self, workspace: Uuid, session: SessionState) -> AppResult<SessionState> {
        let session = session.validated();
        self.write(&self.session_path(workspace), &session)?;
        Ok(session)
    }

    /// Supprime la session, sous le verrou du fichier (pas de course avec une écriture).
    pub fn delete_session(&self, workspace: Uuid) {
        let path = self.session_path(workspace);
        let file_lock = self.file_lock(&path);
        let _guard = file_lock.lock().unwrap_or_else(|e| e.into_inner());
        let _ = fs::remove_file(path);
    }
}

fn read_json<T: DeserializeOwned>(path: &Path) -> Option<T> {
    let text = fs::read_to_string(path).ok()?;
    match serde_json::from_str(text.trim_start_matches('\u{feff}')) {
        Ok(v) => Some(v),
        Err(e) => {
            eprintln!("note-app: {} ignoré (JSON invalide : {e})", path.display());
            None
        }
    }
}

/// Lecture tolérante : chaque champ du fichier est repris s'il est valide, les
/// autres (absents, mal typés, inconnus) gardent leur valeur par défaut. Un
/// fichier illisible donne les valeurs par défaut. Permet aux types exposés au
/// front d'avoir tous leurs champs requis.
fn read_json_lenient<T: Serialize + DeserializeOwned + Default>(path: &Path) -> T {
    let Some(serde_json::Value::Object(file)) = read_json::<serde_json::Value>(path) else {
        return T::default();
    };
    let Ok(serde_json::Value::Object(mut merged)) = serde_json::to_value(T::default()) else {
        return T::default();
    };
    for (key, value) in file {
        if !merged.contains_key(&key) {
            continue;
        }
        let previous = merged.insert(key.clone(), value);
        if serde_json::from_value::<T>(serde_json::Value::Object(merged.clone())).is_err() {
            eprintln!("note-app: {} : champ « {key} » invalide, valeur par défaut", path.display());
            if let Some(prev) = previous {
                merged.insert(key, prev);
            }
        }
    }
    serde_json::from_value(serde_json::Value::Object(merged)).unwrap_or_default()
}

/// Compteur des fichiers temporaires (unique dans le processus ; le pid
/// distingue les processus).
static TMP_COUNTER: AtomicU64 = AtomicU64::new(0);

/// Âge à partir duquel un temporaire est considéré orphelin.
pub const ORPHAN_TMP_AGE: std::time::Duration = std::time::Duration::from_secs(60);

/// Tentatives de renommage sur `PermissionDenied` (antivirus, OneDrive qui
/// tiennent brièvement le fichier cible ouvert).
const RENAME_ATTEMPTS: u32 = 5;

fn purge_orphan_temps(dir: &Path) {
    let Ok(entries) = fs::read_dir(dir) else { return };
    for e in entries.flatten() {
        let name = e.file_name().to_string_lossy().into_owned();
        let old = e
            .metadata()
            .and_then(|m| m.modified())
            .ok()
            .and_then(|t| t.elapsed().ok())
            .is_some_and(|age| age >= ORPHAN_TMP_AGE);
        if name.contains(".tmp-") && old && e.file_type().is_ok_and(|t| t.is_file()) {
            let _ = fs::remove_file(e.path());
        }
    }
}

/// `fs::rename` avec quelques tentatives courtes sur `PermissionDenied`.
fn rename_with_retry(from: &Path, to: &Path) -> std::io::Result<()> {
    let mut attempt = 0;
    loop {
        match fs::rename(from, to) {
            Err(e) if e.kind() == std::io::ErrorKind::PermissionDenied && attempt + 1 < RENAME_ATTEMPTS => {
                attempt += 1;
                std::thread::sleep(std::time::Duration::from_millis(20 * u64::from(attempt)));
            }
            other => return other,
        }
    }
}

/// Écriture atomique : fichier temporaire unique, `fsync`, puis renommage.
fn write_json<T: Serialize>(path: &Path, value: &T) -> AppResult<()> {
    let parent = path.parent().ok_or_else(|| AppError::internal("chemin de configuration invalide"))?;
    fs::create_dir_all(parent)?;
    let text = serde_json::to_string_pretty(value)
        .map_err(|e| AppError::new(ErrorKind::Internal, format!("sérialisation de {}: {e}", path.display())))?;
    let n = TMP_COUNTER.fetch_add(1, Ordering::Relaxed);
    let tmp = path.with_extension(format!("tmp-{}-{n}", std::process::id()));
    let result = (|| -> std::io::Result<()> {
        let mut f = fs::File::create(&tmp)?;
        f.write_all(text.as_bytes())?;
        f.sync_all()?;
        drop(f);
        rename_with_retry(&tmp, path)
    })();
    if let Err(e) = result {
        let _ = fs::remove_file(&tmp);
        return Err(AppError::new(ErrorKind::Io, format!("écriture de {} impossible : {e}", path.display())));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn registry_roundtrip_and_corrupt_file() {
        let dir = tempfile::tempdir().unwrap();
        let cfg = ConfigStore::new(dir.path().join("cfg"));
        assert_eq!(cfg.load_registry(), Registry::default());
        let id = Uuid::new_v4();
        let reg = Registry {
            workspaces: vec![WorkspaceEntry { id, name: "A".into(), icon: "📒".into(), root: dir.path().to_path_buf() }],
            active_id: Some(id),
        };
        cfg.save_registry(&reg).unwrap();
        assert_eq!(cfg.load_registry(), reg);
        let text = fs::read_to_string(dir.path().join("cfg/workspaces.json")).unwrap();
        assert!(text.contains("\"activeId\""), "{text}");
        let upper = PathBuf::from(dir.path().to_string_lossy().to_uppercase());
        assert!(cfg.load_registry().find_by_root(&upper).is_some(), "comparaison insensible à la casse");

        fs::write(dir.path().join("cfg/workspaces.json"), "{ pas du json").unwrap();
        assert_eq!(cfg.load_registry(), Registry::default());

        // activeId orphelin → null ; doublons retirés.
        fs::write(
            dir.path().join("cfg/workspaces.json"),
            format!(
                r#"{{"workspaces":[{{"id":"{id}","name":"A","icon":"x","root":"C:/a"}},{{"id":"{id}","name":"B","icon":"x","root":"C:/b"}}],"activeId":"{}"}}"#,
                Uuid::new_v4()
            ),
        )
        .unwrap();
        let reg = cfg.load_registry();
        assert_eq!(reg.workspaces.len(), 1);
        assert_eq!(reg.active_id, None);
    }

    #[test]
    fn settings_defaults_and_roundtrip() {
        let dir = tempfile::tempdir().unwrap();
        let cfg = ConfigStore::new(dir.path());
        let s = cfg.load_settings();
        assert_eq!(s, Settings::default());
        assert!(s.spellcheck_enabled);
        let saved = cfg
            .save_settings(Settings { theme: Theme::Dark, spellcheck_enabled: false, spellcheck_language: "  ".into(), sidebar_collapsed: true })
            .unwrap();
        assert_eq!(saved.spellcheck_language, "en-US");
        assert_eq!(cfg.load_settings(), saved);
        // Champs manquants → défauts.
        fs::write(dir.path().join("settings.json"), r#"{"theme":"light"}"#).unwrap();
        let s = cfg.load_settings();
        assert_eq!(s.theme, Theme::Light);
        assert!(s.spellcheck_enabled);
        // Champ mal typé ou inconnu → seul ce champ revient au défaut.
        fs::write(dir.path().join("settings.json"), r#"{"theme":"sepia","spellcheckEnabled":false,"x":1}"#).unwrap();
        let s = cfg.load_settings();
        assert_eq!(s.theme, Theme::System);
        assert!(!s.spellcheck_enabled);
        // Fichier corrompu → défauts.
        fs::write(dir.path().join("settings.json"), "\u{feff}{ pas du json").unwrap();
        assert_eq!(cfg.load_settings(), Settings::default());
    }

    /// Non-régression B2 : 4 threads × 300 écritures concurrentes, aucune erreur,
    /// fichier final valide, aucun temporaire laissé.
    #[test]
    fn concurrent_writes_do_not_collide() {
        let dir = tempfile::tempdir().unwrap();
        let cfg = ConfigStore::new(dir.path());
        let handles: Vec<_> = (0..4)
            .map(|t| {
                let cfg = cfg.clone();
                std::thread::spawn(move || {
                    let mut errors = 0;
                    for i in 0..300 {
                        let s = Settings { spellcheck_language: format!("t{t}-{i}"), ..Settings::default() };
                        if cfg.save_settings(s).is_err() {
                            errors += 1;
                        }
                    }
                    errors
                })
            })
            .collect();
        let errors: i32 = handles.into_iter().map(|h| h.join().unwrap()).sum();
        assert_eq!(errors, 0);
        assert!(cfg.load_settings().spellcheck_language.ends_with("-299"));
        let leftovers: Vec<_> = fs::read_dir(dir.path())
            .unwrap()
            .flatten()
            .filter(|e| e.file_name().to_string_lossy().contains(".tmp-"))
            .collect();
        assert!(leftovers.is_empty(), "{leftovers:?}");
    }

    /// R4 : temporaires orphelins purgés à l'ouverture (seulement les anciens).
    #[test]
    fn orphan_temps_are_purged_on_open() {
        let dir = tempfile::tempdir().unwrap();
        fs::create_dir_all(dir.path().join(SESSIONS_DIR)).unwrap();
        let old = dir.path().join("settings.tmp-1-2");
        let old_session = dir.path().join(SESSIONS_DIR).join("x.tmp-3-4");
        let fresh = dir.path().join("workspaces.tmp-5-6");
        let keep = dir.path().join("settings.json");
        for f in [&old, &old_session, &fresh, &keep] {
            fs::write(f, "{}").unwrap();
        }
        let past = std::time::SystemTime::now() - std::time::Duration::from_secs(3600);
        for f in [&old, &old_session, &keep] {
            fs::File::options().write(true).open(f).unwrap().set_modified(past).unwrap();
        }
        let _cfg = ConfigStore::new(dir.path());
        assert!(!old.exists() && !old_session.exists(), "orphelins anciens supprimés");
        assert!(fresh.exists(), "temporaire récent (écriture en cours ailleurs) gardé");
        assert!(keep.exists());
    }

    #[test]
    fn session_validation_and_filter() {
        let dir = tempfile::tempdir().unwrap();
        let cfg = ConfigStore::new(dir.path());
        let ws = Uuid::new_v4();
        assert_eq!(cfg.load_session(ws), SessionState::default());
        let [a, b, c, gone] = [Uuid::new_v4(), Uuid::new_v4(), Uuid::new_v4(), Uuid::new_v4()];
        let session = SessionState {
            open_tabs: vec![
                TabState { page_id: a, panes: vec![b, gone] },
                TabState { page_id: gone, panes: vec![] },
                TabState { page_id: c, panes: vec![] },
            ],
            active_tab: Some(9),
            sidebar_collapsed: Some(true),
            sidebar_width: Some(5.0),
            expanded_nodes: vec![a, gone],
            last_page_id: Some(gone),
        };
        let saved = cfg.save_session(ws, session).unwrap();
        assert_eq!(saved.active_tab, Some(2));
        assert_eq!(saved.sidebar_width, Some(MIN_SIDEBAR_WIDTH));
        let loaded = cfg.load_session(ws);
        assert_eq!(loaded, saved);

        let exists: HashSet<Uuid> = [a, b, c].into_iter().collect();
        let f = loaded.filtered(&exists);
        assert_eq!(f.open_tabs, vec![TabState { page_id: a, panes: vec![b] }, TabState { page_id: c, panes: vec![] }]);
        assert_eq!(f.active_tab, Some(1), "l'onglet actif (c) suit son onglet");
        assert_eq!(f.expanded_nodes, vec![a]);
        assert_eq!(f.last_page_id, None);

        // Pas d'onglet actif : reste `None` (non-régression : ne pas inventer Some(0)).
        let none_active = SessionState {
            open_tabs: vec![TabState { page_id: a, panes: vec![] }],
            active_tab: None,
            ..Default::default()
        };
        assert_eq!(none_active.filtered(&exists).active_tab, None);

        // Onglet actif supprimé → replie sur le précédent.
        let s = SessionState {
            open_tabs: vec![TabState { page_id: a, panes: vec![] }, TabState { page_id: gone, panes: vec![] }],
            active_tab: Some(1),
            ..Default::default()
        };
        assert_eq!(s.filtered(&exists).active_tab, Some(0));

        // Session partiellement corrompue : le reste est conservé.
        fs::write(
            dir.path().join("sessions").join(format!("{ws}.json")),
            format!(r#"{{"openTabs":"oups","lastPageId":"{a}","sidebarWidth":300}}"#),
        )
        .unwrap();
        let s = cfg.load_session(ws);
        assert!(s.open_tabs.is_empty());
        assert_eq!(s.last_page_id, Some(a));
        assert_eq!(s.sidebar_width, Some(300.0));

        cfg.delete_session(ws);
        assert_eq!(cfg.load_session(ws), SessionState::default());
    }
}
