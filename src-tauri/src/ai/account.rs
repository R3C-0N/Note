//! Installation, connexion et mise à jour de Claude Code depuis Note.
//!
//! - **État de connexion** : `claude auth status --json` (sans fenêtre,
//!   environnement en liste blanche, dossier de travail temporaire vide, délai
//!   [`AUTH_TIMEOUT`]), lu tolérant ([`parse_auth_status`]) et mis en cache
//!   ([`AuthCache`]) : « connecté » [`LOGGED_IN_TTL`], « non connecté »
//!   [`LOGGED_OUT_TTL`], lecture en échec [`READ_FAILURE_TTL`] ; oublié à une
//!   connexion, une déconnexion, au bouton « Vérifier » ou si `claude.exe`
//!   change.
//! - **Opérations** ([`SetupCommand`]) : le front n'envoie qu'une intention
//!   (`AiSetupAction`) ; programme, arguments et adresse sont des
//!   **constantes** de ce fichier. Installation : installateur officiel
//!   d'Anthropic ([`INSTALL_SCRIPT_URL`], HTTPS) dans une console PowerShell
//!   **visible** ; connexion (`auth login --claudeai`, ou `--sso`) et mise à
//!   jour (`update`) : `claude.exe` dans une console visible (la connexion peut
//!   demander de coller un code : il lui faut un terminal) ; déconnexion
//!   (`auth logout`) : sans fenêtre. Aucune donnée de l'utilisateur sur une
//!   ligne de commande (ni adresse e-mail, ni texte).
//! - [`SetupLauncher`] : lanceur injectable (doublures des tests : aucun vrai
//!   installateur, aucune vraie connexion).

use std::ffi::OsString;
use std::io::Read as _;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use super::locate::{FileStamp, file_stamp};
use super::{run, spawn};
use crate::dto::{AiAuthMode, AiSetupAction};

/// Délai de `claude auth status`.
pub const AUTH_TIMEOUT: Duration = Duration::from_secs(8);

/// Durée de validité d'un résultat « non connecté » en cache : l'utilisateur
/// peut se connecter hors de Note (terminal).
pub const LOGGED_OUT_TTL: Duration = Duration::from_secs(30);

/// Durée de validité d'un résultat « connecté » en cache : connexion expirée,
/// révoquée ou fermée dans un terminal, vue au plus tard après ce délai
/// (relecture à l'ouverture du panneau ou des réglages).
pub const LOGGED_IN_TTL: Duration = Duration::from_secs(5 * 60);

/// Durée de validité d'une lecture en échec (délai dépassé, sortie
/// illisible) : pas de nouveau processus de 8 s à chaque `ai_status`.
pub const READ_FAILURE_TTL: Duration = Duration::from_secs(30);

/// Installateur officiel (documentation d'Anthropic, « Install Claude Code »,
/// Windows PowerShell : `irm https://claude.ai/install.ps1 | iex`).
pub const INSTALL_SCRIPT_URL: &str = "https://claude.ai/install.ps1";

/// Page d'installation officielle (échec de l'installation automatique).
pub const INSTALL_HELP_URL: &str = "https://code.claude.com/docs/en/setup";

/// Script de la console d'installation : constante, sans guillemet double
/// (citation sûre sur la ligne de commande) ni donnée variable. Le
/// téléchargement et l'exécution de l'installateur officiel se font dans un
/// PowerShell **enfant** : son `exit` (échec) ne ferme pas la console avant
/// que l'utilisateur ait lu le message. Succès : fermeture après 4 s ;
/// échec : message, lien d'aide, attente d'Entrée, code de sortie transmis.
pub const INSTALL_SCRIPT: &str = concat!(
    "$Host.UI.RawUI.WindowTitle = 'Installation de Claude Code'; ",
    "Write-Host 'Installation de Claude Code par le programme officiel d''Anthropic (https://claude.ai/install.ps1).'; ",
    "Write-Host 'Le téléchargement peut prendre une minute, sans indication de progression.'; ",
    "Write-Host ''; ",
    "& (Join-Path $PSHOME 'powershell.exe') -NoLogo -NoProfile -Command 'irm https://claude.ai/install.ps1 | iex'; ",
    "$code = $LASTEXITCODE; ",
    "if ($code -eq 0) { Write-Host ''; Write-Host 'Claude Code est installé : retournez dans Note. Cette fenêtre va se fermer.' -ForegroundColor Green; Start-Sleep -Seconds 4; exit 0 }; ",
    "Write-Host ''; ",
    "Write-Host ('L''installation a échoué (code ' + $code + ').') -ForegroundColor Red; ",
    "Write-Host 'Aide : https://code.claude.com/docs/en/setup'; ",
    "[void](Read-Host 'Appuyez sur Entrée pour fermer cette fenêtre'); ",
    "exit $code",
);

/// Variables ajoutées à la liste blanche de `spawn::ENV_ALLOW` pour la
/// console d'installation (PowerShell et l'installateur en ont besoin).
/// Jamais `PSModulePath` : celui de PowerShell 7 ferait charger à Windows
/// PowerShell 5.1 des modules d'une autre version (il recalcule le sien).
pub const INSTALL_ENV_EXTRA: &[&str] = &[
    "USERNAME",
    "USERDOMAIN",
    "COMPUTERNAME",
    "PROCESSOR_IDENTIFIER",
    "PROCESSOR_ARCHITEW6432",
];

