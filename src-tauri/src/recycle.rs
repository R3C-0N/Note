//! Envoi d'un fichier mis de côté à la corbeille Windows, **sans jamais le
//! supprimer définitivement** (décision du 27/11/2026 : purge des collages
//! annulés dans la corbeille ; relecture L1-L3, bloquant B2).
//!
//! `SHFileOperationW` avec `FOF_ALLOWUNDO | FOF_NOCONFIRMATION` répond « oui »
//! à « supprimer définitivement ? » quand la corbeille est impossible (clé
//! USB, réseau, fichier plus gros que la corbeille) : écarté. Trois gardes :
//!
//! 1. **Avant toute opération** ([`precheck`], pure, sur des [`VolumeFacts`]
//!    lus par `GetVolumePathNameW`, `GetDriveTypeW`, `SHQueryRecycleBinW`,
//!    `GetDiskFreeSpaceExW`, et dans le registre la stratégie `NoRecycleFiles`
//!    et les réglages `NukeOnDelete` / `MaxCapacity` du volume) : refus si le
//!    volume n'est pas un disque fixe, si la corbeille ne répond pas, si elle
//!    est désactivée, ou si le fichier dépasse sa capacité (connue, sinon
//!    estimée prudemment). Les clés `BitBucket` ne sont pas une interface
//!    documentée : une valeur absente ou illisible ne fait que rendre le
//!    contrôle plus prudent.
//! 2. `IFileOperation` (`FOFX_RECYCLEONDELETE | FOF_ALLOWUNDO | FOF_NO_UI |
//!    FOFX_EARLYFAILURE`) avec un `IFileOperationProgressSink` :
//!    `PreDeleteItem` reçoit `TSF_DELETE_RECYCLE_IF_POSSIBLE` quand l'élément
//!    part à la corbeille ; **sans ce drapeau, l'élément serait détruit** :
//!    le puits renvoie `E_ABORT`, ce qui annule la suppression et toutes les
//!    opérations suivantes (documentation de `PreDeleteItem`).
//! 3. `PostDeleteItem` reçoit `psiNewlyCreated` = l'élément dans la corbeille,
//!    `NULL` s'il a été entièrement supprimé : contrôle a posteriori.
//!
//! Tout cas douteux est une **erreur** : le fichier reste dans
//! `.note/paste-undo/`, l'erreur est journalisée et la purge sera retentée à
//! la prochaine ouverture ou fermeture du workspace. La décision
//! ([`pre_delete_allowed`], [`verdict`]) est pure et testée sans corbeille.
//!
//! COM : chaque envoi tourne sur un **fil dédié**, initialisé en STA
//! (`CoInitializeEx` / `CoUninitialize`), quel que soit l'appelant (fil
//! bloquant du runtime, `Drop` d'un workspace pendant la fermeture), attendu
//! au plus [`RECYCLE_TIMEOUT`].

use std::path::Path;

/// Délai maximal d'un envoi à la corbeille. Au-delà, le fichier est tenu pour
/// **gardé** (erreur) et l'appelant reprend la main (fermeture jamais bloquée
/// indéfiniment) ; le fil de corbeille, lui, continue en arrière-plan et
/// termine (ou non) son opération, toujours avec les mêmes gardes : au pire le
/// fichier part à la corbeille après coup, jamais détruit.
pub const RECYCLE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(30);

/// Type de lecteur `DRIVE_FIXED` (`GetDriveTypeW`).
pub const DRIVE_FIXED: u32 = 3;

/// Ce que l'on sait du volume avant d'y recycler un fichier (première garde).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct VolumeFacts {
    /// `GetDriveTypeW` sur la racine du volume (`None` : non lu).
    pub drive_type: Option<u32>,
    /// `SHQueryRecycleBinW` a réussi sur la racine du volume.
    pub bin_query_ok: bool,
    /// Stratégie « Ne pas déplacer les fichiers supprimés dans la Corbeille »
    /// (`NoRecycleFiles` = 1, HKCU ou HKLM, `Policies\Explorer`).
    pub policy_no_recycle: bool,
    /// `NukeOnDelete` du volume (`BitBucket\Volume\{GUID}`) ; `None` : absent.
    pub nuke_on_delete: Option<bool>,
    /// `MaxCapacity` du volume, en Mo ; `None` : absent.
    pub max_capacity_mb: Option<u64>,
    /// Taille totale du volume (`GetDiskFreeSpaceExW`), en octets.
    pub volume_total: Option<u64>,
}

