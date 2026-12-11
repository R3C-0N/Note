//! Lancement de `claude.exe` pour l'assistant : arguments **constants**
//! (ligne validée au lot 0, plan §8), modèle pris dans une liste fermée
//! d'alias, environnement en **liste blanche** (sans `ANTHROPIC_*`), dossier
//! courant = dossier temporaire vide, aucune fenêtre (`CREATE_NO_WINDOW`) et
//! rattachement à un **Job Object `KILL_ON_JOB_CLOSE`** : tuer le Job (ou le
//! fermer, y compris quand l'application meurt) tue tout l'arbre.
//!
//! Le processus est créé suspendu (`CREATE_SUSPENDED`), rattaché au Job, puis
//! relancé : aucun processus enfant ne peut naître hors du Job (modèle :
//! `orchestrator/src-tauri/src/process/spawn.rs`, **sans** `bypassPermissions`).
//!
//! Aucune donnée de l'utilisateur n'est jamais placée sur la ligne de
//! commande : le message (notes, question, sélection, pièces jointes) passe
//! par l'entrée standard (`--input-format stream-json` : une ligne `user`,
//! `ai/attach.rs`), que l'appelant écrit puis ferme.

// Les crochets de test (surcharge du chemin du CLI, environnement injecté,
// faux CLI) ne doivent jamais entrer dans un binaire optimisé : l'E2E les
// compile en debug (`e2e/lib.mjs` : `cargo build` sans `--release`) et
// l'installeur ne les active pas.
#[cfg(all(feature = "test-hooks", not(debug_assertions)))]
compile_error!(
    "la feature `test-hooks` est réservée aux builds de test (debug) : jamais en release"
);

use std::ffi::{OsStr, OsString};
use std::path::Path;
use std::process::{Child, Command, Stdio};

/// Alias de modèle acceptés (`--model`) : liste fermée. Le front ne peut pas
/// passer autre chose (ni option, ni nom complet, ni chemin).
pub const MODEL_ALIASES: &[&str] = &["haiku", "sonnet", "opus"];

/// Taille maximale du prompt système (octets UTF-8) : il passe sur la ligne de
/// commande, limitée à 32 767 caractères sous Windows.
pub const MAX_SYSTEM_PROMPT_BYTES: usize = 16 * 1024;

/// Environnement hérité par `claude.exe` (noms comparés sans casse, égalité
/// exacte, pas de préfixe) : le système, les dossiers de l'utilisateur (le CLI
/// lit sa connexion dans `%USERPROFILE%\.claude`), `CLAUDE_CONFIG_DIR` s'il est
/// réglé, mandataire et autorités de certification des réseaux d'entreprise.
/// Rien d'autre : ni clé `ANTHROPIC_*` (décision Q1 : abonnement seulement,
/// jamais de facturation à l'usage à l'insu de l'utilisateur), ni jeton, ni
/// variable de l'utilisateur.
pub const ENV_ALLOW: &[&str] = &[
    "PATH",
    "PATHEXT",
    "SystemRoot",
    "SystemDrive",
    "windir",
    "ComSpec",
    "TEMP",
    "TMP",
    "USERPROFILE",
    "HOMEDRIVE",
    "HOMEPATH",
    "APPDATA",
    "LOCALAPPDATA",
    "ProgramData",
    "ProgramFiles",
    "ProgramFiles(x86)",
    "ProgramW6432",
    "CommonProgramFiles",
    "CommonProgramFiles(x86)",
    "CommonProgramW6432",
    "NUMBER_OF_PROCESSORS",
    "PROCESSOR_ARCHITECTURE",
    "OS",
    "CLAUDE_CONFIG_DIR",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "NO_PROXY",
    "NODE_EXTRA_CA_CERTS",
];

/// Variables fixées pour `claude.exe` (après le filtrage) : ni mise à jour
/// automatique lancée par l'application, ni télémétrie, ni rapport d'erreur.
/// Noms présents dans `claude.exe` 2.1.339 (recherche des chaînes du binaire,
/// sans l'exécuter) ; une version qui les ignorerait n'en souffre pas.
pub const FIXED_ENV: &[(&str, &str)] = &[
    ("DISABLE_AUTOUPDATER", "1"),
    ("DISABLE_TELEMETRY", "1"),
    ("DISABLE_ERROR_REPORTING", "1"),
];

/// Préfixes jamais transmis, même si la liste blanche changeait (ceinture et
/// bretelles pour `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`…).
pub const ENV_DENY_PREFIXES: &[&str] = &["ANTHROPIC_"];

/// Erreur de préparation du lancement (valeur refusée, jamais lancée).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LaunchError {
    /// Modèle hors de [`MODEL_ALIASES`].
    Model(String),
    /// Prompt système vide, trop long, commençant par `-` ou contenant un NUL.
    SystemPrompt(&'static str),
}