/// État de connexion lu par `claude auth status`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AuthState {
    pub logged_in: bool,
    /// `None` : non connecté ou champ absent.
    pub mode: Option<AiAuthMode>,
}

impl AuthState {
    pub const LOGGED_OUT: AuthState = AuthState {
        logged_in: false,
        mode: None,
    };
    pub const SUBSCRIPTION: AuthState = AuthState {
        logged_in: true,
        mode: Some(AiAuthMode::Subscription),
    };
    pub const CONSOLE: AuthState = AuthState {
        logged_in: true,
        mode: Some(AiAuthMode::Console),
    };

    /// Connecté avec l'abonnement (ou un mode inconnu : le contrôle
    /// `apiKeySource` du flux reste la dernière barrière).
    pub fn usable(self) -> bool {
        self.logged_in && self.mode != Some(AiAuthMode::Console)
    }

    /// Connecté avec l'abonnement Claude (`authMethod` = `claude.ai`).
    pub fn subscription(self) -> bool {
        self.logged_in && self.mode == Some(AiAuthMode::Subscription)
    }
}

/// Mode d'après `authMethod`, comparé à des valeurs **exactes** (celles du
/// CLI 2.1.345, `/login`) : `claude.ai` (abonnement, connexion SSO
/// d'entreprise comprise : elle passe par claude.ai) et `console` (Console
/// Anthropic, clé API). Toute autre valeur : `Other`, non bloquant (le
/// garde-fou principal est `apiKeySource` / `apiProvider`, lus avant).
pub fn auth_mode(method: &str) -> AiAuthMode {
    match method {
        "claude.ai" => AiAuthMode::Subscription,
        "console" => AiAuthMode::Console,
        _ => AiAuthMode::Other,
    }
}

/// Instant d'expiration lu dans `loginExpiresAt` : nombre (millisecondes
/// depuis 1970, ou secondes s'il est petit) ou date RFC 3339. `None` :
/// absent ou illisible (ignoré).
fn expires_at(v: &serde_json::Value) -> Option<chrono::DateTime<chrono::Utc>> {
    use chrono::TimeZone as _;
    let from_num = |n: f64| {
        let ms = if n.abs() < 1e11 { n * 1000.0 } else { n };
        chrono::Utc.timestamp_millis_opt(ms as i64).single()
    };
    match v {
        serde_json::Value::Number(n) => from_num(n.as_f64()?),
        serde_json::Value::String(s) => match s.trim().parse::<f64>() {
            Ok(n) => from_num(n),
            Err(_) => chrono::DateTime::parse_from_rfc3339(s.trim())
                .ok()
                .map(|d| d.with_timezone(&chrono::Utc)),
        },
        _ => None,
    }
}

/// Lit la sortie de `claude auth status --json` (objet JSON avec `loggedIn`,
/// `authMethod`…). `None` : sortie illisible (pas de JSON, pas de `loggedIn`).
/// Seuls `loggedIn`, `loginExpiresAt`, `authMethod`, `apiKeySource` et
/// `apiProvider` sont lus : adresse, organisation et autres champs sont
/// ignorés (jamais gardés). Connexion expirée (`loginExpiresAt` passé) : non
/// connecté.
pub fn parse_auth_status(out: &str) -> Option<AuthState> {
    parse_auth_status_at(out, chrono::Utc::now())
}

/// [`parse_auth_status`] à l'instant `now` (tests).
pub fn parse_auth_status_at(out: &str, now: chrono::DateTime<chrono::Utc>) -> Option<AuthState> {
    let start = out.find('{')?;
    let end = out.rfind('}')?;
    let v: serde_json::Value = serde_json::from_str(out.get(start..=end)?).ok()?;
    let logged_in = v.get("loggedIn")?.as_bool()?;
    let expired = v
        .get("loginExpiresAt")
        .and_then(expires_at)
        .is_some_and(|t| t <= now);
    if !logged_in || expired {
        return Some(AuthState::LOGGED_OUT);
    }
    let api_key = v
        .get("apiKeySource")
        .and_then(|s| s.as_str())
        .is_some_and(|s| !s.is_empty() && s != "none");
    let third_party = v
        .get("apiProvider")
        .and_then(|s| s.as_str())
        .is_some_and(|s| !s.is_empty() && s != "firstParty");
    let mode = if api_key {
        AiAuthMode::Console
    } else if third_party {
        AiAuthMode::Other
    } else {
        v.get("authMethod")
            .and_then(|s| s.as_str())
            .map(auth_mode)
            .unwrap_or(AiAuthMode::Other)
    };
    Some(AuthState {
        logged_in: true,
        mode: Some(mode),
    })
}

/// Lance `exe args` sans fenêtre (environnement filtré + `extra`, dossier de
/// travail temporaire vide supprimé après, Job Object), lit la sortie
/// standard (64 Kio au plus) ; `None` si lancement impossible ou délai
/// dépassé (le processus est tué). Renvoie le code de sortie et la sortie.
pub fn capture(
    exe: &Path,
    args: &[&str],
    extra: &[(OsString, OsString)],
    timeout: Duration,
) -> Option<(Option<i32>, String)> {
    let cwd = run::make_work_dir(&run::default_temp_root()).ok()?;
    let out = capture_in(exe, args, extra, &cwd, timeout);
    run::remove_work_dir(&cwd);
    out
}

