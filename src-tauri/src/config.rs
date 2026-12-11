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

use crate::dto::{AiModel, AiModels, AiScope};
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

/// Réglages de l'app (repris de l'app .NET). Objet complet en sortie ; un
/// fichier incomplet est complété par les valeurs par défaut.
///
/// Les réglages de l'assistant IA (`ai*`) sont facultatifs **en entrée** :
/// absent (ou `null`) ⇒ la valeur enregistrée est gardée (un front qui n'a pas
/// encore lu les réglages ne remet pas le consentement à zéro). Ils sont
/// toujours présents en sortie.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct Settings {
    pub theme: Theme,
    pub spellcheck_enabled: bool,
    /// Code BCP 47 (`en-US`, `fr-FR`, ...).
    pub spellcheck_language: String,
    pub sidebar_collapsed: bool,
    /// Assistant IA activé (défaut : oui). Désactivé : aucun point d'entrée
    /// affiché, `ai_start` refusé et `ai_status` en `disabled`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ai_enabled: Option<bool>,
    /// Modèle du panneau (défaut : Sonnet).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ai_panel_model: Option<AiModel>,
    /// Modèle des actions courtes : pilule, slash, extras (défaut : Haiku).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ai_inline_model: Option<AiModel>,
    /// Consentement de 1re utilisation (envoi des données à Anthropic) donné.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ai_consent: Option<bool>,
    /// Portée proposée à l'ouverture du panneau (défaut : cette note).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ai_default_scope: Option<AiScope>,
    /// Rechercher une nouvelle version de Note au démarrage (défaut : oui).
    /// Facultatif en entrée comme les réglages `ai*` : absent ⇒ valeur
    /// enregistrée gardée. N'empêche pas « Rechercher maintenant ».
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub update_check_enabled: Option<bool>,
}

impl Default for Settings {
    fn default() -> Self {
        // Valeurs par défaut de LocalSettingsService.cs (SpellCheckEnabled = true,
        // SpellCheckLanguage = 0 = English).
        let models = AiModels::default();
        Self {
            theme: Theme::System,
            spellcheck_enabled: true,
            spellcheck_language: "en-US".into(),
            sidebar_collapsed: false,
            // Décision Q15 : activé, avertissement à la 1re utilisation.
            ai_enabled: Some(true),
            // Décision Q2 : Sonnet pour le panneau, Haiku pour le reste.
            ai_panel_model: Some(models.panel),
            ai_inline_model: Some(models.inline),
            ai_consent: Some(false),
            ai_default_scope: Some(AiScope::Note),
            update_check_enabled: Some(true),
        }
    }
}

impl Settings {
    fn normalized(mut self) -> Self {
        let lang = self.spellcheck_language.trim();
        let d = Settings::default();
        self.spellcheck_language = if lang.is_empty() {
            d.spellcheck_language
        } else {
            lang.to_string()
        };
        self.ai_enabled = self.ai_enabled.or(d.ai_enabled);
        self.ai_panel_model = self.ai_panel_model.or(d.ai_panel_model);
        self.ai_inline_model = self.ai_inline_model.or(d.ai_inline_model);
        self.ai_consent = self.ai_consent.or(d.ai_consent);
        self.ai_default_scope = self.ai_default_scope.or(d.ai_default_scope);
        self.update_check_enabled = self.update_check_enabled.or(d.update_check_enabled);
        self
    }

    /// Réglages facultatifs (assistant, mises à jour) absents en entrée :
    /// repris de `stored`.
    fn keep_missing_optional(mut self, stored: &Settings) -> Self {
        self.ai_enabled = self.ai_enabled.or(stored.ai_enabled);
        self.ai_panel_model = self.ai_panel_model.or(stored.ai_panel_model);
        self.ai_inline_model = self.ai_inline_model.or(stored.ai_inline_model);
        self.ai_consent = self.ai_consent.or(stored.ai_consent);
        self.ai_default_scope = self.ai_default_scope.or(stored.ai_default_scope);
        self.update_check_enabled = self.update_check_enabled.or(stored.update_check_enabled);
        self
    }

    fn misses_optional(&self) -> bool {
        self.ai_enabled.is_none()
            || self.ai_panel_model.is_none()
            || self.ai_inline_model.is_none()
            || self.ai_consent.is_none()
            || self.ai_default_scope.is_none()
            || self.update_check_enabled.is_none()
    }

    /// Recherche des mises à jour au démarrage activée.
    pub fn update_check_enabled(&self) -> bool {
        self.update_check_enabled.unwrap_or(true)
    }

    /// Assistant activé.
    pub fn ai_enabled(&self) -> bool {
        self.ai_enabled.unwrap_or(true)
    }