/// Part du volume retenue quand la capacité de la corbeille n'est pas lue :
/// estimation **prudente** (Windows réserve souvent davantage). Trop petite,
/// elle ne fait que garder plus de fichiers ; jamais l'inverse.
pub const FALLBACK_CAPACITY_PERCENT: u64 = 5;

/// Première garde, pure : recycler un fichier de `len` octets sur ce volume ?
/// Refus (fichier gardé) si le volume n'est pas un disque fixe (amovible,
/// réseau, optique, RAM, inconnu), si la corbeille ne répond pas, si une
/// stratégie ou le réglage du volume désactive la corbeille, si la capacité
/// est inconnue ou insuffisante.
pub fn precheck(facts: &VolumeFacts, len: u64) -> Result<(), String> {
    match facts.drive_type {
        Some(DRIVE_FIXED) => {}
        Some(t) => {
            return Err(format!(
                "volume sans corbeille (type de lecteur {t} : amovible, réseau…) : fichier gardé"
            ));
        }
        None => return Err("type du volume inconnu : fichier gardé".into()),
    }
    if !facts.bin_query_ok {
        return Err("corbeille du volume inaccessible : fichier gardé".into());
    }
    if facts.policy_no_recycle {
        return Err("corbeille désactivée par une stratégie : fichier gardé".into());
    }
    if facts.nuke_on_delete == Some(true) {
        return Err(
            "corbeille désactivée pour ce volume (suppression immédiate) : fichier gardé".into(),
        );
    }
    let capacity = match (facts.max_capacity_mb, facts.volume_total) {
        (Some(mb), _) => mb.saturating_mul(1024 * 1024),
        (None, Some(total)) => total / 100 * FALLBACK_CAPACITY_PERCENT,
        (None, None) => return Err("capacité de la corbeille inconnue : fichier gardé".into()),
    };
    if len > capacity {
        return Err(format!(
            "fichier trop gros pour la corbeille ({len} octets, capacité {capacity}) : fichier gardé"
        ));
    }
    Ok(())
}

/// `TSF_DELETE_RECYCLE_IF_POSSIBLE` (shobjidl_core.h).
pub const TSF_DELETE_RECYCLE_IF_POSSIBLE: u32 = 0x80;

/// `PreDeleteItem` : la suppression n'est permise que si l'élément part à la
/// corbeille (drapeau `TSF_DELETE_RECYCLE_IF_POSSIBLE`).
pub fn pre_delete_allowed(flags: u32) -> bool {
    flags & TSF_DELETE_RECYCLE_IF_POSSIBLE != 0
}

/// Ce que le puits a observé pendant l'opération.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct Observed {
    /// `PreDeleteItem` appelé avec ses drapeaux.
    pub pre_flags: Option<u32>,
    /// `PostDeleteItem` : (succès de la suppression, élément créé dans la corbeille).
    pub post: Option<(bool, bool)>,
}

/// Verdict d'un envoi à la corbeille, à partir du résultat de
/// `PerformOperations` (`perform_ok`), de `GetAnyOperationsAborted`, de ce que
/// le puits a vu, et de la présence du fichier après coup. `Ok` seulement si
/// tout confirme un recyclage.
pub fn verdict(
    perform_ok: bool,
    aborted: bool,
    seen: &Observed,
    still_exists: bool,
) -> Result<(), String> {
    match seen.pre_flags {
        None => return Err("corbeille : l'élément n'a pas été traité".into()),
        Some(f) if !pre_delete_allowed(f) => {
            return Err("corbeille indisponible pour ce fichier (volume sans corbeille ou fichier trop gros) : fichier gardé".into());
        }
        Some(_) => {}
    }
    if !perform_ok || aborted {
        return Err("envoi à la corbeille interrompu : fichier gardé".into());
    }
    match seen.post {
        Some((true, true)) if !still_exists => Ok(()),
        Some((true, false)) => {
            Err("ATTENTION : le fichier a été supprimé sans passer par la corbeille".into())
        }
        _ => Err("envoi à la corbeille non confirmé : fichier gardé".into()),
    }
}