fn capture_in(
    exe: &Path,
    args: &[&str],
    extra: &[(OsString, OsString)],
    cwd: &Path,
    timeout: Duration,
) -> Option<(Option<i32>, String)> {
    let env = spawn::child_env(std::env::vars_os(), extra);
    let args: Vec<String> = args.iter().map(|a| a.to_string()).collect();
    let mut s = spawn::spawn_in_job(exe, &args, cwd, &env, false).ok()?;
    let mut out = s.child.stdout.take()?;
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let mut buf = Vec::new();
        let _ = out.by_ref().take(64 * 1024).read_to_end(&mut buf);
        let _ = tx.send(buf);
    });
    let deadline = Instant::now() + timeout;
    let status = loop {
        match s.child.try_wait() {
            Ok(Some(st)) => break Some(st),
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(20)),
            _ => break None,
        }
    };
    let Some(status) = status else {
        s.job.terminate();
        let _ = s.child.kill();
        let _ = s.child.wait();
        return None;
    };
    let left = deadline
        .saturating_duration_since(Instant::now())
        .max(Duration::from_millis(200));
    let bytes = rx.recv_timeout(left).ok();
    s.job.terminate();
    Some((
        status.code(),
        String::from_utf8_lossy(&bytes.unwrap_or_default()).into_owned(),
    ))
}

/// `claude auth status --json` ; `None` : lancement impossible, délai
/// dépassé ou sortie illisible (le code de sortie est ignoré : non connecté,
/// le CLI peut sortir en erreur avec un JSON valide).
pub fn read_auth_status(
    exe: &Path,
    extra: &[(OsString, OsString)],
    timeout: Duration,
) -> Option<AuthState> {
    let (_, out) = capture(exe, &["auth", "status", "--json"], extra, timeout)?;
    parse_auth_status(&out)
}

/// Cache de l'état de connexion : par chemin et empreinte de `claude.exe`.
/// « Connecté » au plus [`LOGGED_IN_TTL`], « non connecté » au plus
/// [`LOGGED_OUT_TTL`], lecture en échec (`None`) au plus
/// [`READ_FAILURE_TTL`] ; tout est oublié par [`Self::forget`] (connexion,
/// déconnexion, « Vérifier », demande en `notLoggedIn`). Le verrou n'est
/// jamais tenu pendant la lecture.
#[derive(Debug, Default)]
pub struct AuthCache {
    entry: Mutex<Option<CachedAuth>>,
}

#[derive(Debug, Clone)]
struct CachedAuth {
    path: PathBuf,
    stamp: Option<FileStamp>,
    /// `None` : lecture en échec.
    state: Option<AuthState>,
    at: Instant,
    /// Vieillissement ajouté par les tests : reculer `at` échoue sous Windows
    /// quand la machine a démarré depuis moins longtemps que le recul voulu.
    #[cfg(test)]
    aged: Duration,
}

impl CachedAuth {
    fn age(&self) -> Duration {
        #[cfg(test)]
        return self.at.elapsed() + self.aged;
        #[cfg(not(test))]
        self.at.elapsed()
    }

    fn ttl(&self) -> Duration {
        match self.state {
            Some(s) if s.logged_in => LOGGED_IN_TTL,
            Some(_) => LOGGED_OUT_TTL,
            None => READ_FAILURE_TTL,
        }
    }
}

impl AuthCache {
    fn lock(&self) -> std::sync::MutexGuard<'_, Option<CachedAuth>> {
        self.entry.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// État en cache pour `exe`, sinon lu par `read` (puis mis en cache).
    pub fn get_with(
        &self,
        exe: &Path,
        read: impl FnOnce(&Path) -> Option<AuthState>,
    ) -> Option<AuthState> {
        let stamp = file_stamp(exe);
        if let Some(c) = self.lock().as_ref()
            && c.path == exe
            && c.stamp == stamp
            && c.age() < c.ttl()
        {
            return c.state;
        }
        let state = read(exe);
        *self.lock() = Some(CachedAuth {
            path: exe.to_path_buf(),
            stamp,
            state,
            at: Instant::now(),
            #[cfg(test)]
            aged: Duration::ZERO,
        });
        state
    }

    /// Oublie l'état (connexion, déconnexion, `notLoggedIn`).
    pub fn forget(&self) {
        *self.lock() = None;
    }
}

// ----------------------------------------------------------------- opérations

/// Opération lancée (dérivée d'une [`AiSetupAction`]).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SetupCommand {
    Install,
    Login { sso: bool },
    Logout,
    Update,
}

impl SetupCommand {
    /// `None` : action sans processus (`openHelp`).
    pub fn from_action(a: AiSetupAction) -> Option<Self> {
        match a {
            AiSetupAction::Install => Some(Self::Install),
            AiSetupAction::Login => Some(Self::Login { sso: false }),
            AiSetupAction::LoginSso => Some(Self::Login { sso: true }),
            AiSetupAction::Logout => Some(Self::Logout),
            AiSetupAction::Update => Some(Self::Update),
            AiSetupAction::OpenHelp => None,
        }
    }