impl std::fmt::Display for LaunchError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            LaunchError::Model(m) => write!(f, "modèle refusé : {m:?}"),
            LaunchError::SystemPrompt(why) => write!(f, "prompt système refusé : {why}"),
        }
    }
}

impl std::error::Error for LaunchError {}

/// Alias de modèle validé : l'alias renvoyé est la constante de
/// [`MODEL_ALIASES`] (jamais la chaîne reçue).
pub fn validate_model(model: &str) -> Result<&'static str, LaunchError> {
    MODEL_ALIASES
        .iter()
        .copied()
        .find(|a| *a == model)
        .ok_or_else(|| LaunchError::Model(model.chars().take(40).collect()))
}

/// Contrôle du prompt système (constante du code, cf. `ai/prompt.rs`).
pub fn validate_system_prompt(prompt: &str) -> Result<(), LaunchError> {
    if prompt.trim().is_empty() {
        return Err(LaunchError::SystemPrompt("vide"));
    }
    if prompt.len() > MAX_SYSTEM_PROMPT_BYTES {
        return Err(LaunchError::SystemPrompt("trop long"));
    }
    if prompt.starts_with('-') {
        return Err(LaunchError::SystemPrompt("commence par « - »"));
    }
    if prompt.contains('\0') {
        return Err(LaunchError::SystemPrompt("caractère NUL"));
    }
    Ok(())
}

/// Arguments de `claude.exe` : ligne validée au lot 0 (plan §8), plus
/// `--input-format stream-json` (1.5.0 : une ligne JSON `user` sur l'entrée
/// standard, texte + images / documents joints ; format vérifié avec le CLI
/// 2.1.339, `attach::user_message_line`). Seules valeurs variables : l'alias de
/// modèle (constante de [`MODEL_ALIASES`]) et le prompt système (constante du
/// code). Jamais `--bare` (exige une clé API), `bypassPermissions`,
/// `--dangerously-skip-permissions` ni `--permission-prompt-tool`.
pub fn build_args(model: &'static str, system_prompt: &str) -> Result<Vec<String>, LaunchError> {
    validate_model(model)?;
    validate_system_prompt(system_prompt)?;
    Ok([
        "-p",
        "--output-format",
        "stream-json",
        "--verbose",
        "--include-partial-messages",
        "--input-format",
        "stream-json",
        "--model",
        model,
        "--system-prompt",
        system_prompt,
        "--tools",
        "",
        "--setting-sources",
        "",
        "--strict-mcp-config",
        "--no-session-persistence",
        "--disable-slash-commands",
        "--safe-mode",
        "--permission-mode",
        "dontAsk",
    ]
    .iter()
    .map(|s| s.to_string())
    .collect())
}

/// Le nom de variable passe la liste blanche (sans casse) et aucun préfixe
/// interdit.
pub fn env_allowed(name: &str) -> bool {
    let up = name.to_ascii_uppercase();
    if ENV_DENY_PREFIXES.iter().any(|p| up.starts_with(p)) {
        return false;
    }
    ENV_ALLOW.iter().any(|a| a.eq_ignore_ascii_case(name))
}

/// Environnement du processus : variables de `parent` qui passent
/// [`env_allowed`], puis [`FIXED_ENV`], puis `extra` (crochets de test
/// seulement ; vide en production). Une variable `extra` interdite est
/// écartée elle aussi ; `extra` ne remplace jamais une variable fixe.
pub fn child_env<I>(parent: I, extra: &[(OsString, OsString)]) -> Vec<(OsString, OsString)>
where
    I: IntoIterator<Item = (OsString, OsString)>,
{
    let mut out: Vec<(OsString, OsString)> = parent
        .into_iter()
        .filter(|(k, _)| k.to_str().is_some_and(env_allowed))
        .collect();
    for (k, v) in FIXED_ENV {
        out.retain(|(o, _)| !o.eq_ignore_ascii_case(k));
        out.push((OsString::from(k), OsString::from(v)));
    }
    for (k, v) in extra {
        let name = k.to_string_lossy();
        if ENV_DENY_PREFIXES
            .iter()
            .any(|p| name.to_ascii_uppercase().starts_with(p))
            || FIXED_ENV.iter().any(|(f, _)| f.eq_ignore_ascii_case(&name))
        {
            continue;
        }
        out.retain(|(o, _)| !o.eq_ignore_ascii_case(k));
        out.push((k.clone(), v.clone()));
    }
    out
}

/// Processus lancé et son Job Object. Tuer ou fermer le Job tue tout l'arbre.
pub struct Spawned {
    pub child: Child,
    pub job: Job,
    pub pid: u32,
}