/// Envoie le fichier `path` à la corbeille, ou échoue sans le supprimer.
/// Délai maximal : [`RECYCLE_TIMEOUT`] (au-delà, erreur ; le fil continue en
/// arrière-plan, voir la constante).
#[cfg(windows)]
pub fn recycle(path: &Path) -> std::io::Result<()> {
    recycle_within(path, RECYCLE_TIMEOUT)
}

#[cfg(windows)]
fn recycle_within(path: &Path, timeout: std::time::Duration) -> std::io::Result<()> {
    let abs = dunce::simplified(&std::path::absolute(path)?).to_path_buf();
    let len = std::fs::metadata(&abs)?.len();
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::Builder::new()
        .name("note-corbeille".into())
        .spawn(move || {
            let r = precheck(&win::volume_facts(&abs), len).and_then(|()| win::recycle_sta(&abs));
            let _ = tx.send(r);
        })?;
    match rx.recv_timeout(timeout) {
        Ok(r) => r.map_err(std::io::Error::other),
        Err(std::sync::mpsc::RecvTimeoutError::Timeout) => Err(std::io::Error::other(
            "corbeille : pas de réponse dans le délai, fichier tenu pour gardé",
        )),
        Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => {
            Err(std::io::Error::other("corbeille : fil interrompu"))
        }
    }
}

/// Hors Windows : pas de corbeille connue, le fichier est gardé.
#[cfg(not(windows))]
pub fn recycle(_path: &Path) -> std::io::Result<()> {
    Err(std::io::Error::other(
        "corbeille indisponible sur ce système : fichier gardé",
    ))
}

#[cfg(windows)]
#[allow(non_snake_case, clippy::too_many_arguments)]
mod win {
    use std::ffi::c_void;
    use std::os::windows::ffi::OsStrExt;
    use std::path::Path;
    use std::sync::{Arc, Mutex};

    use windows_core::{GUID, HRESULT, IUnknown, IUnknown_Vtbl, Interface, implement, interface};
    use windows_sys::Win32::Storage::FileSystem::{
        GetDiskFreeSpaceExW, GetDriveTypeW, GetVolumeNameForVolumeMountPointW, GetVolumePathNameW,
    };
    use windows_sys::Win32::System::Com::{
        CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED, COINIT_DISABLE_OLE1DDE, CoCreateInstance,
        CoInitializeEx, CoUninitialize,
    };
    use windows_sys::Win32::System::Registry::{
        HKEY, HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE, RRF_RT_REG_DWORD, RegGetValueW,
    };
    use windows_sys::Win32::UI::Shell::{
        FOF_ALLOWUNDO, FOF_NO_UI, FOFX_EARLYFAILURE, FOFX_RECYCLEONDELETE, FileOperation,
        SHCreateItemFromParsingName, SHQUERYRBINFO, SHQueryRecycleBinW,
    };

    use super::{Observed, VolumeFacts, pre_delete_allowed, verdict};

    fn wide(s: &std::ffi::OsStr) -> Vec<u16> {
        s.encode_wide().chain(std::iter::once(0)).collect()
    }

    /// Valeur `REG_DWORD`, ou `None` (clé ou valeur absente, autre type).
    fn reg_dword(root: HKEY, key: &str, value: &str) -> Option<u32> {
        let (key, value) = (wide(key.as_ref()), wide(value.as_ref()));
        let mut data = 0u32;
        let mut size = std::mem::size_of::<u32>() as u32;
        // SAFETY : chaînes terminées par zéro ; tampon de sortie de 4 octets
        // annoncé par `size` ; aucun type renvoyé demandé.
        let rc = unsafe {
            RegGetValueW(
                root,
                key.as_ptr(),
                value.as_ptr(),
                RRF_RT_REG_DWORD,
                std::ptr::null_mut(),
                (&mut data as *mut u32).cast(),
                &mut size,
            )
        };
        (rc == 0).then_some(data)
    }