    /// Arguments **constants** de `claude.exe` (`Install` : aucun, c'est
    /// PowerShell qui est lancé).
    pub fn cli_args(self) -> &'static [&'static str] {
        match self {
            Self::Install => &[],
            Self::Login { sso: false } => &["auth", "login", "--claudeai"],
            Self::Login { sso: true } => &["auth", "login", "--sso"],
            Self::Logout => &["auth", "logout"],
            Self::Update => &["update"],
        }
    }

    /// Console visible (tout sauf la déconnexion).
    pub fn console(self) -> bool {
        !matches!(self, Self::Logout)
    }

    /// Attente maximale de la fin du processus.
    pub fn wait_limit(self) -> Duration {
        match self {
            Self::Logout => Duration::from_secs(20),
            _ => Duration::from_secs(15 * 60),
        }
    }
}

/// Processus à lancer.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SetupSpec {
    pub command: SetupCommand,
    pub program: PathBuf,
    pub args: Vec<String>,
    /// Nouvelle console visible (sinon : sans fenêtre).
    pub console: bool,
    /// Environnement **exact** du processus.
    pub env: Vec<(OsString, OsString)>,
    pub cwd: PathBuf,
}

/// `%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe` ;
/// `SystemRoot` absent, relatif ou réseau : `C:\Windows`.
pub fn powershell_path(system_root: Option<OsString>) -> PathBuf {
    let root = system_root
        .map(PathBuf::from)
        .filter(|p| p.is_absolute() && !super::locate::is_unc(p))
        .unwrap_or_else(|| PathBuf::from(r"C:\Windows"));
    root.join("System32")
        .join("WindowsPowerShell")
        .join("v1.0")
        .join("powershell.exe")
}

/// Environnement de la console d'installation : liste blanche de
/// `claude.exe` plus [`INSTALL_ENV_EXTRA`], jamais `ANTHROPIC_*`.
pub fn install_env<I>(parent: I) -> Vec<(OsString, OsString)>
where
    I: IntoIterator<Item = (OsString, OsString)>,
{
    let parent: Vec<(OsString, OsString)> = parent.into_iter().collect();
    let mut env = spawn::child_env(parent.clone(), &[]);
    for (k, v) in parent {
        let name = k.to_string_lossy();
        if INSTALL_ENV_EXTRA
            .iter()
            .any(|a| a.eq_ignore_ascii_case(&name))
            && !env.iter().any(|(o, _)| o.eq_ignore_ascii_case(&k))
        {
            env.push((k, v));
        }
    }
    env
}

/// Processus de l'installation : PowerShell, `-Command` [`INSTALL_SCRIPT`].
pub fn install_spec(
    parent_env: Vec<(OsString, OsString)>,
    system_root: Option<OsString>,
    cwd: PathBuf,
) -> SetupSpec {
    SetupSpec {
        command: SetupCommand::Install,
        program: powershell_path(system_root),
        args: ["-NoLogo", "-NoProfile", "-Command", INSTALL_SCRIPT]
            .iter()
            .map(|s| s.to_string())
            .collect(),
        console: true,
        env: install_env(parent_env),
        cwd,
    }
}

/// Processus d'une commande de `claude.exe` (connexion, déconnexion, mise à
/// jour) : environnement filtré comme pour l'assistant (`extra` : crochets
/// de test seulement).
pub fn cli_spec(
    command: SetupCommand,
    exe: &Path,
    parent_env: Vec<(OsString, OsString)>,
    extra: &[(OsString, OsString)],
    cwd: PathBuf,
) -> SetupSpec {
    SetupSpec {
        command,
        program: exe.to_path_buf(),
        args: command.cli_args().iter().map(|s| s.to_string()).collect(),
        console: command.console(),
        env: spawn::child_env(parent_env, extra),
        cwd,
    }
}

/// Processus lancé.
pub trait SetupProcess: Send {
    /// Attend la fin au plus `timeout` : `Some(code)` (fin), `None` (en cours).
    fn wait(&mut self, timeout: Duration) -> Option<i32>;
    /// Arrête le processus (délai dépassé).
    fn kill(&mut self);
}

/// Lanceur des opérations et ouverture de la page d'aide.
pub trait SetupLauncher: Send + Sync {
    fn launch(&self, spec: &SetupSpec) -> Result<Box<dyn SetupProcess>, String>;
    /// Ouvre une adresse **constante** dans le navigateur.
    fn open_url(&self, url: &'static str) -> Result<(), String>;
}

/// Lanceur du système : console (`CreateProcessW` + `CREATE_NEW_CONSOLE`,
/// sans redirection des entrées / sorties : l'application n'a pas de
/// console) ou processus sans fenêtre dans un Job Object.
#[derive(Debug, Default)]
pub struct SystemSetupLauncher;

impl SetupLauncher for SystemSetupLauncher {
    fn launch(&self, spec: &SetupSpec) -> Result<Box<dyn SetupProcess>, String> {
        if spec.console {
            #[cfg(windows)]
            return win::spawn_console(spec).map(|p| Box::new(p) as Box<dyn SetupProcess>);
            #[cfg(not(windows))]
            return Err("console non prise en charge sur ce système".into());
        }
        hidden(spec)
    }