/// Lance `exe args` dans `cwd` avec **exactement** `env` (l'environnement de
/// l'application n'est pas hérité), sans fenêtre, dans un Job Object.
/// `piped_stdin` : entrée standard en tube (sinon fermée).
pub fn spawn_in_job(
    exe: &Path,
    args: &[String],
    cwd: &Path,
    env: &[(OsString, OsString)],
    piped_stdin: bool,
) -> std::io::Result<Spawned> {
    let job = Job::new()?;
    let mut cmd = Command::new(exe);
    cmd.env_clear()
        .envs(env.iter().map(|(k, v)| (k.as_os_str(), v.as_os_str())))
        .args(args.iter().map(OsStr::new))
        .current_dir(cwd)
        .stdin(if piped_stdin {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt as _;
        const CREATE_SUSPENDED: u32 = 0x0000_0004;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW | CREATE_SUSPENDED);
    }
    let mut child = cmd.spawn()?;
    let pid = child.id();

    #[cfg(windows)]
    {
        use std::os::windows::io::AsRawHandle as _;
        let attach = job
            .assign(child.as_raw_handle())
            .and_then(|()| win::resume_process_threads(pid));
        if let Err(e) = attach {
            // Ne pas laisser un processus suspendu orphelin.
            job.terminate();
            let _ = child.kill();
            let _ = child.wait();
            return Err(e);
        }
    }

    Ok(Spawned { child, job, pid })
}

/// Job Object Windows `KILL_ON_JOB_CLOSE`. Ailleurs : coquille vide (le
/// processus seul est tué par l'appelant).
pub struct Job {
    #[cfg(windows)]
    handle: win::Handle,
}

impl Job {
    #[cfg(windows)]
    pub fn new() -> std::io::Result<Self> {
        Ok(Job {
            handle: win::create_kill_on_close_job()?,
        })
    }

    #[cfg(not(windows))]
    pub fn new() -> std::io::Result<Self> {
        Ok(Job {})
    }

    #[cfg(windows)]
    fn assign(&self, process: std::os::windows::io::RawHandle) -> std::io::Result<()> {
        win::assign(&self.handle, process)
    }

    /// Tue immédiatement tous les processus du Job (l'arbre entier).
    pub fn terminate(&self) {
        #[cfg(windows)]
        win::terminate(&self.handle);
    }
}

#[cfg(windows)]
mod win {
    use std::ffi::c_void;
    use std::mem::{size_of, zeroed};
    use std::ptr::null;