    /// Faits sur le volume de `path` (première garde). Tout ce qui n'a pas pu
    /// être lu reste à sa valeur prudente (`None` / `false`).
    pub(super) fn volume_facts(path: &Path) -> VolumeFacts {
        let mut facts = VolumeFacts::default();
        let file = wide(path.as_os_str());
        let mut root = vec![0u16; 1024];
        // SAFETY (bloc) : chaînes terminées par zéro, tampons de sortie de la
        // taille annoncée ; aucune ressource à libérer.
        unsafe {
            if GetVolumePathNameW(file.as_ptr(), root.as_mut_ptr(), root.len() as u32) == 0 {
                return facts;
            }
            facts.drive_type = Some(GetDriveTypeW(root.as_ptr()));
            let mut info = SHQUERYRBINFO {
                cbSize: std::mem::size_of::<SHQUERYRBINFO>() as u32,
                i64Size: 0,
                i64NumItems: 0,
            };
            facts.bin_query_ok = SHQueryRecycleBinW(root.as_ptr(), &mut info) >= 0;
            let (mut free, mut total, mut total_free) = (0u64, 0u64, 0u64);
            if GetDiskFreeSpaceExW(root.as_ptr(), &mut free, &mut total, &mut total_free) != 0 {
                facts.volume_total = Some(total);
            }
            let mut volume = vec![0u16; 64];
            if GetVolumeNameForVolumeMountPointW(
                root.as_ptr(),
                volume.as_mut_ptr(),
                volume.len() as u32,
            ) != 0
            {
                let name = String::from_utf16_lossy(
                    &volume[..volume.iter().position(|&c| c == 0).unwrap_or(0)],
                );
                // `\\?\Volume{GUID}\` : on garde `{GUID}`.
                if let (Some(a), Some(b)) = (name.find('{'), name.find('}')) {
                    let key = format!(
                        r"Software\Microsoft\Windows\CurrentVersion\Explorer\BitBucket\Volume\{}",
                        &name[a..=b]
                    );
                    facts.nuke_on_delete =
                        reg_dword(HKEY_CURRENT_USER, &key, "NukeOnDelete").map(|v| v != 0);
                    facts.max_capacity_mb =
                        reg_dword(HKEY_CURRENT_USER, &key, "MaxCapacity").map(u64::from);
                }
            }
        }
        let policy = r"Software\Microsoft\Windows\CurrentVersion\Policies\Explorer";
        facts.policy_no_recycle = [HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE]
            .into_iter()
            .any(|h| reg_dword(h, policy, "NoRecycleFiles") == Some(1));
        facts
    }

    const S_OK: HRESULT = HRESULT(0);
    const E_ABORT: HRESULT = HRESULT(0x8000_4004_u32 as i32);
    /// `IID_IShellItem`.
    const IID_ISHELLITEM: windows_sys::core::GUID =
        windows_sys::core::GUID::from_u128(0x43826d1e_e718_42ee_bc55_a1e261c37bfe);