    fn open_url(&self, url: &'static str) -> Result<(), String> {
        tauri_plugin_opener::open_url(url, None::<&str>).map_err(|e| e.to_string())
    }
}

/// Processus sans fenêtre (Job Object `KILL_ON_JOB_CLOSE`).
pub fn hidden(spec: &SetupSpec) -> Result<Box<dyn SetupProcess>, String> {
    let s = spawn::spawn_in_job(&spec.program, &spec.args, &spec.cwd, &spec.env, false)
        .map_err(|e| e.to_string())?;
    Ok(Box::new(HiddenProcess(s)))
}

struct HiddenProcess(spawn::Spawned);

impl SetupProcess for HiddenProcess {
    fn wait(&mut self, timeout: Duration) -> Option<i32> {
        let until = Instant::now() + timeout;
        loop {
            match self.0.child.try_wait() {
                Ok(Some(st)) => return Some(st.code().unwrap_or(-1)),
                Ok(None) if Instant::now() < until => std::thread::sleep(Duration::from_millis(20)),
                Ok(None) => return None,
                Err(_) => return Some(-1),
            }
        }
    }

    fn kill(&mut self) {
        self.0.job.terminate();
        let _ = self.0.child.kill();
        let _ = self.0.child.wait();
    }
}

#[cfg(windows)]
mod win {
    use std::ffi::OsString;
    use std::os::windows::ffi::OsStrExt as _;
    use std::time::Duration;

    use windows_sys::Win32::Foundation::{CloseHandle, HANDLE, WAIT_OBJECT_0};
    use windows_sys::Win32::System::Threading::{
        CREATE_NEW_CONSOLE, CREATE_UNICODE_ENVIRONMENT, CreateProcessW, GetExitCodeProcess,
        PROCESS_INFORMATION, STARTUPINFOW, TerminateProcess, WaitForSingleObject,
    };

    use super::{SetupProcess, SetupSpec};

    fn wide(s: &std::ffi::OsStr) -> Vec<u16> {
        s.encode_wide().chain(std::iter::once(0)).collect()
    }

    /// Bloc d'environnement Unicode (`NOM=valeur\0…\0\0`), trié sans casse.
    pub(super) fn env_block(env: &[(OsString, OsString)]) -> Vec<u16> {
        let mut vars: Vec<&(OsString, OsString)> = env.iter().collect();
        vars.sort_by_key(|(k, _)| k.to_string_lossy().to_uppercase());
        let mut block = Vec::new();
        for (k, v) in vars {
            block.extend(k.encode_wide());
            block.push('=' as u16);
            block.extend(v.encode_wide());
            block.push(0);
        }
        if block.is_empty() {
            block.push(0);
        }
        block.push(0);
        block
    }

    /// Processus d'une console (poignée gardée pour l'attendre).
    pub(super) struct ConsoleProcess(HANDLE);
    // Une poignée de processus est utilisable depuis n'importe quel fil.
    unsafe impl Send for ConsoleProcess {}

    impl Drop for ConsoleProcess {
        fn drop(&mut self) {
            // SAFETY : poignée renvoyée par CreateProcessW, fermée une fois.
            unsafe { CloseHandle(self.0) };
        }
    }

    impl SetupProcess for ConsoleProcess {
        fn wait(&mut self, timeout: Duration) -> Option<i32> {
            let ms = timeout.as_millis().min(u32::MAX as u128 - 1) as u32;
            // SAFETY : poignée valide tant que `self` vit.
            if unsafe { WaitForSingleObject(self.0, ms) } != WAIT_OBJECT_0 {
                return None;
            }
            let mut code = 0u32;
            // SAFETY : poignée valide, `code` initialisé.
            let ok = unsafe { GetExitCodeProcess(self.0, &mut code) };
            Some(if ok == 0 { -1 } else { code as i32 })
        }

        fn kill(&mut self) {
            // SAFETY : poignée valide ; échec ignoré (déjà fini).
            unsafe { TerminateProcess(self.0, 1) };
        }
    }

    /// `CreateProcessW` dans une nouvelle console, environnement exact.
    pub(super) fn spawn_console(spec: &SetupSpec) -> Result<ConsoleProcess, String> {
        let app = wide(spec.program.as_os_str());
        let mut line: Vec<u16> = crate::run::command_line(&spec.program, &spec.args)
            .encode_utf16()
            .chain(std::iter::once(0))
            .collect();
        let cwd = wide(spec.cwd.as_os_str());
        let env = env_block(&spec.env);
        // SAFETY : structures POD initialisées à zéro ; `cb` renseigné.
        let mut si: STARTUPINFOW = unsafe { std::mem::zeroed() };
        si.cb = std::mem::size_of::<STARTUPINFOW>() as u32;
        let mut pi: PROCESS_INFORMATION = unsafe { std::mem::zeroed() };
        // SAFETY : chaînes et bloc d'environnement terminés par zéro ; `line`
        // modifiable (exigé par CreateProcessW).
        let ok = unsafe {
            CreateProcessW(
                app.as_ptr(),
                line.as_mut_ptr(),
                std::ptr::null(),
                std::ptr::null(),
                0,
                CREATE_NEW_CONSOLE | CREATE_UNICODE_ENVIRONMENT,
                env.as_ptr().cast(),
                cwd.as_ptr(),
                &si,
                &mut pi,
            )
        };
        if ok == 0 {
            return Err(std::io::Error::last_os_error().to_string());
        }
        // SAFETY : poignée de fil valide, fermée une fois ; celle du processus
        // est gardée (fermée au drop).
        unsafe { CloseHandle(pi.hThread) };
        Ok(ConsoleProcess(pi.hProcess))
    }