    /// Modèles de l'assistant retenus.
    pub fn ai_models(&self) -> AiModels {
        let d = AiModels::default();
        AiModels {
            panel: self.ai_panel_model.unwrap_or(d.panel),
            inline: self.ai_inline_model.unwrap_or(d.inline),
        }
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

/// Zone (groupe d'onglets) de la vue scindée : sa barre d'onglets, son onglet
/// actif et sa part de la largeur.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct TabGroupState {
    pub tabs: Vec<TabState>,
    /// Index dans `tabs`.
    pub active_tab: Option<u32>,
    /// Part de la largeur des zones (poids flex, borné à [`MIN_GROUP_SIZE`], [`MAX_GROUP_SIZE`]).
    pub size: Option<f64>,
}

/// État de session d'un workspace sur cette machine (restitué tel quel,
/// après filtrage des pages supprimées). Objet complet en entrée comme en sortie.
///
/// Vue scindée : les zones sont dans `groups`. `openTabs` / `activeTab` sont un
/// **miroir hérité** (onglets de toutes les zones à la suite, onglet actif de la
/// zone active), recalculé depuis `groups` : une version précédente de l'app,
/// qui ignore `groups`, retrouve ainsi tous les onglets dans une seule barre.
/// `groups` vide = session d'avant la vue scindée (une zone, faite de `openTabs`).
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SessionState {
    /// Miroir hérité : onglets de toutes les zones, à la suite.
    pub open_tabs: Vec<TabState>,
    /// Miroir hérité : index dans `openTabs` de l'onglet actif de la zone active.
    pub active_tab: Option<u32>,
    /// Zones, de gauche à droite (absent ou vide = ancienne session, voir
    /// `openTabs`). Omis s'il est vide : une session sans zone garde la forme
    /// d'avant la vue scindée, en entrée comme en sortie.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub groups: Vec<TabGroupState>,
    /// Index dans `groups` de la zone active (omis s'il est absent).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_group: Option<u32>,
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
/// Nombre maximal de zones (Ctrl+1…8).
pub const MAX_GROUPS: usize = 8;
pub const MIN_GROUP_SIZE: f64 = 0.05;
pub const MAX_GROUP_SIZE: f64 = 0.95;

/// Index `active` borné à une liste de `n` éléments (`None` si elle est vide).
fn clamp_index(active: Option<u32>, n: usize) -> Option<u32> {
    match active {
        _ if n == 0 => None,
        Some(i) if (i as usize) < n => Some(i),
        Some(_) => u32::try_from(n - 1).ok(),
        None => None,
    }
}

/// Garde les éléments qui vérifient `keep`. L'élément actif suit son élément,
/// ou se replie sur le précédent s'il a disparu (le premier restant à défaut) ;
/// pas d'élément actif → reste sans élément actif.
fn retain_active<T>(
    items: Vec<T>,
    active: Option<u32>,
    mut keep: impl FnMut(&mut T) -> bool,
) -> (Vec<T>, Option<u32>) {
    let active = active.map(|i| i as usize);
    let mut new_active = None;
    let mut kept = Vec::with_capacity(items.len());
    for (i, mut item) in items.into_iter().enumerate() {
        if !keep(&mut item) {
            continue;
        }
        if let Some(a) = active
            && i <= a
        {
            new_active = Some(kept.len());
        }
        kept.push(item);
    }
    let active = match active {
        None => None,
        Some(_) if kept.is_empty() => None,
        Some(_) => new_active.and_then(|i| u32::try_from(i).ok()).or(Some(0)),
    };
    (kept, active)
}

/// Retire des onglets les pages qui n'existent plus : onglet fermé si sa page a
/// disparu, panneaux disparus retirés. L'onglet actif suit son onglet (ou se
/// replie sur le précédent s'il a disparu).
fn filter_tabs(
    tabs: Vec<TabState>,
    active: Option<u32>,
    exists: &HashSet<Uuid>,
) -> (Vec<TabState>, Option<u32>) {
    retain_active(tabs, active, |tab| {
        if !exists.contains(&tab.page_id) {
            return false;
        }
        tab.panes.retain(|p| exists.contains(p));
        true
    })
}

impl SessionState {
    /// Champs omis à l'écriture quand ils sont vides (relus par `read_json_lenient`).
    const OPTIONAL_KEYS: &'static [&'static str] = &["groups", "activeGroup"];

    /// Validation légère : largeur bornée, zones vides retirées, au plus
    /// [`MAX_GROUPS`] zones (les onglets des zones en trop rabattus dans la
    /// dernière : aucun onglet perdu), parts bornées, index actifs dans les
    /// bornes, miroir hérité recalculé depuis les zones.
    pub fn validated(mut self) -> Self {
        self.sidebar_width = self
            .sidebar_width
            .filter(|w| w.is_finite())
            .map(|w| w.clamp(MIN_SIDEBAR_WIDTH, MAX_SIDEBAR_WIDTH));
        let (groups, active_group) =
            retain_active(std::mem::take(&mut self.groups), self.active_group, |g| {
                !g.tabs.is_empty()
            });
        self.groups = groups;
        self.active_group = active_group;
        for g in &mut self.groups {
            g.active_tab = clamp_index(g.active_tab, g.tabs.len());
            g.size = g
                .size
                .filter(|s| s.is_finite())
                .map(|s| s.clamp(MIN_GROUP_SIZE, MAX_GROUP_SIZE));
        }
        self.fold_extra_groups();
        self.active_group = clamp_index(self.active_group, self.groups.len());
        self.sync_mirror();
        self.active_tab = clamp_index(self.active_tab, self.open_tabs.len());
        self
    }

    /// Au-delà de [`MAX_GROUPS`] zones, rabat les onglets des zones en trop (à
    /// la suite) dans la dernière zone gardée. Si la zone active était en trop,
    /// la dernière zone devient active, sur le même onglet actif.
    fn fold_extra_groups(&mut self) {
        if self.groups.len() <= MAX_GROUPS {
            return;
        }
        let extra = self.groups.split_off(MAX_GROUPS);
        let focused = self.active_group.map(|i| i as usize);
        let last = &mut self.groups[MAX_GROUPS - 1];
        for (k, g) in extra.into_iter().enumerate() {
            if focused == Some(MAX_GROUPS + k) {
                last.active_tab = g
                    .active_tab
                    .and_then(|i| u32::try_from(last.tabs.len() + i as usize).ok());
            }
            last.tabs.extend(g.tabs);
        }
        if focused.is_some_and(|f| f >= MAX_GROUPS) {
            self.active_group = u32::try_from(MAX_GROUPS - 1).ok();
        }
    }

    /// Recalcule le miroir hérité (`openTabs`, `activeTab`) depuis les zones.
    /// Sans zone (ancienne session), le miroir est la seule source : inchangé.
    fn sync_mirror(&mut self) {
        if self.groups.is_empty() {
            return;
        }
        let focused = self.active_group.map_or(0, |i| i as usize);
        let mut active = None;
        let mut tabs = Vec::new();
        for (gi, g) in self.groups.iter().enumerate() {
            if gi == focused {
                active = g
                    .active_tab
                    .and_then(|i| u32::try_from(tabs.len() + i as usize).ok());
            }
            tabs.extend(g.tabs.iter().cloned());
        }
        self.open_tabs = tabs;
        self.active_tab = active;
    }

    /// Retire les pages qui n'existent plus, zone par zone puis dans le miroir
    /// hérité. Une zone vidée est retirée ; la zone active suit sa zone (ou se
    /// replie sur la précédente).
    pub fn filtered(mut self, exists: &HashSet<Uuid>) -> Self {
        for g in &mut self.groups {
            (g.tabs, g.active_tab) = filter_tabs(std::mem::take(&mut g.tabs), g.active_tab, exists);
        }
        (self.open_tabs, self.active_tab) =
            filter_tabs(std::mem::take(&mut self.open_tabs), self.active_tab, exists);
        self.expanded_nodes.retain(|id| exists.contains(id));
        self.last_page_id = self.last_page_id.filter(|id| exists.contains(id));
        // Retire les zones vidées, recale la zone active et recalcule le miroir.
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
        let store = Self {
            dir: dir.into(),
            write_locks: Arc::default(),
        };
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
        read_json_lenient::<Settings>(&self.dir.join(SETTINGS_FILE), &[]).normalized()
    }

    /// Enregistre les réglages ; un réglage facultatif absent (assistant,
    /// mises à jour) garde la valeur enregistrée (relue sous le verrou du fichier).
    pub fn save_settings(&self, settings: Settings) -> AppResult<Settings> {
        let path = self.dir.join(SETTINGS_FILE);
        let file_lock = self.file_lock(&path);
        let _guard = file_lock.lock().unwrap_or_else(|e| e.into_inner());
        let settings = if settings.misses_optional() {
            settings.keep_missing_optional(&self.load_settings())
        } else {
            settings
        };
        let settings = settings.normalized();
        write_json(&path, &settings)?;
        Ok(settings)
    }

    fn session_path(&self, workspace: Uuid) -> PathBuf {
        self.dir
            .join(SESSIONS_DIR)
            .join(format!("{workspace}.json"))
    }

    pub fn load_session(&self, workspace: Uuid) -> SessionState {
        read_json_lenient::<SessionState>(
            &self.session_path(workspace),
            SessionState::OPTIONAL_KEYS,
        )
        .validated()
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
///
/// Seuls les champs connus sont repris : ceux de la valeur par défaut, plus
/// `optional` (champs que la valeur par défaut omet à l'écriture,
/// `skip_serializing_if`, ex. `SessionState::groups`). Une clé inconnue n'est
/// jamais gardée (pas de travail par clé inconnue au-delà du test d'appartenance).
fn read_json_lenient<T: Serialize + DeserializeOwned + Default>(
    path: &Path,
    optional: &[&str],
) -> T {
    let Some(serde_json::Value::Object(file)) = read_json::<serde_json::Value>(path) else {
        return T::default();
    };
    let Ok(serde_json::Value::Object(mut merged)) = serde_json::to_value(T::default()) else {
        return T::default();
    };
    for (key, value) in file {
        if !merged.contains_key(&key) && !optional.contains(&key.as_str()) {
            continue;
        }
        let previous = merged.insert(key.clone(), value);
        if serde_json::from_value::<T>(serde_json::Value::Object(merged.clone())).is_err() {
            eprintln!(
                "note-app: {} : champ « {key} » invalide, valeur par défaut",
                path.display()
            );
            match previous {
                Some(prev) => merged.insert(key, prev),
                None => merged.remove(&key),
            };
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
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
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
            Err(e)
                if e.kind() == std::io::ErrorKind::PermissionDenied
                    && attempt + 1 < RENAME_ATTEMPTS =>
            {
                attempt += 1;
                std::thread::sleep(std::time::Duration::from_millis(20 * u64::from(attempt)));
            }
            other => return other,
        }
    }
}

/// Écriture atomique : fichier temporaire unique, `fsync`, puis renommage.
fn write_json<T: Serialize>(path: &Path, value: &T) -> AppResult<()> {
    let parent = path
        .parent()
        .ok_or_else(|| AppError::internal("chemin de configuration invalide"))?;
    fs::create_dir_all(parent)?;
    let text = serde_json::to_string_pretty(value).map_err(|e| {
        AppError::new(
            ErrorKind::Internal,
            format!("sérialisation de {}: {e}", path.display()),
        )
    })?;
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
        return Err(AppError::new(
            ErrorKind::Io,
            format!("écriture de {} impossible : {e}", path.display()),
        ));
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
            workspaces: vec![WorkspaceEntry {
                id,
                name: "A".into(),
                icon: "📒".into(),
                root: dir.path().to_path_buf(),
            }],
            active_id: Some(id),
        };
        cfg.save_registry(&reg).unwrap();
        assert_eq!(cfg.load_registry(), reg);
        let text = fs::read_to_string(dir.path().join("cfg/workspaces.json")).unwrap();
        assert!(text.contains("\"activeId\""), "{text}");
        let upper = PathBuf::from(dir.path().to_string_lossy().to_uppercase());
        assert!(
            cfg.load_registry().find_by_root(&upper).is_some(),
            "comparaison insensible à la casse"
        );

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
            .save_settings(Settings {
                theme: Theme::Dark,
                spellcheck_enabled: false,
                spellcheck_language: "  ".into(),
                sidebar_collapsed: true,
                ..Settings::default()
            })
            .unwrap();
        assert_eq!(saved.spellcheck_language, "en-US");
        assert_eq!(cfg.load_settings(), saved);
        // Champs manquants → défauts.
        fs::write(dir.path().join("settings.json"), r#"{"theme":"light"}"#).unwrap();
        let s = cfg.load_settings();
        assert_eq!(s.theme, Theme::Light);
        assert!(s.spellcheck_enabled);
        // Champ mal typé ou inconnu → seul ce champ revient au défaut.
        fs::write(
            dir.path().join("settings.json"),
            r#"{"theme":"sepia","spellcheckEnabled":false,"x":1}"#,
        )
        .unwrap();
        let s = cfg.load_settings();
        assert_eq!(s.theme, Theme::System);
        assert!(!s.spellcheck_enabled);
        // Fichier corrompu → défauts.
        fs::write(dir.path().join("settings.json"), "\u{feff}{ pas du json").unwrap();
        assert_eq!(cfg.load_settings(), Settings::default());
    }

    /// Lot 11 : réglages de l'assistant. Un ancien `settings.json` (sans
    /// champ `ai*`) est relu sans perte, complété par les défauts (activé,
    /// Sonnet / Haiku, sans consentement, portée « note ») ; une valeur
    /// inconnue revient au défaut ; un champ absent en entrée garde la valeur
    /// enregistrée.
    #[test]
    fn ai_settings_are_tolerant_and_kept_when_missing() {
        let dir = tempfile::tempdir().unwrap();
        let cfg = ConfigStore::new(dir.path());
        let path = dir.path().join("settings.json");
        fs::write(&path, r#"{"theme":"dark","spellcheckEnabled":false,"spellcheckLanguage":"fr-FR","sidebarCollapsed":true}"#).unwrap();
        let s = cfg.load_settings();
        assert_eq!(
            (
                s.theme,
                s.spellcheck_enabled,
                s.spellcheck_language.as_str(),
                s.sidebar_collapsed
            ),
            (Theme::Dark, false, "fr-FR", true)
        );
        assert_eq!(s.ai_enabled, Some(true));
        assert_eq!(
            s.ai_models(),
            AiModels {
                panel: AiModel::Sonnet,
                inline: AiModel::Haiku
            }
        );
        assert_eq!(s.ai_consent, Some(false));
        assert_eq!(s.ai_default_scope, Some(AiScope::Note));
        // Sortie : tous les champs présents.
        let json = serde_json::to_value(&s).unwrap();
        for k in [
            "aiEnabled",
            "aiPanelModel",
            "aiInlineModel",
            "aiConsent",
            "aiDefaultScope",
        ] {
            assert!(json.get(k).is_some(), "{k} absent : {json}");
        }

        // Valeurs inconnues ou mal typées : défaut pour ce champ seulement.
        fs::write(
            &path,
            r#"{"theme":"light","aiEnabled":"oui","aiPanelModel":"gpt-5","aiInlineModel":"opus","aiConsent":true,"aiDefaultScope":"monde"}"#,
        )
        .unwrap();
        let s = cfg.load_settings();
        assert_eq!(s.theme, Theme::Light);
        assert_eq!(s.ai_enabled, Some(true));
        assert_eq!(
            s.ai_models(),
            AiModels {
                panel: AiModel::Sonnet,
                inline: AiModel::Opus
            }
        );
        assert_eq!(s.ai_consent, Some(true));
        assert_eq!(s.ai_default_scope, Some(AiScope::Note));
        // `null` : défaut.
        fs::write(&path, r#"{"aiEnabled":null,"aiConsent":null}"#).unwrap();
        let s = cfg.load_settings();
        assert_eq!((s.ai_enabled, s.ai_consent), (Some(true), Some(false)));

        // Enregistrement complet puis partiel (front qui n'a pas lu les réglages) :
        // les champs `ai*` absents gardent la valeur enregistrée.
        let full = Settings {
            ai_enabled: Some(false),
            ai_panel_model: Some(AiModel::Opus),
            ai_inline_model: Some(AiModel::Sonnet),
            ai_consent: Some(true),
            ai_default_scope: Some(AiScope::Workspace),
            ..Settings::default()
        };
        assert_eq!(cfg.save_settings(full.clone()).unwrap(), full);
        let partial: Settings =
            serde_json::from_str(r#"{"theme":"dark","spellcheckEnabled":true,"spellcheckLanguage":"en-US","sidebarCollapsed":false}"#).unwrap();
        assert_eq!(partial.ai_consent, None);
        let saved = cfg.save_settings(partial).unwrap();
        assert_eq!(saved.theme, Theme::Dark);
        assert_eq!(
            saved,
            Settings {
                theme: Theme::Dark,
                ..full.clone()
            }
        );
        assert_eq!(cfg.load_settings(), saved);
        // Un champ explicite l'emporte.
        let revoked = cfg
            .save_settings(Settings {
                ai_consent: Some(false),
                ..saved
            })
            .unwrap();
        assert_eq!(revoked.ai_consent, Some(false));
        assert_eq!(cfg.load_settings().ai_enabled, Some(false));
    }

    /// Réglage « Rechercher les mises à jour au démarrage » : activé par
    /// défaut (ancien fichier sans le champ), tolérant (mal typé ou `null` ⇒
    /// défaut, sans toucher aux autres champs), gardé s'il est absent en entrée.
    #[test]
    fn update_check_setting_is_tolerant_and_kept_when_missing() {
        let dir = tempfile::tempdir().unwrap();
        let cfg = ConfigStore::new(dir.path());
        let path = dir.path().join("settings.json");
        // Ancien fichier (version 1.5.0) : activé.
        fs::write(&path, r#"{"theme":"dark","aiConsent":true}"#).unwrap();
        let s = cfg.load_settings();
        assert_eq!(s.update_check_enabled, Some(true));
        assert!(s.update_check_enabled());
        assert_eq!((s.theme, s.ai_consent), (Theme::Dark, Some(true)));
        assert_eq!(
            serde_json::to_value(&s).unwrap()["updateCheckEnabled"],
            serde_json::json!(true)
        );
        // Mal typé, `null` : défaut pour ce champ seulement.
        for bad in [r#""non""#, "0", "null", "[]"] {
            fs::write(
                &path,
                format!(r#"{{"theme":"light","updateCheckEnabled":{bad}}}"#),
            )
            .unwrap();
            let s = cfg.load_settings();
            assert_eq!(
                (s.theme, s.update_check_enabled),
                (Theme::Light, Some(true)),
                "{bad}"
            );
        }
        fs::write(&path, r#"{"updateCheckEnabled":false}"#).unwrap();
        assert!(!cfg.load_settings().update_check_enabled());
        // Désactivé puis enregistrement sans le champ : reste désactivé.
        let off = cfg
            .save_settings(Settings {
                update_check_enabled: Some(false),
                ..Settings::default()
            })
            .unwrap();
        assert_eq!(off.update_check_enabled, Some(false));
        let partial: Settings =
            serde_json::from_str(r#"{"theme":"dark","spellcheckEnabled":true,"spellcheckLanguage":"en-US","sidebarCollapsed":false,"aiConsent":true}"#).unwrap();
        assert_eq!(partial.update_check_enabled, None);
        let saved = cfg.save_settings(partial).unwrap();
        assert_eq!(
            (saved.theme, saved.update_check_enabled),
            (Theme::Dark, Some(false))
        );
        assert_eq!(cfg.load_settings().update_check_enabled, Some(false));
        // Un champ explicite l'emporte.
        assert_eq!(
            cfg.save_settings(Settings {
                update_check_enabled: Some(true),
                ..saved
            })
            .unwrap()
            .update_check_enabled,
            Some(true)
        );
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
                        let s = Settings {
                            spellcheck_language: format!("t{t}-{i}"),
                            ..Settings::default()
                        };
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
            fs::File::options()
                .write(true)
                .open(f)
                .unwrap()
                .set_modified(past)
                .unwrap();
        }
        let _cfg = ConfigStore::new(dir.path());
        assert!(
            !old.exists() && !old_session.exists(),
            "orphelins anciens supprimés"
        );
        assert!(
            fresh.exists(),
            "temporaire récent (écriture en cours ailleurs) gardé"
        );
        assert!(keep.exists());
    }

    #[test]
    fn session_validation_and_filter() {
        let dir = tempfile::tempdir().unwrap();
        let cfg = ConfigStore::new(dir.path());
        let ws = Uuid::new_v4();
        assert_eq!(cfg.load_session(ws), SessionState::default());
        let [a, b, c, gone] = [
            Uuid::new_v4(),
            Uuid::new_v4(),
            Uuid::new_v4(),
            Uuid::new_v4(),
        ];
        let session = SessionState {
            open_tabs: vec![
                TabState {
                    page_id: a,
                    panes: vec![b, gone],
                },
                TabState {
                    page_id: gone,
                    panes: vec![],
                },
                TabState {
                    page_id: c,
                    panes: vec![],
                },
            ],
            active_tab: Some(9),
            sidebar_collapsed: Some(true),
            sidebar_width: Some(5.0),
            expanded_nodes: vec![a, gone],
            last_page_id: Some(gone),
            ..Default::default()
        };
        let saved = cfg.save_session(ws, session).unwrap();
        assert_eq!(saved.active_tab, Some(2));
        assert_eq!(saved.sidebar_width, Some(MIN_SIDEBAR_WIDTH));
        let loaded = cfg.load_session(ws);
        assert_eq!(loaded, saved);

        let exists: HashSet<Uuid> = [a, b, c].into_iter().collect();
        let f = loaded.filtered(&exists);
        assert_eq!(
            f.open_tabs,
            vec![
                TabState {
                    page_id: a,
                    panes: vec![b]
                },
                TabState {
                    page_id: c,
                    panes: vec![]
                }
            ]
        );
        assert_eq!(f.active_tab, Some(1), "l'onglet actif (c) suit son onglet");
        assert_eq!(f.expanded_nodes, vec![a]);
        assert_eq!(f.last_page_id, None);

        // Pas d'onglet actif : reste `None` (non-régression : ne pas inventer Some(0)).
        let none_active = SessionState {
            open_tabs: vec![TabState {
                page_id: a,
                panes: vec![],
            }],
            active_tab: None,
            ..Default::default()
        };
        assert_eq!(none_active.filtered(&exists).active_tab, None);

        // Onglet actif supprimé → replie sur le précédent.
        let s = SessionState {
            open_tabs: vec![
                TabState {
                    page_id: a,
                    panes: vec![],
                },
                TabState {
                    page_id: gone,
                    panes: vec![],
                },
            ],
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

    fn tab(page_id: Uuid) -> TabState {
        TabState {
            page_id,
            panes: vec![],
        }
    }

    fn group(tabs: Vec<TabState>, active_tab: Option<u32>, size: Option<f64>) -> TabGroupState {
        TabGroupState {
            tabs,
            active_tab,
            size,
        }
    }

    #[test]
    fn old_session_without_groups_is_read_as_is() {
        // Fichier écrit avant la vue scindée : pas de `groups` ni d'`activeGroup`.
        let dir = tempfile::tempdir().unwrap();
        let cfg = ConfigStore::new(dir.path());
        let ws = Uuid::new_v4();
        let [a, b] = [Uuid::new_v4(), Uuid::new_v4()];
        fs::create_dir_all(dir.path().join(SESSIONS_DIR)).unwrap();
        fs::write(
            dir.path().join(SESSIONS_DIR).join(format!("{ws}.json")),
            format!(
                r#"{{"openTabs":[{{"pageId":"{a}","panes":["{b}"]}},{{"pageId":"{b}","panes":[]}}],"activeTab":1,"sidebarCollapsed":null,"sidebarWidth":250,"expandedNodes":[],"lastPageId":"{b}"}}"#
            ),
        )
        .unwrap();
        let s = cfg.load_session(ws);
        assert!(
            s.groups.is_empty(),
            "ancienne session : pas de zone (le front en fait une seule)"
        );
        assert_eq!(s.active_group, None);
        assert_eq!(
            s.open_tabs,
            vec![
                TabState {
                    page_id: a,
                    panes: vec![b]
                },
                tab(b)
            ]
        );
        assert_eq!(s.active_tab, Some(1));
        assert_eq!(s.sidebar_width, Some(250.0));

        // Sans zone, la session garde sa forme d'avant (ni `groups` ni `activeGroup`).
        let json = serde_json::to_value(&s).unwrap();
        assert!(
            json.get("groups").is_none() && json.get("activeGroup").is_none(),
            "{json}"
        );
        let back: SessionState = serde_json::from_value(json).unwrap();
        assert_eq!(back, s);

        // Zones illisibles : ignorées, le reste est conservé.
        fs::write(
            dir.path().join(SESSIONS_DIR).join(format!("{ws}.json")),
            format!(r#"{{"groups":"oups","activeGroup":-1,"openTabs":[{{"pageId":"{a}","panes":[]}}],"activeTab":0,"inconnu":1}}"#),
        )
        .unwrap();
        let bad = cfg.load_session(ws);
        assert!(bad.groups.is_empty());
        assert_eq!(bad.active_group, None);
        assert_eq!(bad.open_tabs, vec![tab(a)]);
        assert_eq!(bad.active_tab, Some(0));

        // Filtrage d'une ancienne session : inchangé (miroir seul).
        let exists: HashSet<Uuid> = [b].into_iter().collect();
        let f = s.filtered(&exists);
        assert!(f.groups.is_empty());
        assert_eq!(f.open_tabs, vec![tab(b)]);
        assert_eq!(f.active_tab, Some(0));
    }

    #[test]
    fn groups_rebuild_the_legacy_mirror() {
        let dir = tempfile::tempdir().unwrap();
        let cfg = ConfigStore::new(dir.path());
        let ws = Uuid::new_v4();
        let [a, b, c] = [Uuid::new_v4(), Uuid::new_v4(), Uuid::new_v4()];
        let session = SessionState {
            // Miroir faux exprès : recalculé depuis les zones.
            open_tabs: vec![tab(c)],
            active_tab: Some(0),
            groups: vec![
                group(vec![tab(a), tab(b)], Some(0), Some(0.6)),
                group(vec![tab(c), tab(a)], Some(1), Some(0.4)),
            ],
            active_group: Some(1),
            ..Default::default()
        };
        let saved = cfg.save_session(ws, session).unwrap();
        assert_eq!(
            saved.open_tabs,
            vec![tab(a), tab(b), tab(c), tab(a)],
            "onglets de toutes les zones à la suite"
        );
        assert_eq!(saved.active_tab, Some(3), "onglet actif de la zone active");
        assert_eq!(cfg.load_session(ws), saved);

        // Une ancienne version de l'app (sans `groups`) lit le miroir : tous les onglets dans une barre.
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct OldSession {
            open_tabs: Vec<TabState>,
            active_tab: Option<u32>,
        }
        let text =
            fs::read_to_string(dir.path().join(SESSIONS_DIR).join(format!("{ws}.json"))).unwrap();
        let old: OldSession = serde_json::from_str(&text).unwrap();
        assert_eq!(old.open_tabs.len(), 4);
        assert_eq!(old.active_tab, Some(3));
    }

    #[test]
    fn groups_are_bounded() {
        let [a, b] = [Uuid::new_v4(), Uuid::new_v4()];
        let s = SessionState {
            groups: vec![
                group(vec![tab(a)], Some(5), Some(0.0)),
                group(vec![], Some(0), Some(0.5)),
                group(vec![tab(a), tab(b)], None, Some(f64::NAN)),
                group(vec![tab(b)], Some(0), Some(2.0)),
            ],
            active_group: Some(9),
            ..Default::default()
        }
        .validated();
        assert_eq!(s.groups.len(), 3, "zone vide retirée");
        assert_eq!(s.groups[0].active_tab, Some(0), "onglet actif borné");
        assert_eq!(s.groups[0].size, Some(MIN_GROUP_SIZE));
        assert_eq!(s.groups[1].active_tab, None);
        assert_eq!(s.groups[1].size, None, "part non finie oubliée");
        assert_eq!(s.groups[2].size, Some(MAX_GROUP_SIZE));
        assert_eq!(s.active_group, Some(2), "zone active bornée");
        assert_eq!(s.active_tab, Some(3));

        // Plus de MAX_GROUPS zones : les onglets des zones en trop sont rabattus
        // dans la dernière (aucun onglet perdu) ; la zone active en trop devient
        // la dernière, sur le même onglet.
        let pages: Vec<Uuid> = (0..12).map(|_| Uuid::new_v4()).collect();
        let many = SessionState {
            groups: pages
                .iter()
                .map(|&p| group(vec![tab(a), tab(p)], Some(1), None))
                .collect(),
            active_group: Some(10),
            ..Default::default()
        }
        .validated();
        assert_eq!(many.groups.len(), MAX_GROUPS);
        assert_eq!(many.open_tabs.len(), 24, "aucun onglet perdu");
        let last = &many.groups[MAX_GROUPS - 1];
        assert_eq!(last.tabs.len(), 10, "zones 8 à 12 rabattues dans la 8e");
        assert_eq!(
            many.active_group,
            Some(u32::try_from(MAX_GROUPS - 1).unwrap())
        );
        assert_eq!(
            last.active_tab,
            Some(7),
            "onglet actif de l'ancienne zone 11"
        );
        assert_eq!(last.tabs[7].page_id, pages[10]);
        let kept = SessionState {
            active_group: Some(2),
            ..many.clone()
        }
        .validated();
        assert_eq!(kept.active_group, Some(2));

        let empty = SessionState {
            groups: vec![group(vec![], None, None)],
            active_group: Some(0),
            ..Default::default()
        }
        .validated();
        assert!(empty.groups.is_empty());
        assert_eq!(empty.active_group, None);
    }

    #[test]
    fn groups_are_filtered_one_by_one() {
        let [a, b, c, gone] = [
            Uuid::new_v4(),
            Uuid::new_v4(),
            Uuid::new_v4(),
            Uuid::new_v4(),
        ];
        let exists: HashSet<Uuid> = [a, b, c].into_iter().collect();
        let s = SessionState {
            groups: vec![
                group(
                    vec![
                        TabState {
                            page_id: a,
                            panes: vec![gone, b],
                        },
                        tab(gone),
                        tab(b),
                    ],
                    Some(1),
                    Some(0.5),
                ),
                group(vec![tab(c)], Some(0), Some(0.5)),
            ],
            active_group: Some(0),
            ..Default::default()
        }
        .validated()
        .filtered(&exists);
        let a_b = TabState {
            page_id: a,
            panes: vec![b],
        };
        assert_eq!(
            s.groups[0].tabs,
            vec![a_b.clone(), tab(b)],
            "onglet disparu fermé, panneau disparu retiré"
        );
        assert_eq!(
            s.groups[0].active_tab,
            Some(0),
            "onglet actif disparu : replié sur le précédent"
        );
        assert_eq!(s.groups[1].tabs, vec![tab(c)]);
        assert_eq!(s.open_tabs, vec![a_b, tab(b), tab(c)]);
        assert_eq!(s.active_tab, Some(0));
        assert_eq!(s.active_group, Some(0));

        // Zone vidée : retirée, la zone active suit sa zone.
        let s = SessionState {
            groups: vec![
                group(vec![tab(gone)], Some(0), None),
                group(vec![tab(a)], Some(0), None),
                group(vec![tab(b), tab(c)], Some(1), None),
            ],
            active_group: Some(2),
            ..Default::default()
        }
        .validated()
        .filtered(&exists);
        assert_eq!(s.groups.len(), 2);
        assert_eq!(s.active_group, Some(1));
        assert_eq!(s.open_tabs, vec![tab(a), tab(b), tab(c)]);
        assert_eq!(s.active_tab, Some(2));

        // Zone active vidée : repli sur la précédente.
        let s = SessionState {
            groups: vec![
                group(vec![tab(a)], Some(0), None),
                group(vec![tab(gone)], Some(0), None),
            ],
            active_group: Some(1),
            ..Default::default()
        }
        .validated()
        .filtered(&exists);
        assert_eq!(s.groups.len(), 1);
        assert_eq!(s.active_group, Some(0));
        assert_eq!(s.active_tab, Some(0));

        // Toutes les zones vidées : plus de zone ni d'onglet.
        let s = SessionState {
            groups: vec![group(vec![tab(gone)], Some(0), None)],
            active_group: Some(0),
            ..Default::default()
        }
        .validated()
        .filtered(&exists);
        assert!(s.groups.is_empty() && s.open_tabs.is_empty());
        assert_eq!((s.active_group, s.active_tab), (None, None));
    }

    #[test]
    fn many_unknown_keys_are_skipped_quickly() {
        // Fichier corrompu : des dizaines de milliers de clés inconnues ne
        // doivent pas rendre la lecture quadratique (aucune n'est gardée).
        let dir = tempfile::tempdir().unwrap();
        let cfg = ConfigStore::new(dir.path());
        let ws = Uuid::new_v4();
        let a = Uuid::new_v4();
        let mut file = serde_json::Map::new();
        for i in 0..50_000 {
            file.insert(format!("inconnu{i}"), serde_json::Value::from(i));
        }
        file.insert(
            "openTabs".into(),
            serde_json::json!([{ "pageId": a, "panes": [] }]),
        );
        file.insert("activeTab".into(), serde_json::json!(0));
        fs::create_dir_all(dir.path().join(SESSIONS_DIR)).unwrap();
        fs::write(
            dir.path().join(SESSIONS_DIR).join(format!("{ws}.json")),
            serde_json::Value::Object(file).to_string(),
        )
        .unwrap();
        let start = std::time::Instant::now();
        let s = cfg.load_session(ws);
        let took = start.elapsed();
        assert_eq!(s.open_tabs, vec![tab(a)]);
        assert_eq!(s.active_tab, Some(0));
        assert!(
            took < std::time::Duration::from_secs(2),
            "lecture trop lente : {took:?}"
        );
    }

    #[test]
    fn session_rewritten_by_an_old_app_is_one_group() {
        // La nouvelle app écrit deux zones ; une ancienne app relit le miroir,
        // ferme un onglet et réécrit la session sans `groups` (champ inconnu
        // d'elle). Relue par la nouvelle app : une seule zone (celle du miroir),
        // sans onglet perdu ni ressuscité.
        let dir = tempfile::tempdir().unwrap();
        let cfg = ConfigStore::new(dir.path());
        let ws = Uuid::new_v4();
        let [a, b, c] = [Uuid::new_v4(), Uuid::new_v4(), Uuid::new_v4()];
        cfg.save_session(
            ws,
            SessionState {
                groups: vec![
                    group(vec![tab(a), tab(b)], Some(0), Some(0.5)),
                    group(vec![tab(c)], Some(0), Some(0.5)),
                ],
                active_group: Some(1),
                ..Default::default()
            },
        )
        .unwrap();

        #[derive(Serialize, Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct OldSession {
            open_tabs: Vec<TabState>,
            active_tab: Option<u32>,
            sidebar_collapsed: Option<bool>,
            sidebar_width: Option<f64>,
            expanded_nodes: Vec<Uuid>,
            last_page_id: Option<Uuid>,
        }
        let path = dir.path().join(SESSIONS_DIR).join(format!("{ws}.json"));
        let mut old: OldSession =
            serde_json::from_str(&fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(old.open_tabs, vec![tab(a), tab(b), tab(c)]);
        old.open_tabs.remove(1); // l'ancienne app ferme b
        old.active_tab = Some(1);
        fs::write(&path, serde_json::to_string(&old).unwrap()).unwrap();

        let s = cfg.load_session(ws);
        assert!(
            s.groups.is_empty(),
            "plus de zone : le front en fait une seule"
        );
        assert_eq!(s.active_group, None);
        assert_eq!(
            s.open_tabs,
            vec![tab(a), tab(c)],
            "b reste fermé, a et c gardés"
        );
        assert_eq!(s.active_tab, Some(1));
    }
}