    /// `IFileOperation` (shobjidl_core.h), méthodes dans l'ordre de la vtable.
    #[interface("947aab5f-0a5c-4c13-b4d6-4bf7836fc9f8")]
    unsafe trait IFileOperation: IUnknown {
        fn Advise(&self, sink: *mut c_void, cookie: *mut u32) -> HRESULT;
        fn Unadvise(&self, cookie: u32) -> HRESULT;
        fn SetOperationFlags(&self, flags: u32) -> HRESULT;
        fn SetProgressMessage(&self, message: *const u16) -> HRESULT;
        fn SetProgressDialog(&self, dialog: *mut c_void) -> HRESULT;
        fn SetProperties(&self, properties: *mut c_void) -> HRESULT;
        fn SetOwnerWindow(&self, hwnd: *mut c_void) -> HRESULT;
        fn ApplyPropertiesToItem(&self, item: *mut c_void) -> HRESULT;
        fn ApplyPropertiesToItems(&self, items: *mut c_void) -> HRESULT;
        fn RenameItem(&self, item: *mut c_void, name: *const u16, sink: *mut c_void) -> HRESULT;
        fn RenameItems(&self, items: *mut c_void, name: *const u16) -> HRESULT;
        fn MoveItem(
            &self,
            item: *mut c_void,
            dest: *mut c_void,
            name: *const u16,
            sink: *mut c_void,
        ) -> HRESULT;
        fn MoveItems(&self, items: *mut c_void, dest: *mut c_void) -> HRESULT;
        fn CopyItem(
            &self,
            item: *mut c_void,
            dest: *mut c_void,
            name: *const u16,
            sink: *mut c_void,
        ) -> HRESULT;
        fn CopyItems(&self, items: *mut c_void, dest: *mut c_void) -> HRESULT;
        fn DeleteItem(&self, item: *mut c_void, sink: *mut c_void) -> HRESULT;
        fn DeleteItems(&self, items: *mut c_void) -> HRESULT;
        fn NewItem(
            &self,
            dest: *mut c_void,
            attrs: u32,
            name: *const u16,
            template: *const u16,
            sink: *mut c_void,
        ) -> HRESULT;
        fn PerformOperations(&self) -> HRESULT;
        fn GetAnyOperationsAborted(&self, aborted: *mut i32) -> HRESULT;
    }

    /// `IFileOperationProgressSink` (shobjidl_core.h), ordre de la vtable.
    #[interface("04b0f1a7-9490-44bc-96e1-4296a31252e2")]
    unsafe trait IFileOperationProgressSink: IUnknown {
        fn StartOperations(&self) -> HRESULT;
        fn FinishOperations(&self, result: HRESULT) -> HRESULT;
        fn PreRenameItem(&self, flags: u32, item: *mut c_void, name: *const u16) -> HRESULT;
        fn PostRenameItem(
            &self,
            flags: u32,
            item: *mut c_void,
            name: *const u16,
            hr: HRESULT,
            created: *mut c_void,
        ) -> HRESULT;
        fn PreMoveItem(
            &self,
            flags: u32,
            item: *mut c_void,
            dest: *mut c_void,
            name: *const u16,
        ) -> HRESULT;
        fn PostMoveItem(
            &self,
            flags: u32,
            item: *mut c_void,
            dest: *mut c_void,
            name: *const u16,
            hr: HRESULT,
            created: *mut c_void,
        ) -> HRESULT;
        fn PreCopyItem(
            &self,
            flags: u32,
            item: *mut c_void,
            dest: *mut c_void,
            name: *const u16,
        ) -> HRESULT;
        fn PostCopyItem(
            &self,
            flags: u32,
            item: *mut c_void,
            dest: *mut c_void,
            name: *const u16,
            hr: HRESULT,
            created: *mut c_void,
        ) -> HRESULT;
        fn PreDeleteItem(&self, flags: u32, item: *mut c_void) -> HRESULT;
        fn PostDeleteItem(
            &self,
            flags: u32,
            item: *mut c_void,
            hr: HRESULT,
            created: *mut c_void,
        ) -> HRESULT;
        fn PreNewItem(&self, flags: u32, dest: *mut c_void, name: *const u16) -> HRESULT;
        fn PostNewItem(
            &self,
            flags: u32,
            dest: *mut c_void,
            name: *const u16,
            template: *const u16,
            attrs: u32,
            hr: HRESULT,
            created: *mut c_void,
        ) -> HRESULT;
        fn UpdateProgress(&self, total: u32, so_far: u32) -> HRESULT;
        fn ResetTimer(&self) -> HRESULT;
        fn PauseTimer(&self) -> HRESULT;
        fn ResumeTimer(&self) -> HRESULT;
    }

    /// Puits : refuse toute destruction, note ce qu'il voit.
    #[implement(IFileOperationProgressSink)]
    struct Sink {
        seen: Arc<Mutex<Observed>>,
    }