    #[cfg(test)]
    mod tests {
        #[test]
        fn env_block_is_sorted_and_double_nul_terminated() {
            let b = super::env_block(&[("b".into(), "2".into()), ("A".into(), "1".into())]);
            let s = String::from_utf16(&b).unwrap();
            assert_eq!(s, "A=1\0b=2\0\0");
            assert_eq!(super::env_block(&[]), vec![0, 0]);
        }
    }
}

/// Doublures des tests : lanceur qui enregistre les processus demandés et
/// joue un scénario au lieu de lancer quoi que ce soit (sauf
/// [`ScriptedStep::Hidden`] : faux CLI lancé sans fenêtre).
#[cfg(any(test, feature = "test-hooks"))]
pub mod testing {
    use std::sync::{Arc, Mutex};
    use std::time::Duration;

    use super::{SetupLauncher, SetupProcess, SetupSpec};

    /// Effet d'un lancement simulé.
    #[derive(Clone)]
    pub enum ScriptedStep {
        /// Fin immédiate avec ce code, après `effect`.
        Exit(i32),
        /// Ne finit jamais (délai dépassé).
        Hang,
        /// Finit quand le test y range un code (console fermée plus tard).
        Wait(Arc<Mutex<Option<i32>>>),
        /// Lancement refusé (stratégie de groupe, fichier bloqué…).
        Refuse(String),
        /// Lance réellement `spec` sans fenêtre (faux CLI des tests).
        Hidden,
    }

    type Effect = Arc<dyn Fn(&SetupSpec) + Send + Sync>;

    /// Lanceur enregistreur.
    #[derive(Clone)]
    pub struct RecordingLauncher {
        pub specs: Arc<Mutex<Vec<SetupSpec>>>,
        pub urls: Arc<Mutex<Vec<&'static str>>>,
        pub killed: Arc<Mutex<usize>>,
        step: ScriptedStep,
        effect: Option<Effect>,
    }

    impl RecordingLauncher {
        pub fn new(step: ScriptedStep) -> Self {
            Self {
                specs: Arc::default(),
                urls: Arc::default(),
                killed: Arc::default(),
                step,
                effect: None,
            }
        }

        /// Effet joué au lancement (ex. : « installer » le faux CLI).
        pub fn with_effect(mut self, f: impl Fn(&SetupSpec) + Send + Sync + 'static) -> Self {
            self.effect = Some(Arc::new(f));
            self
        }

        pub fn specs(&self) -> Vec<SetupSpec> {
            self.specs.lock().unwrap().clone()
        }
    }

    struct Scripted {
        code: Option<i32>,
        killed: Arc<Mutex<usize>>,
        gate: Option<Arc<Mutex<Option<i32>>>>,
    }

    impl SetupProcess for Scripted {
        fn wait(&mut self, timeout: Duration) -> Option<i32> {
            if self.code.is_none()
                && let Some(g) = &self.gate
            {
                self.code = *g.lock().unwrap();
            }
            if self.code.is_none() {
                std::thread::sleep(timeout.min(Duration::from_millis(20)));
            }
            self.code
        }
        fn kill(&mut self) {
            *self.killed.lock().unwrap() += 1;
            self.code = Some(1);
        }
    }

    impl SetupLauncher for RecordingLauncher {
        fn launch(&self, spec: &SetupSpec) -> Result<Box<dyn SetupProcess>, String> {
            self.specs.lock().unwrap().push(spec.clone());
            if let ScriptedStep::Refuse(m) = &self.step {
                return Err(m.clone());
            }
            if let Some(f) = &self.effect {
                f(spec);
            }
            let killed = self.killed.clone();
            match &self.step {
                ScriptedStep::Exit(c) => Ok(Box::new(Scripted {
                    code: Some(*c),
                    killed,
                    gate: None,
                })),
                ScriptedStep::Hang => Ok(Box::new(Scripted {
                    code: None,
                    killed,
                    gate: None,
                })),
                ScriptedStep::Wait(g) => Ok(Box::new(Scripted {
                    code: None,
                    killed,
                    gate: Some(g.clone()),
                })),
                ScriptedStep::Hidden => super::hidden(spec),
                ScriptedStep::Refuse(_) => unreachable!(),
            }
        }