    use windows_sys::Win32::Foundation::{CloseHandle, HANDLE, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, TH32CS_SNAPTHREAD, THREADENTRY32, Thread32First, Thread32Next,
    };
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JobObjectExtendedLimitInformation,
        SetInformationJobObject, TerminateJobObject,
    };
    use windows_sys::Win32::System::Threading::{OpenThread, ResumeThread, THREAD_SUSPEND_RESUME};

    /// Handle possédé, fermé au drop (fermer le dernier handle d'un Job
    /// `KILL_ON_JOB_CLOSE` tue ses processus).
    pub struct Handle(HANDLE);
    // Un HANDLE noyau est utilisable depuis n'importe quel fil.
    unsafe impl Send for Handle {}
    unsafe impl Sync for Handle {}

    impl Drop for Handle {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe { CloseHandle(self.0) };
            }
        }
    }

    pub fn create_kill_on_close_job() -> std::io::Result<Handle> {
        // SAFETY : appels Win32 documentés ; `info` est une structure C
        // initialisée à zéro dont seule la limite est renseignée. Le handle
        // n'est pas héritable (attributs de sécurité nuls).
        unsafe {
            let h = CreateJobObjectW(null(), null());
            if h.is_null() {
                return Err(std::io::Error::last_os_error());
            }
            let handle = Handle(h);
            let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = zeroed();
            info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            let ok = SetInformationJobObject(
                handle.0,
                JobObjectExtendedLimitInformation,
                &info as *const _ as *const c_void,
                size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            );
            if ok == 0 {
                return Err(std::io::Error::last_os_error());
            }
            Ok(handle)
        }
    }

    pub fn assign(job: &Handle, process: std::os::windows::io::RawHandle) -> std::io::Result<()> {
        // SAFETY : `process` est le handle vivant du `Child` de l'appelant.
        let ok = unsafe { AssignProcessToJobObject(job.0, process as HANDLE) };
        if ok == 0 {
            return Err(std::io::Error::last_os_error());
        }
        Ok(())
    }

    pub fn terminate(job: &Handle) {
        // SAFETY : handle de Job possédé.
        unsafe { TerminateJobObject(job.0, 1) };
    }

    /// Relance les fils d'un processus créé avec `CREATE_SUSPENDED` (`std` ne
    /// rend pas le handle du fil principal).
    pub fn resume_process_threads(pid: u32) -> std::io::Result<()> {
        // SAFETY : instantané ToolHelp et handles de fil possédés (`Handle`),
        // `entry` initialisée avec sa taille comme l'exige l'API.
        unsafe {
            let snap = CreateToolhelp32Snapshot(TH32CS_SNAPTHREAD, 0);
            if snap == INVALID_HANDLE_VALUE {
                return Err(std::io::Error::last_os_error());
            }
            let snap = Handle(snap);
            let mut entry: THREADENTRY32 = zeroed();
            entry.dwSize = size_of::<THREADENTRY32>() as u32;
            let mut resumed = 0;
            let mut more = Thread32First(snap.0, &mut entry) != 0;
            while more {
                if entry.th32OwnerProcessID == pid {
                    let th = OpenThread(THREAD_SUSPEND_RESUME, 0, entry.th32ThreadID);
                    if !th.is_null() {
                        let th = Handle(th);
                        if ResumeThread(th.0) != u32::MAX {
                            resumed += 1;
                        }
                    }
                }
                more = Thread32Next(snap.0, &mut entry) != 0;
            }
            if resumed == 0 {
                return Err(std::io::Error::other(format!(
                    "aucun fil relancé pour le pid {pid}"
                )));
            }
            Ok(())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn args_are_the_lot0_line_with_stdin_input() {
        let a = build_args("haiku", "Tu es un assistant.").unwrap();
        assert_eq!(
            a,
            [
                "-p",
                "--output-format",
                "stream-json",
                "--verbose",
                "--include-partial-messages",
                "--input-format",
                "stream-json",
                "--model",
                "haiku",
                "--system-prompt",
                "Tu es un assistant.",
                "--tools",
                "",
                "--setting-sources",
                "",
                "--strict-mcp-config",
                "--no-session-persistence",
                "--disable-slash-commands",
                "--safe-mode",
                "--permission-mode",
                "dontAsk",
            ]
        );
        let joined = a.join(" ");
        for banned in [
            "bypassPermissions",
            "--dangerously-skip-permissions",
            "--bare",
            "--permission-prompt-tool",
            "--resume",
            "--mcp-config",
        ] {
            assert!(!joined.contains(banned), "{banned}");
        }
    }

    #[test]
    fn model_is_a_closed_list() {
        for ok in MODEL_ALIASES {
            assert_eq!(validate_model(ok).unwrap(), *ok);
        }
        for bad in [
            "",
            "Haiku",
            "-p",
            "--model",
            "haiku --bare",
            "haiku\n",
            "claude-haiku-5-5",
            "opus[1m]",
            "C:\\x.exe",
        ] {
            assert!(validate_model(bad).is_err(), "{bad:?}");
        }
    }

    #[test]
    fn system_prompt_is_checked() {
        assert!(validate_system_prompt("Réécris.").is_ok());
        assert!(validate_system_prompt("  ").is_err());
        assert!(validate_system_prompt("--tools default").is_err());
        assert!(validate_system_prompt("a\0b").is_err());
        assert!(validate_system_prompt(&"x".repeat(MAX_SYSTEM_PROMPT_BYTES + 1)).is_err());
        assert!(build_args("haiku", "").is_err());
    }

    fn os(k: &str, v: &str) -> (OsString, OsString) {
        (k.into(), v.into())
    }

    #[test]
    fn env_is_whitelisted_without_anthropic_keys() {
        let parent = vec![
            os("Path", r"C:\Windows"),
            os("SYSTEMROOT", r"C:\Windows"),
            os("USERPROFILE", r"C:\Users\x"),
            os("ANTHROPIC_API_KEY", "sk-secret"),
            os("anthropic_auth_token", "t"),
            os("GH_TOKEN", "ghp"),
            os("NOTEAPP_CLAUDE_PATH", "x"),
            os("SSH_AUTH_SOCK", "s"),
            os("https_proxy", "http://proxy:8080"),
            os("DISABLE_TELEMETRY", "0"),
        ];
        let env = child_env(
            parent,
            &[
                os("FAKE_CLAUDE_SCENARIO", "s.txt"),
                os("ANTHROPIC_API_KEY", "k"),
                os("disable_autoupdater", "0"),
            ],
        );
        let names: Vec<String> = env
            .iter()
            .map(|(k, _)| k.to_string_lossy().into_owned())
            .collect();
        assert_eq!(
            names,
            [
                "Path",
                "SYSTEMROOT",
                "USERPROFILE",
                "https_proxy",
                "DISABLE_AUTOUPDATER",
                "DISABLE_TELEMETRY",
                "DISABLE_ERROR_REPORTING",
                "FAKE_CLAUDE_SCENARIO"
            ]
        );
        assert!(
            FIXED_ENV
                .iter()
                .all(|(k, v)| env.iter().any(|(ek, ev)| ek == k && ev == v))
        );
        assert!(!env_allowed("ANTHROPIC_BASE_URL"));
        assert!(env_allowed("localappdata"));
    }
}