    impl IFileOperationProgressSink_Impl for Sink_Impl {
        unsafe fn StartOperations(&self) -> HRESULT {
            S_OK
        }
        unsafe fn FinishOperations(&self, _: HRESULT) -> HRESULT {
            S_OK
        }
        unsafe fn PreRenameItem(&self, _: u32, _: *mut c_void, _: *const u16) -> HRESULT {
            E_ABORT
        }
        unsafe fn PostRenameItem(
            &self,
            _: u32,
            _: *mut c_void,
            _: *const u16,
            _: HRESULT,
            _: *mut c_void,
        ) -> HRESULT {
            S_OK
        }
        unsafe fn PreMoveItem(
            &self,
            _: u32,
            _: *mut c_void,
            _: *mut c_void,
            _: *const u16,
        ) -> HRESULT {
            E_ABORT
        }
        unsafe fn PostMoveItem(
            &self,
            _: u32,
            _: *mut c_void,
            _: *mut c_void,
            _: *const u16,
            _: HRESULT,
            _: *mut c_void,
        ) -> HRESULT {
            S_OK
        }
        unsafe fn PreCopyItem(
            &self,
            _: u32,
            _: *mut c_void,
            _: *mut c_void,
            _: *const u16,
        ) -> HRESULT {
            E_ABORT
        }
        unsafe fn PostCopyItem(
            &self,
            _: u32,
            _: *mut c_void,
            _: *mut c_void,
            _: *const u16,
            _: HRESULT,
            _: *mut c_void,
        ) -> HRESULT {
            S_OK
        }
        unsafe fn PreDeleteItem(&self, flags: u32, _: *mut c_void) -> HRESULT {
            self.seen
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .pre_flags = Some(flags);
            // Sans recyclage, l'élément serait détruit : opération annulée.
            if pre_delete_allowed(flags) {
                S_OK
            } else {
                E_ABORT
            }
        }
        unsafe fn PostDeleteItem(
            &self,
            _: u32,
            _: *mut c_void,
            hr: HRESULT,
            created: *mut c_void,
        ) -> HRESULT {
            self.seen.lock().unwrap_or_else(|e| e.into_inner()).post =
                Some((hr.is_ok(), !created.is_null()));
            S_OK
        }
        unsafe fn PreNewItem(&self, _: u32, _: *mut c_void, _: *const u16) -> HRESULT {
            E_ABORT
        }
        unsafe fn PostNewItem(
            &self,
            _: u32,
            _: *mut c_void,
            _: *const u16,
            _: *const u16,
            _: u32,
            _: HRESULT,
            _: *mut c_void,
        ) -> HRESULT {
            S_OK
        }
        unsafe fn UpdateProgress(&self, _: u32, _: u32) -> HRESULT {
            S_OK
        }
        unsafe fn ResetTimer(&self) -> HRESULT {
            S_OK
        }
        unsafe fn PauseTimer(&self) -> HRESULT {
            S_OK
        }
        unsafe fn ResumeTimer(&self) -> HRESULT {
            S_OK
        }
    }

    /// Sur le fil courant (dédié) : COM en STA, opération, verdict.
    pub(super) fn recycle_sta(path: &Path) -> Result<(), String> {
        // SAFETY : fil dédié, initialisé une fois et désinitialisé à la fin
        // seulement si l'initialisation a réussi.
        let init = unsafe {
            CoInitializeEx(
                std::ptr::null(),
                (COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE) as u32,
            )
        };
        if init < 0 {
            return Err(format!("corbeille : COM indisponible ({init:#x})"));
        }
        let r = run(path);
        // SAFETY : appairé avec le `CoInitializeEx` réussi ci-dessus ; tous les
        // objets COM de `run` sont déjà libérés.
        unsafe { CoUninitialize() };
        r
    }

    fn check(hr: i32, what: &str) -> Result<(), String> {
        if hr < 0 {
            Err(format!("corbeille : {what} ({hr:#x})"))
        } else {
            Ok(())
        }
    }