        fn open_url(&self, url: &'static str) -> Result<(), String> {
            self.urls.lock().unwrap().push(url);
            Ok(())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_real_auth_status_shapes() {
        // Forme de `claude auth status --json` (CLI 2.1.345), valeurs masquées.
        let sub = r#"{"loggedIn":true,"authMethod":"claude.ai","apiProvider":"firstParty","email":"x","orgName":"y","subscriptionType":"team"}"#;
        assert_eq!(parse_auth_status(sub), Some(AuthState::SUBSCRIPTION));
        assert_eq!(
            parse_auth_status(r#"{"loggedIn":false}"#),
            Some(AuthState::LOGGED_OUT)
        );
        let console = r#"{"loggedIn":true,"authMethod":"console","apiProvider":"firstParty"}"#;
        assert_eq!(parse_auth_status(console), Some(AuthState::CONSOLE));
        let key =
            r#"{"loggedIn":true,"authMethod":"claude.ai","apiKeySource":"ANTHROPIC_API_KEY"}"#;
        assert_eq!(parse_auth_status(key), Some(AuthState::CONSOLE));
        let bedrock = r#"{"loggedIn":true,"authMethod":"x","apiProvider":"bedrock"}"#;
        assert_eq!(
            parse_auth_status(bedrock).unwrap().mode,
            Some(AiAuthMode::Other)
        );
        // Bruit autour du JSON toléré ; sortie illisible : None.
        assert_eq!(
            parse_auth_status(&format!("avertissement\n{sub}\n")),
            Some(AuthState::SUBSCRIPTION)
        );
        assert_eq!(parse_auth_status("Not logged in"), None);
        assert_eq!(parse_auth_status(r#"{"authMethod":"claude.ai"}"#), None);
        assert!(!AuthState::CONSOLE.usable());
        assert!(AuthState::SUBSCRIPTION.usable());
        assert!(!AuthState::LOGGED_OUT.usable());
    }

    #[test]
    fn auth_method_values_are_matched_exactly() {
        assert_eq!(auth_mode("claude.ai"), AiAuthMode::Subscription);
        assert_eq!(auth_mode("console"), AiAuthMode::Console);
        // Valeurs voisines ou inconnues : « autre », jamais un abonnement.
        for m in [
            "Claude.ai",
            "claude.ai.evil",
            "oauth",
            "sso",
            "apiKey",
            "",
            "none",
        ] {
            assert_eq!(auth_mode(m), AiAuthMode::Other, "{m}");
        }
        // Garde-fou principal : clé API ou fournisseur tiers, quel que soit authMethod.
        let key =
            r#"{"loggedIn":true,"authMethod":"claude.ai","apiKeySource":"/login managed key"}"#;
        assert_eq!(parse_auth_status(key), Some(AuthState::CONSOLE));
        let none_key = r#"{"loggedIn":true,"authMethod":"claude.ai","apiKeySource":"none"}"#;
        assert_eq!(parse_auth_status(none_key), Some(AuthState::SUBSCRIPTION));
        let vertex = r#"{"loggedIn":true,"authMethod":"claude.ai","apiProvider":"vertex"}"#;
        assert_eq!(
            parse_auth_status(vertex).unwrap().mode,
            Some(AiAuthMode::Other)
        );
        // Mode inconnu : utilisable (non bloquant), mais pas « abonnement ».
        let other = parse_auth_status(r#"{"loggedIn":true,"authMethod":"oauth_token"}"#).unwrap();
        assert!(other.usable() && !other.subscription());
        assert!(AuthState::SUBSCRIPTION.subscription());
    }

    #[test]
    fn expired_login_counts_as_logged_out() {
        use chrono::TimeZone as _;
        let now = chrono::Utc
            .with_ymd_and_hms(2026, 12, 15, 12, 0, 0)
            .unwrap();
        let at = |exp: &str| {
            parse_auth_status_at(
                &format!(r#"{{"loggedIn":true,"authMethod":"claude.ai","loginExpiresAt":{exp}}}"#),
                now,
            )
        };
        let past_ms = (now.timestamp_millis() - 1000).to_string();
        let future_ms = (now.timestamp_millis() + 60_000).to_string();
        assert_eq!(at(&past_ms), Some(AuthState::LOGGED_OUT));
        assert_eq!(at(&future_ms), Some(AuthState::SUBSCRIPTION));
        assert_eq!(
            at(&(now.timestamp() - 1).to_string()),
            Some(AuthState::LOGGED_OUT)
        );
        assert_eq!(at(r#""2026-12-15T11:00:00Z""#), Some(AuthState::LOGGED_OUT));
        assert_eq!(
            at(r#""2026-12-15T13:00:00+00:00""#),
            Some(AuthState::SUBSCRIPTION)
        );
        assert_eq!(at(&format!(r#""{past_ms}""#)), Some(AuthState::LOGGED_OUT));
        // Illisible ou nul : ignoré.
        assert_eq!(at(r#""bientôt""#), Some(AuthState::SUBSCRIPTION));
        assert_eq!(at("null"), Some(AuthState::SUBSCRIPTION));
    }

    /// Vieillit l'entrée du cache de `by` (au lieu d'attendre).
    fn age(c: &AuthCache, by: Duration) {
        if let Some(e) = c.lock().as_mut() {
            e.aged += by;
        }
    }

    #[test]
    fn auth_cache_lifetimes() {
        let d = tempfile::tempdir().unwrap();
        let exe = d.path().join("claude.exe");
        std::fs::write(&exe, "v1").unwrap();
        let c = AuthCache::default();
        // Connecté : gardé jusqu'à LOGGED_IN_TTL, relu après.
        assert_eq!(
            c.get_with(&exe, |_| Some(AuthState::SUBSCRIPTION)),
            Some(AuthState::SUBSCRIPTION)
        );
        age(&c, LOGGED_IN_TTL - Duration::from_secs(5));
        assert_eq!(
            c.get_with(&exe, |_| panic!("en cache")),
            Some(AuthState::SUBSCRIPTION)
        );
        age(&c, Duration::from_secs(6));
        assert_eq!(
            c.get_with(&exe, |_| Some(AuthState::LOGGED_OUT)),
            Some(AuthState::LOGGED_OUT)
        );
        // Non connecté : LOGGED_OUT_TTL.
        assert_eq!(
            c.get_with(&exe, |_| panic!("en cache")),
            Some(AuthState::LOGGED_OUT)
        );
        age(&c, LOGGED_OUT_TTL);
        // Lecture en échec : mise en cache READ_FAILURE_TTL (pas de processus
        // de 8 s à chaque `ai_status`), relue ensuite.
        let mut reads = 0;
        assert_eq!(
            c.get_with(&exe, |_| {
                reads += 1;
                None
            }),
            None
        );
        assert_eq!(
            c.get_with(&exe, |_| {
                reads += 1;
                None
            }),
            None
        );
        assert_eq!(reads, 1);
        age(&c, READ_FAILURE_TTL);
        assert_eq!(
            c.get_with(&exe, |_| Some(AuthState::SUBSCRIPTION)),
            Some(AuthState::SUBSCRIPTION)
        );
        // « Vérifier » (forget) : relu tout de suite, échec compris.
        c.forget();
        assert_eq!(c.get_with(&exe, |_| None), None);
        c.forget();
        assert_eq!(
            c.get_with(&exe, |_| Some(AuthState::SUBSCRIPTION)),
            Some(AuthState::SUBSCRIPTION)
        );
        assert_eq!(
            c.get_with(&exe, |_| panic!("en cache")),
            Some(AuthState::SUBSCRIPTION)
        );
        c.forget();
        assert_eq!(
            c.get_with(&exe, |_| Some(AuthState::LOGGED_OUT)),
            Some(AuthState::LOGGED_OUT)
        );
        // Fichier changé (mise à jour) : relu.
        std::fs::write(&exe, "version 2").unwrap();
        assert_eq!(
            c.get_with(&exe, |_| Some(AuthState::CONSOLE)),
            Some(AuthState::CONSOLE)
        );
    }

    #[test]
    fn commands_are_constants_without_user_data() {
        assert_eq!(
            SetupCommand::from_action(AiSetupAction::Login)
                .unwrap()
                .cli_args(),
            ["auth", "login", "--claudeai"]
        );
        assert_eq!(
            SetupCommand::from_action(AiSetupAction::LoginSso)
                .unwrap()
                .cli_args(),
            ["auth", "login", "--sso"]
        );
        assert_eq!(SetupCommand::Logout.cli_args(), ["auth", "logout"]);
        assert!(!SetupCommand::Logout.console());
        assert_eq!(SetupCommand::Update.cli_args(), ["update"]);
        assert!(SetupCommand::Update.console() && SetupCommand::Install.console());
        assert_eq!(SetupCommand::from_action(AiSetupAction::OpenHelp), None);
        for c in [
            SetupCommand::Login { sso: false },
            SetupCommand::Login { sso: true },
            SetupCommand::Logout,
            SetupCommand::Update,
        ] {
            assert!(!c.cli_args().iter().any(|a| a.contains("email")));
        }
    }

    #[test]
    fn install_script_is_official_https_and_safely_quotable() {
        assert!(INSTALL_SCRIPT.contains("irm https://claude.ai/install.ps1 | iex"));
        assert!(INSTALL_SCRIPT_URL.starts_with("https://"));
        assert!(INSTALL_HELP_URL.starts_with("https://"));
        // Aucune adresse autre que celles d'Anthropic, aucun guillemet double.
        assert!(!INSTALL_SCRIPT.contains('"'));
        assert!(!INSTALL_SCRIPT.contains("http://"));
        for url in INSTALL_SCRIPT
            .split_whitespace()
            .filter(|w| w.contains("://"))
        {
            let url = url.trim_matches(|c: char| !(c.is_ascii_alphanumeric() || c == '/'));
            assert!(
                url == INSTALL_SCRIPT_URL || url == INSTALL_HELP_URL,
                "adresse inattendue : {url}"
            );
        }
        let spec = install_spec(
            vec![
                ("PATH".into(), r"C:\Windows".into()),
                ("PSModulePath".into(), r"C:\m".into()),
                ("ANTHROPIC_API_KEY".into(), "sk".into()),
                ("GH_TOKEN".into(), "t".into()),
            ],
            Some(r"D:\Win".into()),
            PathBuf::from(r"C:\tmp"),
        );
        assert_eq!(
            spec.program,
            PathBuf::from(r"D:\Win\System32\WindowsPowerShell\v1.0\powershell.exe")
        );
        assert!(spec.console);
        assert_eq!(spec.args.last().unwrap(), INSTALL_SCRIPT);
        let names: Vec<String> = spec
            .env
            .iter()
            .map(|(k, _)| k.to_string_lossy().into_owned())
            .collect();
        assert!(names.contains(&"PATH".into()));
        // PSModulePath (celui de PowerShell 7) jamais transmis à PowerShell 5.1.
        assert!(!names.iter().any(|n| n.eq_ignore_ascii_case("PSModulePath")));
        assert!(
            !names
                .iter()
                .any(|n| n.starts_with("ANTHROPIC") || n == "GH_TOKEN")
        );
        // SystemRoot réseau ou absent : dossier Windows par défaut.
        assert_eq!(
            powershell_path(Some(r"\\srv\win".into())),
            PathBuf::from(r"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe")
        );
        // La ligne de commande garde le script en un seul argument.
        let line = crate::run::command_line(&spec.program, &spec.args);
        assert!(line.ends_with(&format!("\"{INSTALL_SCRIPT}\"")), "{line}");
    }
}