    fn run(path: &Path) -> Result<(), String> {
        let wide = wide(path.as_os_str());
        // SAFETY (bloc) : pointeurs de sortie valides ; chaque interface
        // obtenue est enveloppée (`from_raw`) et libérée à la sortie du bloc.
        unsafe {
            let mut raw = std::ptr::null_mut();
            check(
                CoCreateInstance(
                    &FileOperation,
                    std::ptr::null_mut(),
                    CLSCTX_INPROC_SERVER,
                    (&IFileOperation::IID as *const GUID).cast(),
                    &mut raw,
                ),
                "IFileOperation",
            )?;
            let op = IFileOperation::from_raw(raw);
            let mut raw_item = std::ptr::null_mut();
            check(
                SHCreateItemFromParsingName(
                    wide.as_ptr(),
                    std::ptr::null_mut(),
                    &IID_ISHELLITEM,
                    &mut raw_item,
                ),
                "élément",
            )?;
            let item = IUnknown::from_raw(raw_item);
            check(
                op.SetOperationFlags(
                    FOFX_RECYCLEONDELETE | FOF_ALLOWUNDO | FOF_NO_UI | FOFX_EARLYFAILURE,
                )
                .0,
                "drapeaux",
            )?;
            let seen = Arc::new(Mutex::new(Observed::default()));
            let sink: IFileOperationProgressSink = Sink {
                seen: Arc::clone(&seen),
            }
            .into();
            let mut cookie = 0u32;
            check(op.Advise(sink.as_raw(), &mut cookie).0, "suivi")?;
            check(
                op.DeleteItem(item.as_raw(), std::ptr::null_mut()).0,
                "suppression",
            )?;
            let perform_ok = op.PerformOperations().is_ok();
            let mut aborted = 0i32;
            let aborted = op.GetAnyOperationsAborted(&mut aborted).is_err() || aborted != 0;
            let _ = op.Unadvise(cookie);
            let seen = seen.lock().unwrap_or_else(|e| e.into_inner()).clone();
            verdict(perform_ok, aborted, &seen, path.exists())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn destruction_is_always_refused() {
        assert!(pre_delete_allowed(TSF_DELETE_RECYCLE_IF_POSSIBLE));
        assert!(pre_delete_allowed(TSF_DELETE_RECYCLE_IF_POSSIBLE | 0x400));
        assert!(!pre_delete_allowed(0));
        assert!(!pre_delete_allowed(0x400));
    }

    #[test]
    fn verdict_accepts_only_a_confirmed_recycle() {
        let recycled = Observed {
            pre_flags: Some(TSF_DELETE_RECYCLE_IF_POSSIBLE),
            post: Some((true, true)),
        };
        assert!(verdict(true, false, &recycled, false).is_ok());
        // Corbeille impossible : le puits a refusé (fichier gardé).
        let vetoed = Observed {
            pre_flags: Some(0),
            post: None,
        };
        let e = verdict(false, true, &vetoed, true).unwrap_err();
        assert!(e.contains("gardé"), "{e}");
        // Jamais traité, interrompu, non confirmé, fichier encore là : erreurs.
        assert!(verdict(true, false, &Observed::default(), true).is_err());
        assert!(verdict(false, false, &recycled, false).is_err());
        assert!(verdict(true, true, &recycled, false).is_err());
        assert!(verdict(true, false, &recycled, true).is_err());
        let unconfirmed = Observed {
            pre_flags: Some(TSF_DELETE_RECYCLE_IF_POSSIBLE),
            post: None,
        };
        assert!(verdict(true, false, &unconfirmed, false).is_err());
        // Détruit malgré tout (aucun élément dans la corbeille) : signalé.
        let nuked = Observed {
            pre_flags: Some(TSF_DELETE_RECYCLE_IF_POSSIBLE),
            post: Some((true, false)),
        };
        assert!(
            verdict(true, false, &nuked, false)
                .unwrap_err()
                .contains("ATTENTION")
        );
    }

    fn fixed() -> VolumeFacts {
        VolumeFacts {
            drive_type: Some(DRIVE_FIXED),
            bin_query_ok: true,
            policy_no_recycle: false,
            nuke_on_delete: Some(false),
            max_capacity_mb: Some(100),
            volume_total: Some(1 << 40),
        }
    }

    #[test]
    fn precheck_refuses_every_doubtful_volume() {
        const MB: u64 = 1024 * 1024;
        assert!(precheck(&fixed(), 100 * MB).is_ok());
        assert!(
            precheck(&fixed(), 100 * MB + 1)
                .unwrap_err()
                .contains("trop gros")
        );
        // Amovible (2), réseau (4), optique (5), RAM (6), inconnu (0) ; type non lu.
        for t in [0, 2, 4, 5, 6] {
            let f = VolumeFacts {
                drive_type: Some(t),
                ..fixed()
            };
            assert!(precheck(&f, 1).is_err(), "type {t}");
        }
        assert!(
            precheck(
                &VolumeFacts {
                    drive_type: None,
                    ..fixed()
                },
                1
            )
            .is_err()
        );
        assert!(
            precheck(
                &VolumeFacts {
                    bin_query_ok: false,
                    ..fixed()
                },
                1
            )
            .is_err()
        );
        assert!(
            precheck(
                &VolumeFacts {
                    policy_no_recycle: true,
                    ..fixed()
                },
                1
            )
            .is_err()
        );
        assert!(
            precheck(
                &VolumeFacts {
                    nuke_on_delete: Some(true),
                    ..fixed()
                },
                1
            )
            .is_err()
        );
        // Capacité non réglée : 5 % du volume (prudent) ; inconnue : refus.
        let unknown = VolumeFacts {
            max_capacity_mb: None,
            volume_total: Some(1000 * MB),
            ..fixed()
        };
        assert!(precheck(&unknown, 50 * MB).is_ok());
        assert!(precheck(&unknown, 50 * MB + 1).is_err());
        assert!(
            precheck(
                &VolumeFacts {
                    max_capacity_mb: None,
                    volume_total: None,
                    ..fixed()
                },
                1
            )
            .is_err()
        );
        assert!(precheck(&VolumeFacts::default(), 1).is_err());
    }

    /// Appel COM réel sans effet de bord : un fichier absent n'est jamais
    /// « recyclé » (erreur, pas de panique, aucune fenêtre).
    #[cfg(windows)]
    #[test]
    fn missing_file_is_an_error() {
        let tmp = tempfile::tempdir().unwrap();
        assert!(recycle(&tmp.path().join("absent.png")).is_err());
    }
}

/// Essai MANUEL sur une clé USB (non lancé par défaut : `#[ignore]`).
///
/// Protocole : brancher une clé USB (lecteur amovible, sans corbeille), puis
/// depuis la racine du dépôt :
///
/// ```text
/// set NOTE_RECYCLE_TEST_DIR=E:\essai-corbeille
/// cargo test -p note-app --locked --lib recycle::manual -- --ignored --nocapture
/// ```
///
/// Le test crée dans ce dossier un fichier FACTICE
/// (`note-recycle-test-<uuid>.txt`), appelle [`recycle`], et vérifie qu'il
/// est refusé et que le fichier est toujours là, contenu intact ; il supprime
/// ensuite lui-même son fichier factice. Ne jamais viser un dossier contenant
/// des données : seul le fichier factice est touché.
#[cfg(all(test, windows))]
mod manual {
    use super::*;

    #[test]
    #[ignore = "essai manuel : NOTE_RECYCLE_TEST_DIR sur une clé USB"]
    fn recycle_on_removable_drive_keeps_file() {
        let dir = std::path::PathBuf::from(
            std::env::var("NOTE_RECYCLE_TEST_DIR")
                .expect("NOTE_RECYCLE_TEST_DIR (dossier sur une clé USB)"),
        );
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join(format!(
            "note-recycle-test-{}.txt",
            uuid::Uuid::new_v4().simple()
        ));
        let content = b"fichier factice de l'essai de corbeille NoteApp";
        std::fs::write(&file, content).unwrap();
        let r = recycle(&file);
        println!("recycle : {r:?}");
        let survived = std::fs::read(&file).ok();
        let _ = std::fs::remove_file(&file);
        assert!(
            r.is_err(),
            "une clé USB n'a pas de corbeille : l'envoi doit être refusé"
        );
        assert_eq!(
            survived.as_deref(),
            Some(&content[..]),
            "le fichier factice a été détruit"
        );
    }
}
