//! Exécution d'un bloc de code dans un terminal externe (décisions du
//! 27/11/2026, section 10, `docs/decisions-2026-11-27.md`).
//!
//! Plan d'exécution **pur** (testé sans rien lancer) : tout appel système
//! passe par deux traits injectés, [`Toolchain`] (détection des
//! interpréteurs) et [`Launcher`] (lancement du terminal).
//!
//! Règles :
//! - liste fermée de langages ([`RunLanguage`]) ; interpréteurs, options et
//!   terminal fixés ici, jamais par la page ;
//! - code refusé s'il dépasse [`MAX_CODE_BYTES`], contient `\0` ou un
//!   caractère invisible ([`contains_refused_invisible`] : contrôles et
//!   marques de direction, espace sans largeur…) ;
//! - le code doit figurer dans un bloc de ce langage de la note **enregistrée**
//!   ([`code_in_note`], vérifié par `AppCore::run_code_block`) ;
//! - **aucune donnée de l'utilisateur sur une ligne de commande** : le code
//!   est écrit dans `snippet.<ext>`, le dossier de la note, l'interpréteur et
//!   ses arguments dans `job.json`, tous deux dans un dossier temporaire
//!   unique (`%TEMP%\NoteApp-run\<uuid>`) ; le terminal lance un gabarit
//!   constant ([`RUN_PS1`]) qui les lit ;
//! - terminal : nouvel onglet de la dernière fenêtre Windows Terminal
//!   (`wt.exe -w 0 new-tab`), sinon une nouvelle console ; hôte toujours
//!   Windows PowerShell 5.1 lancé `-NoProfile` ;
//! - dossiers temporaires de plus de 24 h purgés à chaque exécution et au
//!   démarrage ([`purge_old`]) ;
//! - journal local `run-log.jsonl` ([`append_log`]) : une ligne par tentative,
//!   refus compris ([`Runner::log_refusal`]), taille et empreinte du code,
//!   **jamais le code** ; 1 Mio au plus (puis `run-log.1.jsonl`), écritures
//!   sérialisées par un verrou.
//!
//! Limite connue : le dossier de travail est le dossier de la note (décision
//! de l'utilisateur) ; un `global.json` qui s'y trouve (ou au-dessus) peut
//! choisir le SDK de `dotnet run` (`sdk.paths` compris).

use std::collections::BTreeMap;
use std::fs;
use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime};

use serde::{Deserialize, Serialize};
use specta::Type;
use uuid::Uuid;

use crate::error::{AppError, AppResult, ErrorKind};

/// Taille maximale du code exécuté (octets UTF-8).
pub const MAX_CODE_BYTES: usize = 1024 * 1024;

/// Taille maximale du journal avant rotation.
pub const MAX_LOG_BYTES: u64 = 1024 * 1024;

/// Âge au-delà duquel un dossier temporaire d'exécution est supprimé.
pub const PURGE_AFTER: Duration = Duration::from_secs(24 * 60 * 60);

/// Nom du dossier des exécutions sous le dossier temporaire du système.
pub const TEMP_DIR_NAME: &str = "NoteApp-run";

/// Nom du journal (dans le dossier de données local de l'application).
pub const LOG_FILE: &str = "run-log.jsonl";

/// Nom du journal précédent (rotation).
pub const LOG_FILE_OLD: &str = "run-log.1.jsonl";

/// Gabarit constant lancé par le terminal (ASCII, aucune donnée de
/// l'utilisateur) : lit `job.json` à côté de lui.
pub const RUN_PS1: &str = include_str!("run/run.ps1");

/// Langage exécutable.
#[derive(
    Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize, Type,
)]
#[serde(rename_all = "camelCase")]
pub enum RunLanguage {
    Powershell,
    Python,
    Javascript,
    Typescript,
    Bash,
    Csharp,
}

impl RunLanguage {
    pub const ALL: [RunLanguage; 6] = [
        Self::Powershell,
        Self::Python,
        Self::Javascript,
        Self::Typescript,
        Self::Bash,
        Self::Csharp,
    ];

    /// Forme longue (= sérialisation, = id du registre des langages du front).
    pub fn id(self) -> &'static str {
        match self {
            Self::Powershell => "powershell",
            Self::Python => "python",
            Self::Javascript => "javascript",
            Self::Typescript => "typescript",
            Self::Bash => "bash",
            Self::Csharp => "csharp",
        }
    }

    /// Nom affiché (titre de l'onglet).
    pub fn label(self) -> &'static str {
        match self {
            Self::Powershell => "PowerShell",
            Self::Python => "Python",
            Self::Javascript => "JavaScript",
            Self::Typescript => "TypeScript",
            Self::Bash => "Bash",
            Self::Csharp => "C#",
        }
    }

    /// Mots acceptés dans l'info de clôture (minuscules, forme longue
    /// comprise). Parité avec `ui/src/lib/markdown/code/run-aliases.json`.
    pub fn aliases(self) -> &'static [&'static str] {
        match self {
            Self::Powershell => &["powershell", "ps1", "pwsh", "ps", "psm1"],
            Self::Python => &["python", "py", "python3"],
            Self::Javascript => &["javascript", "js", "jsx", "mjs", "cjs", "node"],
            Self::Typescript => &["typescript", "ts", "tsx", "mts"],
            Self::Bash => &["bash", "sh", "shell", "zsh"],
            Self::Csharp => &["csharp", "cs", "c#"],
        }
    }

    /// Extension du fichier du code.
    pub fn extension(self) -> &'static str {
        match self {
            Self::Powershell => "ps1",
            Self::Python => "py",
            Self::Javascript => "js",
            Self::Typescript => "ts",
            Self::Bash => "sh",
            Self::Csharp => "cs",
        }
    }

    /// Langage désigné par le premier mot d'une info de clôture (sans casse).
    pub fn from_info_word(word: &str) -> Option<Self> {
        let w = word.to_lowercase();
        Self::ALL
            .into_iter()
            .find(|l| l.aliases().contains(&w.as_str()))
    }

    /// Titre de l'onglet / de la console : constante (aucun `;`).
    pub fn title(self) -> String {
        format!("NoteApp \u{b7} {}", self.label())
    }
}

/// Terminal utilisé.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum RunTerminal {
    WindowsTerminal,
    Console,
}

/// Réponse de `run_code_block`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct RunReport {
    pub terminal: RunTerminal,
    /// Pour l'affichage : « Python 3.13.1 (py.exe) », « Git Bash », « WSL »…
    pub interpreter: String,
}

fn unavailable(message: impl Into<String>) -> AppError {
    AppError::new(ErrorKind::Unavailable, message)
}

fn invalid(message: impl Into<String>) -> AppError {
    AppError::new(ErrorKind::InvalidInput, message)
}

// ------------------------------------------------------------------ contrôles

/// Caractère de contrôle de direction (U+202A–U+202E, U+2066–U+2069) : peut
/// faire lire un code autrement qu'il ne s'exécute.
pub fn is_bidi_control(c: char) -> bool {
    matches!(c, '\u{202A}'..='\u{202E}' | '\u{2066}'..='\u{2069}')
}

/// Caractère invisible refusé dans un code exécuté : contrôles de direction
/// ([`is_bidi_control`]), marques de direction (U+200E, U+200F, U+061C),
/// espace sans largeur (U+200B), gluon de mots (U+2060) et U+FEFF **hors du
/// début du texte** (`at_start`). Pas toute la catégorie Cf : U+200D (liant
/// sans largeur) sert aux emoji. Liste partagée avec le front (`editor.ts`).
pub fn is_refused_invisible(c: char, at_start: bool) -> bool {
    is_bidi_control(c)
        || matches!(
            c,
            '\u{200E}' | '\u{200F}' | '\u{061C}' | '\u{200B}' | '\u{2060}'
        )
        || (c == '\u{FEFF}' && !at_start)
}

/// Vrai si `s` contient un caractère de [`is_refused_invisible`].
pub fn contains_refused_invisible(s: &str) -> bool {
    s.char_indices()
        .any(|(i, c)| is_refused_invisible(c, i == 0))
}

/// Contrôles du code reçu, avant tout accès au workspace.
pub fn check_code(code: &str) -> AppResult<()> {
    if code.len() > MAX_CODE_BYTES {
        return Err(invalid(format!(
            "Bloc trop long pour être exécuté (au plus {} Mo).",
            MAX_CODE_BYTES / (1024 * 1024)
        )));
    }
    if code.contains('\0') {
        return Err(invalid(
            "Ce bloc contient un caractère nul : exécution refusée.",
        ));
    }
    if contains_refused_invisible(code) {
        return Err(invalid(
            "Ce bloc contient des caractères invisibles (contrôle de direction, espace sans largeur…) : exécution refusée.",
        ));
    }
    Ok(())
}

/// Texte en fins de ligne LF (`\r\n` et `\r` isolé).
pub fn to_lf(s: &str) -> String {
    s.replace("\r\n", "\n").replace('\r', "\n")
}

fn leading_spaces(s: &str) -> usize {
    s.bytes().take_while(|b| *b == b' ').count()
}

/// Marqueur de liste en tête de `s` (`-`, `*`, `+`, `1.`, `1)`, au plus 9
/// chiffres) suivi d'au moins une espace : `(longueur du marqueur, reste
/// après le marqueur)`.
fn list_marker(s: &str) -> Option<(usize, &str)> {
    let len = if s.starts_with(['-', '*', '+']) {
        1
    } else {
        let digits = s.bytes().take_while(u8::is_ascii_digit).count();
        if !(1..=9).contains(&digits) || !s[digits..].starts_with(['.', ')']) {
            return None;
        }
        digits + 1
    };
    let rest = &s[len..];
    rest.starts_with(' ').then_some((len, rest))
}

/// Indentation acceptable : au plus 3 espaces de plus que le début de la
/// ligne (0) ou que le contenu d'un élément de liste ouvert.
fn indent_allowed(indent: usize, containers: &[usize]) -> bool {
    indent <= 3 || containers.iter().any(|&c| indent >= c && indent - c <= 3)
}

/// Élément de liste (marqueurs imbriqués sur la même ligne compris) :
/// colonne du contenu et reste de la ligne.
fn list_item<'a>(line: &'a str, containers: &[usize]) -> Option<(usize, &'a str)> {
    let indent = leading_spaces(line);
    if !indent_allowed(indent, containers) {
        return None;
    }
    let (mut col, mut rest) = (indent, &line[indent..]);
    let mut found = false;
    while let Some((len, after)) = list_marker(rest) {
        let sp = leading_spaces(after);
        // Plus de 4 espaces après le marqueur : une seule compte, la suite est
        // du code indenté.
        let sp = if sp > 4 { 1 } else { sp };
        col += len + sp;
        rest = &after[sp..];
        found = true;
    }
    found.then_some((col, rest))
}

/// Clôture d'ouverture (CommonMark) : `(colonne, caractère, longueur, info)`.
/// Au plus 3 espaces d'indentation par rapport à la ligne ou au contenu d'un
/// élément de liste ouvert (`containers`) ; marqueurs de liste avant la
/// clôture acceptés (`- ```py`).
fn fence_open<'a>(line: &'a str, containers: &[usize]) -> Option<(usize, char, usize, &'a str)> {
    let (col, rest) = match list_item(line, containers) {
        Some((col, rest)) => {
            let extra = leading_spaces(rest);
            if extra > 3 {
                return None;
            }
            (col + extra, &rest[extra..])
        }
        None => {
            let indent = leading_spaces(line);
            if !indent_allowed(indent, containers) {
                return None;
            }
            (indent, &line[indent..])
        }
    };
    let ch = rest.chars().next().filter(|c| *c == '`' || *c == '~')?;
    let len = rest.chars().take_while(|c| *c == ch).count();
    if len < 3 {
        return None;
    }
    let info = &rest[len..];
    if ch == '`' && info.contains('`') {
        return None;
    }
    Some((col, ch, len, info.trim()))
}

/// Clôture de fermeture d'un bloc ouvert en colonne `indent`.
fn is_fence_close(line: &str, indent: usize, ch: char, len: usize) -> bool {
    let rest = line.trim_start_matches(' ');
    if line.len() - rest.len() > indent + 3 {
        return false;
    }
    let n = rest.chars().take_while(|c| *c == ch).count();
    n >= len && rest[n * ch.len_utf8()..].trim().is_empty()
}

/// Retire au plus `indent` espaces en tête de `line`.
fn strip_indent(line: &str, indent: usize) -> &str {
    let n = line.bytes().take(indent).take_while(|b| *b == b' ').count();
    &line[n..]
}

/// Met à jour les colonnes de contenu des éléments de liste ouverts d'après
/// une ligne hors bloc (approximation : une continuation paresseuse ferme les
/// listes plus indentées, ce qui ne peut que refuser une exécution).
fn update_containers(line: &str, containers: &mut Vec<usize>) {
    if line.trim().is_empty() {
        return;
    }
    let indent = leading_spaces(line);
    containers.retain(|&c| c <= indent);
    if let Some((col, _)) = list_item(line, containers) {
        containers.push(col);
    }
}

/// Fin (index de ligne exclu) d'un commentaire HTML commençant ligne `i`
/// (`<!--` après au plus 3 espaces : bloc HTML de type 2, jusqu'à la ligne
/// contenant `-->`), ou `None`.
fn html_comment_end(lines: &[&str], i: usize) -> Option<usize> {
    let indent = leading_spaces(lines[i]);
    let first = lines[i][indent..]
        .strip_prefix("<!--")
        .filter(|_| indent <= 3)?;
    if first.contains("-->") {
        return Some(i + 1);
    }
    let close = lines[i + 1..].iter().position(|l| l.contains("-->"));
    Some(close.map_or(lines.len(), |k| i + 1 + k + 1))
}

/// Vrai si `note` contient un bloc clôturé de langage `language` dont le
/// contenu est exactement `code` (fins de ligne normalisées en LF).
///
/// Repérage CommonMark simplifié : clôture d'au plus 3 espaces d'indentation
/// (par rapport à la ligne ou au contenu d'un élément de liste ouvert),
/// clôtures ignorées dans un commentaire HTML (`<!--` en tête de ligne
/// jusqu'à `-->`). Contenu d'un bloc = lignes entre les clôtures, indentation
/// de la clôture d'ouverture retirée (au plus autant d'espaces par ligne,
/// comme `fenceCode` côté front), jointes par `\n`. Bloc non fermé : jusqu'à
/// la fin de la note (le saut de ligne final éventuel est toléré). Un bloc
/// dans une citation (`> `) n'est pas reconnu : pas d'exécution depuis une
/// citation.
pub fn code_in_note(note: &str, language: RunLanguage, code: &str) -> bool {
    let note = to_lf(note);
    let code = to_lf(code);
    let lines: Vec<&str> = note.split('\n').collect();
    let mut containers: Vec<usize> = Vec::new();
    let mut i = 0;
    while i < lines.len() {
        if let Some(end) = html_comment_end(&lines, i) {
            i = end;
            continue;
        }
        let line = lines[i];
        let open = fence_open(line, &containers);
        update_containers(line, &mut containers);
        let Some((col, ch, len, info)) = open else {
            i += 1;
            continue;
        };
        let lang = info
            .split_whitespace()
            .next()
            .and_then(RunLanguage::from_info_word);
        let start = i + 1;
        let mut end = start;
        while end < lines.len() && !is_fence_close(lines[end], col, ch, len) {
            end += 1;
        }
        let closed = end < lines.len();
        if lang == Some(language) {
            let body = lines[start.min(lines.len())..end]
                .iter()
                .map(|l| strip_indent(l, col))
                .collect::<Vec<_>>()
                .join("\n");
            if body == code || (!closed && body.strip_suffix('\n') == Some(code.as_str())) {
                return true;
            }
        }
        i = end + 1;
    }
    false
}

// ------------------------------------------------------------- interpréteurs

/// Détection des interpréteurs (système en production, réponses programmées
/// en test).
pub trait Toolchain: Send + Sync {
    /// Premier fichier `name` (nom complet, `.exe` compris) dans le `PATH`.
    fn which(&self, name: &str) -> Option<PathBuf>;
    /// Lance `exe args` sans fenêtre, 3 s au plus ; sortie standard et
    /// d'erreur (UTF-16 décodé) si le code de sortie est 0.
    fn probe(&self, exe: &Path, args: &[&str]) -> Option<String>;
    /// `InstallPath` de `HKLM\SOFTWARE\GitForWindows`.
    fn git_for_windows(&self) -> Option<PathBuf>;
    fn exists(&self, p: &Path) -> bool;
    /// `%SystemRoot%` (`C:\Windows`).
    fn system_root(&self) -> PathBuf;
}

/// Interpréteur retenu pour un langage.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Interp {
    pub exe: PathBuf,
    /// Arguments placés **avant** le chemin du fichier du code (toujours le dernier).
    pub args: Vec<String>,
    pub env: BTreeMap<String, String>,
    /// Lancé par `wsl.exe` : `run.ps1` convertit le chemin du fichier (`wslpath`).
    pub wsl: bool,
    /// Chemin du fichier du code écrit avec des `/` (Git Bash).
    pub forward_slashes: bool,
    /// Pour l'affichage (`RunReport::interpreter`).
    pub display: String,
}

impl Interp {
    fn new(exe: PathBuf, args: &[&str], display: impl Into<String>) -> Self {
        Self {
            exe,
            args: args.iter().map(|a| a.to_string()).collect(),
            env: BTreeMap::new(),
            wsl: false,
            forward_slashes: false,
            display: display.into(),
        }
    }
}

/// `%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe`.
pub fn windows_powershell(tc: &dyn Toolchain) -> PathBuf {
    tc.system_root()
        .join("System32")
        .join("WindowsPowerShell")
        .join("v1.0")
        .join("powershell.exe")
}

/// Version `(majeur, mineur, correctif)` de `v22.18.0` / `22.18`.
pub fn parse_node_version(s: &str) -> Option<(u32, u32, u32)> {
    let s = s.trim().trim_start_matches(['v', 'V']);
    let mut it = s.split('.').map(|p| p.trim().parse::<u32>().ok());
    Some((
        it.next()??,
        it.next().flatten().unwrap_or(0),
        it.next().flatten().unwrap_or(0),
    ))
}

/// Arguments de Node pour exécuter du TypeScript : natif dès 22.18 (et 23.6),
/// `--experimental-strip-types` de 22.6 à 22.17 (et 23.0 à 23.5), sinon `None`.
fn typescript_flags(v: (u32, u32, u32)) -> Option<&'static [&'static str]> {
    match (v.0, v.1) {
        (22, m) if m >= 18 => Some(&[]),
        (22, m) if m >= 6 => Some(&["--experimental-strip-types"]),
        (23, m) if m >= 6 => Some(&[]),
        (23, _) => Some(&["--experimental-strip-types"]),
        (major, _) if major >= 24 => Some(&[]),
        _ => None,
    }
}

/// Bash de Git for Windows (`<InstallPath>\bin\bash.exe`), jamais
/// `System32\bash.exe` (lanceur WSL).
fn git_bash(tc: &dyn Toolchain) -> Option<PathBuf> {
    let system32 = tc.system_root().join("System32");
    let candidates = [
        tc.git_for_windows()
            .map(|root| root.join("bin").join("bash.exe")),
        tc.which("git.exe").and_then(|git| {
            git.parent()?
                .parent()
                .map(|root| root.join("bin").join("bash.exe"))
        }),
    ];
    candidates
        .into_iter()
        .flatten()
        .find(|p| !p.starts_with(&system32) && tc.exists(p))
}

/// Interpréteur de `lang`, détecté à chaque exécution. Absent : `Unavailable`
/// avec un message à afficher tel quel.
pub fn resolve_interpreter(lang: RunLanguage, tc: &dyn Toolchain) -> AppResult<Interp> {
    match lang {
        RunLanguage::Powershell => {
            let args = [
                "-NoLogo",
                "-NoProfile",
                "-ExecutionPolicy",
                "Bypass",
                "-File",
            ];
            if let Some(pwsh) = tc.which("pwsh.exe") {
                return Ok(Interp::new(pwsh, &args, "PowerShell (pwsh.exe)"));
            }
            let ps = windows_powershell(tc);
            if tc.exists(&ps) {
                Ok(Interp::new(
                    ps,
                    &args,
                    "Windows PowerShell (powershell.exe)",
                ))
            } else {
                Err(unavailable("PowerShell est introuvable."))
            }
        }
        RunLanguage::Python => {
            let mut interp = None;
            if let Some(py) = tc.which("py.exe")
                && let Some(v) = tc.probe(&py, &["-3", "--version"])
            {
                interp = Some(Interp::new(
                    py,
                    &["-3", "-X", "utf8"],
                    format!("{} (py.exe)", v.trim()),
                ));
            }
            if interp.is_none()
                && let Some(python) = tc.which("python.exe")
                && let Some(v) = tc.probe(&python, &["--version"])
            {
                interp = Some(Interp::new(
                    python,
                    &["-X", "utf8"],
                    format!("{} (python.exe)", v.trim()),
                ));
            }
            let mut interp = interp.ok_or_else(|| {
                unavailable(
                    "Python est introuvable. Installez-le depuis python.org (ou `winget install Python.Python.3.13`), puis relancez NoteApp.",
                )
            })?;
            interp.env.insert("PYTHONUTF8".into(), "1".into());
            interp.env.insert("PYTHONIOENCODING".into(), "utf-8".into());
            Ok(interp)
        }
        RunLanguage::Javascript => {
            let node = tc
                .which("node.exe")
                .ok_or_else(|| unavailable("Node.js est introuvable. Installez-le depuis nodejs.org (ou `winget install OpenJS.NodeJS.LTS`)."))?;
            Ok(Interp::new(node, &[], "Node.js (node.exe)"))
        }
        RunLanguage::Typescript => {
            let node = tc.which("node.exe").ok_or_else(|| {
                unavailable("TypeScript demande Node.js 22.18 ou plus récent : Node.js est introuvable. Installez-le depuis nodejs.org.")
            })?;
            let raw = tc.probe(&node, &["--version"]).unwrap_or_default();
            let found = raw.trim();
            let flags = parse_node_version(found).and_then(typescript_flags).ok_or_else(|| {
                let shown = if found.is_empty() { "inconnue" } else { found };
                unavailable(format!("TypeScript demande Node.js 22.18 ou plus récent (version trouvée : {shown})."))
            })?;
            Ok(Interp::new(
                node,
                flags,
                format!("Node.js {found} (node.exe)"),
            ))
        }
        RunLanguage::Bash => {
            if let Some(bash) = git_bash(tc) {
                let mut interp = Interp::new(bash, &[], "Git Bash");
                interp.forward_slashes = true;
                return Ok(interp);
            }
            let wsl = tc.system_root().join("System32").join("wsl.exe");
            if tc.exists(&wsl)
                && tc
                    .probe(&wsl, &["-l", "-q"])
                    .is_some_and(|out| out.chars().any(|c| !c.is_whitespace() && c != '\0'))
            {
                let mut interp = Interp::new(wsl, &["-e", "bash"], "WSL");
                interp.wsl = true;
                return Ok(interp);
            }
            Err(unavailable(
                "Bash est introuvable : installez Git for Windows ou WSL.",
            ))
        }
        RunLanguage::Csharp => {
            let missing = || {
                unavailable(
                    "Le SDK .NET 10 est requis (`dotnet run fichier.cs`). Installez-le depuis dot.net.",
                )
            };
            let dotnet = tc.which("dotnet.exe").ok_or_else(missing)?;
            let sdks = tc.probe(&dotnet, &["--list-sdks"]).unwrap_or_default();
            if !sdks.lines().any(|l| l.trim_start().starts_with("10.")) {
                return Err(missing());
            }
            // `--file` : le fichier est le programme, même si le dossier de
            // travail (celui de la note) contient un `.csproj` (sinon
            // `dotnet run x.cs` lancerait ce projet avec `x.cs` en argument).
            Ok(Interp::new(
                dotnet,
                &["run", "--no-launch-profile", "--file"],
                ".NET 10 (dotnet run)",
            ))
        }
    }
}

// --------------------------------------------------------- fichiers temporaires

/// `%TEMP%\NoteApp-run`.
pub fn default_temp_root() -> PathBuf {
    std::env::temp_dir().join(TEMP_DIR_NAME)
}

/// Contenu de `job.json` (lu par [`RUN_PS1`]).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Job {
    pub cwd: String,
    pub exe: String,
    pub args: Vec<String>,
    pub env: BTreeMap<String, String>,
    pub title: String,
    pub wsl: bool,
}

/// Octets de `snippet.<ext>` : UTF-8 en LF ; BOM pour PowerShell (5.1 lit
/// sinon le fichier dans la page de code ANSI).
pub fn snippet_bytes(lang: RunLanguage, code: &str) -> Vec<u8> {
    let code = to_lf(code);
    let mut out = Vec::with_capacity(code.len() + 3);
    if lang == RunLanguage::Powershell {
        out.extend_from_slice(b"\xEF\xBB\xBF");
    }
    out.extend_from_slice(code.as_bytes());
    out
}

/// Écrit `snippet.<ext>`, `job.json` et `run.ps1` dans `dir` (créé) ; renvoie
/// le chemin de `run.ps1`.
pub fn write_job(
    dir: &Path,
    lang: RunLanguage,
    interp: &Interp,
    code: &str,
    cwd: &Path,
) -> std::io::Result<PathBuf> {
    fs::create_dir_all(dir)?;
    let snippet = dir.join(format!("snippet.{}", lang.extension()));
    fs::write(&snippet, snippet_bytes(lang, code))?;
    let mut snippet_arg = snippet.to_string_lossy().into_owned();
    if interp.forward_slashes {
        snippet_arg = snippet_arg.replace('\\', "/");
    }
    let mut args = interp.args.clone();
    args.push(snippet_arg);
    let job = Job {
        cwd: cwd.to_string_lossy().into_owned(),
        exe: interp.exe.to_string_lossy().into_owned(),
        args,
        env: interp.env.clone(),
        title: lang.title(),
        wsl: interp.wsl,
    };
    let json = serde_json::to_vec_pretty(&job).map_err(std::io::Error::other)?;
    fs::write(dir.join("job.json"), json)?;
    let run = dir.join("run.ps1");
    fs::write(&run, RUN_PS1)?;
    Ok(run)
}

/// Supprime les sous-dossiers de `root` modifiés il y a plus de 24 h (par
/// rapport à `now`). Au mieux : toute erreur est ignorée (terminal encore
/// ouvert, dossier verrouillé…).
///
/// Prudence : rien n'est fait si `root` n'est pas un vrai dossier (lien
/// symbolique, jonction ou autre point d'analyse) ; seuls les sous-dossiers
/// ordinaires dont le nom est un UUID (ceux créés par [`Runner`]) sont
/// supprimés.
pub fn purge_old(root: &Path, now: SystemTime) {
    if !is_plain_dir(root) {
        return;
    }
    let Ok(entries) = fs::read_dir(root) else {
        return;
    };
    for entry in entries.flatten() {
        if Uuid::parse_str(&entry.file_name().to_string_lossy()).is_err() {
            continue;
        }
        let path = entry.path();
        if !is_plain_dir(&path) {
            continue;
        }
        let Ok(meta) = fs::symlink_metadata(&path) else {
            continue;
        };
        let old = meta
            .modified()
            .ok()
            .and_then(|m| now.duration_since(m).ok())
            .is_some_and(|age| age > PURGE_AFTER);
        if old {
            let _ = fs::remove_dir_all(&path);
        }
    }
}

/// Dossier ordinaire : ni lien symbolique, ni jonction, ni autre point
/// d'analyse (métadonnées lues **sans** suivre le lien).
pub fn is_plain_dir(p: &Path) -> bool {
    let Ok(meta) = fs::symlink_metadata(p) else {
        return false;
    };
    if !meta.is_dir() || meta.file_type().is_symlink() {
        return false;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt as _;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
        if meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return false;
        }
    }
    true
}

// ------------------------------------------------------------------ terminal

/// Processus à lancer (sans l'attendre).
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LaunchSpec {
    pub program: PathBuf,
    pub args: Vec<String>,
    pub cwd: PathBuf,
    /// Nouvelle console (`CREATE_NEW_CONSOLE`) : repli sans Windows Terminal.
    pub new_console: bool,
}

impl LaunchSpec {
    pub fn terminal(&self) -> RunTerminal {
        if self.new_console {
            RunTerminal::Console
        } else {
            RunTerminal::WindowsTerminal
        }
    }
}

/// Lancement du terminal (système en production, enregistreur en test).
pub trait Launcher: Send + Sync {
    fn spawn(&self, spec: &LaunchSpec) -> Result<(), String>;
}

/// Chemin de `run.ps1` utilisable sur la ligne de commande de `wt.exe` :
/// sans `;` (séparateur de sous-commandes de `wt`), sans `"` ni caractère de
/// contrôle.
pub fn validate_wt_path(p: &Path) -> bool {
    let s = p.to_string_lossy();
    !s.chars().any(|c| c == ';' || c == '"' || c.is_control())
}

/// Chemin utilisable pour la console : sans `"` ni caractère de contrôle.
fn validate_console_path(p: &Path) -> bool {
    let s = p.to_string_lossy();
    !s.chars().any(|c| c == '"' || c.is_control())
}

/// Commande du terminal : `host` (Windows PowerShell) lance `run_ps1`, dans
/// un nouvel onglet de Windows Terminal si `wt` est donné et que le chemin
/// s'y prête, sinon dans une nouvelle console. Aucune donnée de
/// l'utilisateur : le titre est une constante, le chemin est celui du dossier
/// temporaire.
pub fn build_launch(
    lang: RunLanguage,
    host: &Path,
    run_ps1: &Path,
    wt: Option<&Path>,
) -> AppResult<LaunchSpec> {
    let cwd = run_ps1.parent().map(Path::to_path_buf).unwrap_or_default();
    let host_args = |out: &mut Vec<String>| {
        out.push(host.to_string_lossy().into_owned());
        for a in [
            "-NoLogo",
            "-NoProfile",
            "-ExecutionPolicy",
            "Bypass",
            "-NoExit",
            "-File",
        ] {
            out.push(a.to_string());
        }
        out.push(run_ps1.to_string_lossy().into_owned());
    };
    if let Some(wt) = wt
        && validate_wt_path(run_ps1)
        && validate_wt_path(host)
    {
        let mut args: Vec<String> = ["-w", "0", "new-tab", "--title"]
            .iter()
            .map(|s| s.to_string())
            .collect();
        args.push(lang.title());
        host_args(&mut args);
        return Ok(LaunchSpec {
            program: wt.to_path_buf(),
            args,
            cwd,
            new_console: false,
        });
    }
    if !validate_console_path(run_ps1) || !validate_console_path(host) {
        return Err(unavailable(
            "Chemin du dossier temporaire inutilisable : exécution impossible.",
        ));
    }
    let mut all = Vec::new();
    host_args(&mut all);
    let program = PathBuf::from(all.remove(0));
    Ok(LaunchSpec {
        program,
        args: all,
        cwd,
        new_console: true,
    })
}

// -------------------------------------------------------------------- journal

/// Ligne du journal : jamais le code, seulement sa taille et son empreinte.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LogEntry {
    /// Date locale ISO 8601.
    pub at: String,
    pub workspace_id: Uuid,
    pub page_id: Uuid,
    pub language: RunLanguage,
    /// Chemin de l'interpréteur (`None` : absent).
    pub interpreter: Option<String>,
    pub terminal: Option<RunTerminal>,
    pub code_bytes: usize,
    /// Empreinte 64 bits (hex) du code (`note_core::paste::hash_bytes`).
    pub code_hash: String,
    pub ok: bool,
    pub error: Option<String>,
}

/// Empreinte du code pour le journal.
pub fn code_hash(code: &str) -> String {
    format!("{:016x}", note_core::paste::hash_bytes(code.as_bytes()))
}

/// Ajoute une ligne à `path` ; au-delà de `max_bytes`, le journal devient
/// `run-log.1.jsonl` (l'ancien est écrasé) avant l'ajout.
pub fn append_log_with_limit(path: &Path, entry: &LogEntry, max_bytes: u64) -> std::io::Result<()> {
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir)?;
    }
    if fs::metadata(path).is_ok_and(|m| m.len() >= max_bytes) {
        let old = path.with_file_name(LOG_FILE_OLD);
        let _ = fs::remove_file(&old);
        fs::rename(path, &old)?;
    }
    let mut line = serde_json::to_string(entry).map_err(std::io::Error::other)?;
    line.push('\n');
    fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)?
        .write_all(line.as_bytes())
}

/// [`append_log_with_limit`] plafonné à [`MAX_LOG_BYTES`].
pub fn append_log(path: &Path, entry: &LogEntry) -> std::io::Result<()> {
    append_log_with_limit(path, entry, MAX_LOG_BYTES)
}

// ---------------------------------------------------------------- exécution

/// Exécution validée (contrôles faits par l'appelant : code vérifié, présent
/// dans la note enregistrée ; `cwd` calculé par Rust).
#[derive(Clone, Copy, Debug)]
pub struct RunRequest<'a> {
    pub workspace_id: Uuid,
    pub page_id: Uuid,
    pub language: RunLanguage,
    pub code: &'a str,
    pub cwd: &'a Path,
}

/// Détection, fichiers temporaires, lancement et journal.
#[derive(Clone)]
pub struct Runner {
    pub toolchain: Arc<dyn Toolchain>,
    pub launcher: Arc<dyn Launcher>,
    /// Dossier des exécutions (`%TEMP%\NoteApp-run`).
    pub temp_root: PathBuf,
    /// `run-log.jsonl`.
    pub log_path: PathBuf,
    /// Plafond du journal avant rotation ([`MAX_LOG_BYTES`]).
    pub log_max_bytes: u64,
    /// Sérialise écriture et rotation du journal (commandes simultanées).
    log_lock: Arc<Mutex<()>>,
}

impl Runner {
    pub fn new(
        toolchain: Arc<dyn Toolchain>,
        launcher: Arc<dyn Launcher>,
        temp_root: PathBuf,
        log_path: PathBuf,
    ) -> Self {
        Self {
            toolchain,
            launcher,
            temp_root,
            log_path,
            log_max_bytes: MAX_LOG_BYTES,
            log_lock: Arc::default(),
        }
    }

    fn entry(workspace_id: Uuid, page_id: Uuid, language: RunLanguage, code: &str) -> LogEntry {
        LogEntry {
            at: chrono::Local::now().to_rfc3339(),
            workspace_id,
            page_id,
            language,
            interpreter: None,
            terminal: None,
            code_bytes: code.len(),
            code_hash: code_hash(code),
            ok: false,
            error: None,
        }
    }

    /// Ajoute `entry` au journal (au mieux : une erreur est seulement affichée).
    fn write_log(&self, entry: &LogEntry) {
        let _guard = self.log_lock.lock().unwrap_or_else(|e| e.into_inner());
        if let Err(e) = append_log_with_limit(&self.log_path, entry, self.log_max_bytes) {
            eprintln!(
                "note-app: journal des exécutions inaccessible ({}) : {e}",
                self.log_path.display()
            );
        }
    }

    /// Inscrit au journal une demande refusée avant le lancement (système,
    /// code, workspace, page, code absent de la note) : taille et empreinte
    /// du code, jamais le code.
    pub fn log_refusal(
        &self,
        workspace_id: Uuid,
        page_id: Uuid,
        language: RunLanguage,
        code: &str,
        error: &AppError,
    ) {
        let mut entry = Self::entry(workspace_id, page_id, language, code);
        entry.error = Some(error.message.clone());
        self.write_log(&entry);
    }

    /// Lance l'exécution (sans l'attendre) et l'inscrit au journal.
    pub fn execute(&self, req: &RunRequest<'_>) -> AppResult<RunReport> {
        purge_old(&self.temp_root, SystemTime::now());
        let mut entry = Self::entry(req.workspace_id, req.page_id, req.language, req.code);
        let result = self.launch(req, &mut entry);
        entry.ok = result.is_ok();
        entry.error = result.as_ref().err().map(|e| e.message.clone());
        self.write_log(&entry);
        result
    }

    fn launch(&self, req: &RunRequest<'_>, entry: &mut LogEntry) -> AppResult<RunReport> {
        // `run.ps1` s'arrête aussi si le dossier disparaît entre-temps.
        if !req.cwd.is_dir() {
            return Err(AppError::new(
                ErrorKind::NotFound,
                "Dossier de la note introuvable : exécution annulée.",
            ));
        }
        let tc = self.toolchain.as_ref();
        let interp = resolve_interpreter(req.language, tc)?;
        entry.interpreter = Some(interp.exe.to_string_lossy().into_owned());
        let host = windows_powershell(tc);
        if !tc.exists(&host) {
            return Err(unavailable(
                "Windows PowerShell (powershell.exe) est introuvable : exécution impossible.",
            ));
        }
        let io = |e: std::io::Error| {
            AppError::new(
                ErrorKind::Io,
                format!("écriture des fichiers d'exécution impossible : {e}"),
            )
        };
        fs::create_dir_all(&self.temp_root).map_err(io)?;
        if !is_plain_dir(&self.temp_root) {
            return Err(AppError::new(
                ErrorKind::Io,
                format!(
                    "dossier temporaire refusé (lien ou jonction) : {}",
                    self.temp_root.display()
                ),
            ));
        }
        let dir = self.temp_root.join(Uuid::new_v4().to_string());
        let run_ps1 = write_job(&dir, req.language, &interp, req.code, req.cwd).map_err(io)?;
        let wt = tc.which("wt.exe");
        let spec = build_launch(req.language, &host, &run_ps1, wt.as_deref())?;
        entry.terminal = Some(spec.terminal());
        let launched = match self.launcher.spawn(&spec) {
            // Windows Terminal en échec : repli sur une console.
            Err(_) if !spec.new_console => {
                let console = build_launch(req.language, &host, &run_ps1, None)?;
                entry.terminal = Some(console.terminal());
                self.launcher.spawn(&console).map(|()| console)
            }
            r => r.map(|()| spec),
        };
        let spec =
            launched.map_err(|e| unavailable(format!("Lancement du terminal impossible : {e}")))?;
        Ok(RunReport {
            terminal: spec.terminal(),
            interpreter: interp.display,
        })
    }
}

// ------------------------------------------------------------------ système

/// Exécution prise en charge sur ce système (Windows seulement en 1.3.0).
pub fn platform_supported() -> bool {
    cfg!(windows)
}

impl Runner {
    /// Interpréteurs et terminal du système ; journal dans `log_dir`.
    pub fn system(log_dir: &Path) -> Self {
        Self::new(
            Arc::new(SystemToolchain),
            Arc::new(SystemLauncher),
            default_temp_root(),
            log_dir.join(LOG_FILE),
        )
    }
}

/// Délai d'une sonde de version (`py -3 --version`…).
pub const PROBE_TIMEOUT: Duration = Duration::from_secs(3);

/// `CREATE_NO_WINDOW` : sonde sans fenêtre de console.
#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// [`Toolchain`] du système : `PATH`, registre, sondes cachées.
pub struct SystemToolchain;

/// Fichier présent, alias d'exécution d'application compris (`wt.exe`,
/// faux `python.exe` du Store : points d'analyse que `metadata` ne suit pas).
fn present_file(p: &Path) -> bool {
    p.is_file() || fs::symlink_metadata(p).is_ok_and(|m| !m.is_dir())
}

/// Sortie d'une sonde : UTF-16LE (sortie de `wsl.exe`) si elle en a l'allure,
/// sinon UTF-8 (avec remplacement).
pub fn decode_output(bytes: &[u8]) -> String {
    let utf16 = bytes.len() >= 2 && bytes.len().is_multiple_of(2) && {
        let zeros = bytes.iter().skip(1).step_by(2).filter(|b| **b == 0).count();
        zeros * 2 >= bytes.len() / 2
    };
    if utf16 {
        let units: Vec<u16> = bytes
            .chunks_exact(2)
            .map(|c| u16::from_le_bytes([c[0], c[1]]))
            .collect();
        String::from_utf16_lossy(&units)
            .trim_start_matches('\u{feff}')
            .to_string()
    } else {
        String::from_utf8_lossy(bytes)
            .trim_start_matches('\u{feff}')
            .to_string()
    }
}

/// Lance `exe args` sans fenêtre et sans entrée ; sortie standard puis
/// d'erreur si le code de sortie est 0 avant `timeout` (sinon le processus est
/// tué). Les lectures se font sur des fils séparés, attendus au plus
/// `timeout` (un petit-enfant qui garde le tube ouvert ne bloque pas).
fn probe_process(exe: &Path, args: &[&str], timeout: Duration) -> Option<String> {
    use std::io::Read as _;
    use std::process::{Command, Stdio};
    use std::sync::mpsc;
    use std::time::Instant;

    let mut cmd = Command::new(exe);
    cmd.args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt as _;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let mut child = cmd.spawn().ok()?;
    let (tx, rx) = mpsc::channel::<(usize, Vec<u8>)>();
    let pipes: [Option<Box<dyn std::io::Read + Send>>; 2] = [
        child
            .stdout
            .take()
            .map(|s| Box::new(s) as Box<dyn std::io::Read + Send>),
        child
            .stderr
            .take()
            .map(|s| Box::new(s) as Box<dyn std::io::Read + Send>),
    ];
    for (i, pipe) in pipes.into_iter().enumerate() {
        let tx = tx.clone();
        std::thread::spawn(move || {
            let mut buf = Vec::new();
            if let Some(mut p) = pipe {
                let _ = p.read_to_end(&mut buf);
            }
            let _ = tx.send((i, buf));
        });
    }
    drop(tx);
    let deadline = Instant::now() + timeout;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break Some(status),
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(20)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                break None;
            }
        }
    };
    if !status?.success() {
        return None;
    }
    let mut parts = [Vec::new(), Vec::new()];
    for _ in 0..2 {
        let left = deadline
            .saturating_duration_since(Instant::now())
            .max(Duration::from_millis(200));
        let (i, buf) = rx.recv_timeout(left).ok()?;
        parts[i] = buf;
    }
    Some(format!(
        "{}{}",
        decode_output(&parts[0]),
        decode_output(&parts[1])
    ))
}

impl Toolchain for SystemToolchain {
    fn which(&self, name: &str) -> Option<PathBuf> {
        let path = std::env::var_os("PATH")?;
        // Dossiers relatifs du PATH ignorés (résolus contre le dossier courant).
        std::env::split_paths(&path)
            .filter(|d| d.is_absolute())
            .map(|d| d.join(name))
            .find(|p| present_file(p))
    }

    fn probe(&self, exe: &Path, args: &[&str]) -> Option<String> {
        probe_process(exe, args, PROBE_TIMEOUT)
    }

    fn git_for_windows(&self) -> Option<PathBuf> {
        #[cfg(windows)]
        {
            win::reg_string(r"SOFTWARE\GitForWindows", "InstallPath").map(PathBuf::from)
        }
        #[cfg(not(windows))]
        {
            None
        }
    }

    fn exists(&self, p: &Path) -> bool {
        present_file(p)
    }

    fn system_root(&self) -> PathBuf {
        std::env::var_os("SystemRoot")
            .map(PathBuf::from)
            .filter(|p| p.is_absolute())
            .unwrap_or_else(|| PathBuf::from(r"C:\Windows"))
    }
}

/// Argument cité selon les règles de `CommandLineToArgvW` / du CRT MSVC
/// (celles de `std::process::Command`).
pub fn quote_arg(arg: &str) -> String {
    if !arg.is_empty()
        && !arg
            .chars()
            .any(|c| matches!(c, ' ' | '\t' | '\n' | '\u{b}' | '"'))
    {
        return arg.to_string();
    }
    let mut out = String::with_capacity(arg.len() + 2);
    out.push('"');
    let mut backslashes = 0usize;
    for c in arg.chars() {
        match c {
            '\\' => backslashes += 1,
            '"' => {
                out.extend(std::iter::repeat_n('\\', backslashes * 2 + 1));
                out.push('"');
                backslashes = 0;
            }
            _ => {
                out.extend(std::iter::repeat_n('\\', backslashes));
                out.push(c);
                backslashes = 0;
            }
        }
    }
    out.extend(std::iter::repeat_n('\\', backslashes * 2));
    out.push('"');
    out
}

/// Ligne de commande complète : programme entre guillemets (il n'en contient
/// pas : [`build_launch`] le vérifie), puis les arguments cités.
pub fn command_line(program: &Path, args: &[String]) -> String {
    let mut line = format!("\"{}\"", program.to_string_lossy());
    for a in args {
        line.push(' ');
        line.push_str(&quote_arg(a));
    }
    line
}

/// [`Launcher`] du système. Windows Terminal : `std::process::Command`, sans
/// attendre. Console : `CreateProcessW` direct avec `CREATE_NEW_CONSOLE` et
/// **sans** `STARTF_USESTDHANDLES` (que `Command` pose toujours : l'application
/// n'ayant pas de console, la sortie de l'interpréteur serait perdue).
pub struct SystemLauncher;

impl Launcher for SystemLauncher {
    fn spawn(&self, spec: &LaunchSpec) -> Result<(), String> {
        if spec.new_console {
            return spawn_console(spec);
        }
        use std::process::{Command, Stdio};
        let mut cmd = Command::new(&spec.program);
        cmd.args(&spec.args)
            .current_dir(&spec.cwd)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt as _;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }
        // Non attendu : le terminal vit sa vie.
        cmd.spawn().map(drop).map_err(|e| e.to_string())
    }
}

#[cfg(windows)]
fn spawn_console(spec: &LaunchSpec) -> Result<(), String> {
    win::spawn_new_console(spec)
}

#[cfg(not(windows))]
fn spawn_console(_spec: &LaunchSpec) -> Result<(), String> {
    Err("console non prise en charge sur ce système".into())
}

#[cfg(windows)]
mod win {
    use std::os::windows::ffi::OsStrExt as _;

    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::System::Registry::{HKEY_LOCAL_MACHINE, RRF_RT_REG_SZ, RegGetValueW};
    use windows_sys::Win32::System::Threading::{
        CREATE_NEW_CONSOLE, CREATE_UNICODE_ENVIRONMENT, CreateProcessW, PROCESS_INFORMATION,
        STARTUPINFOW,
    };

    use super::{LaunchSpec, command_line};

    fn wide(s: &std::ffi::OsStr) -> Vec<u16> {
        s.encode_wide().chain(std::iter::once(0)).collect()
    }

    /// Valeur `REG_SZ` de `HKLM\<key>`, ou `None`.
    pub(super) fn reg_string(key: &str, value: &str) -> Option<String> {
        let (key, value) = (wide(key.as_ref()), wide(value.as_ref()));
        let mut size = 0u32;
        // SAFETY : chaînes terminées par zéro ; premier appel sans tampon pour
        // obtenir la taille (octets).
        let rc = unsafe {
            RegGetValueW(
                HKEY_LOCAL_MACHINE,
                key.as_ptr(),
                value.as_ptr(),
                RRF_RT_REG_SZ,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                &mut size,
            )
        };
        if rc != 0 || size == 0 || size > 64 * 1024 {
            return None;
        }
        let mut buf = vec![0u16; (size as usize).div_ceil(2)];
        let mut size = (buf.len() * 2) as u32;
        // SAFETY : tampon de `size` octets ; `RegGetValueW` termine la chaîne par zéro.
        let rc = unsafe {
            RegGetValueW(
                HKEY_LOCAL_MACHINE,
                key.as_ptr(),
                value.as_ptr(),
                RRF_RT_REG_SZ,
                std::ptr::null_mut(),
                buf.as_mut_ptr().cast(),
                &mut size,
            )
        };
        if rc != 0 {
            return None;
        }
        let len = buf.iter().position(|c| *c == 0).unwrap_or(buf.len());
        let s = String::from_utf16(&buf[..len]).ok()?;
        (!s.trim().is_empty()).then_some(s)
    }

    /// `CreateProcessW` dans une nouvelle console, sans redirection des
    /// entrées/sorties standard ; le processus n'est pas attendu.
    pub(super) fn spawn_new_console(spec: &LaunchSpec) -> Result<(), String> {
        let app = wide(spec.program.as_os_str());
        let mut line: Vec<u16> = command_line(&spec.program, &spec.args)
            .encode_utf16()
            .chain(std::iter::once(0))
            .collect();
        let cwd = wide(spec.cwd.as_os_str());
        // SAFETY : structures initialisées à zéro (valeur valide pour ces POD) ;
        // `cb` renseigné.
        let mut si: STARTUPINFOW = unsafe { std::mem::zeroed() };
        si.cb = std::mem::size_of::<STARTUPINFOW>() as u32;
        let mut pi: PROCESS_INFORMATION = unsafe { std::mem::zeroed() };
        // SAFETY : chaînes terminées par zéro ; `line` modifiable (exigé par
        // CreateProcessW) ; environnement hérité ; poignées refermées ci-dessous.
        let ok = unsafe {
            CreateProcessW(
                app.as_ptr(),
                line.as_mut_ptr(),
                std::ptr::null(),
                std::ptr::null(),
                0,
                CREATE_NEW_CONSOLE | CREATE_UNICODE_ENVIRONMENT,
                std::ptr::null(),
                cwd.as_ptr(),
                &si,
                &mut pi,
            )
        };
        if ok == 0 {
            return Err(std::io::Error::last_os_error().to_string());
        }
        // SAFETY : poignées valides renvoyées par CreateProcessW, fermées une fois.
        unsafe {
            CloseHandle(pi.hThread);
            CloseHandle(pi.hProcess);
        }
        Ok(())
    }
}

// ------------------------------------------------------------ doublures de test

/// Doublures (**tests uniquement**, feature `test-hooks`) : interpréteurs
/// programmés et lanceur qui enregistre au lieu de lancer.
#[cfg(any(test, feature = "test-hooks"))]
pub mod testing {
    use std::collections::{BTreeMap, BTreeSet};
    use std::path::{Path, PathBuf};
    use std::sync::Mutex;

    use super::{LaunchSpec, Launcher, Toolchain};

    /// [`Toolchain`] aux réponses programmées.
    #[derive(Debug, Clone)]
    pub struct FakeToolchain {
        pub path: BTreeMap<String, PathBuf>,
        /// `(exe, arguments joints par une espace)` → sortie.
        pub probes: BTreeMap<(PathBuf, String), String>,
        pub git: Option<PathBuf>,
        pub files: BTreeSet<PathBuf>,
        pub root: PathBuf,
    }

    impl Default for FakeToolchain {
        fn default() -> Self {
            Self {
                path: BTreeMap::new(),
                probes: BTreeMap::new(),
                git: None,
                files: BTreeSet::new(),
                root: PathBuf::from(r"C:\Windows"),
            }
        }
    }

    impl FakeToolchain {
        /// Windows PowerShell présent (hôte du terminal), rien d'autre.
        pub fn windows() -> Self {
            let mut tc = Self::default();
            tc.files.insert(super::windows_powershell(&tc));
            tc
        }

        /// Tout est présent (chemins fictifs) : pwsh, py 3.13, node 22.18,
        /// Git Bash, SDK .NET 10, Windows Terminal.
        pub fn everything() -> Self {
            let mut tc = Self::windows();
            tc.on_path("pwsh.exe", r"C:\Program Files\PowerShell\7\pwsh.exe");
            tc.on_path("py.exe", r"C:\Windows\py.exe").answer(
                r"C:\Windows\py.exe",
                "-3 --version",
                "Python 3.13.1",
            );
            tc.on_path("node.exe", r"C:\Program Files\nodejs\node.exe")
                .answer(r"C:\Program Files\nodejs\node.exe", "--version", "v22.18.0");
            tc.git = Some(PathBuf::from(r"C:\Program Files\Git"));
            tc.files
                .insert(PathBuf::from(r"C:\Program Files\Git\bin\bash.exe"));
            tc.on_path("dotnet.exe", r"C:\Program Files\dotnet\dotnet.exe")
                .answer(
                    r"C:\Program Files\dotnet\dotnet.exe",
                    "--list-sdks",
                    "10.0.100 [C:\\Program Files\\dotnet\\sdk]",
                );
            tc.on_path(
                "wt.exe",
                r"C:\Users\u\AppData\Local\Microsoft\WindowsApps\wt.exe",
            );
            tc
        }

        pub fn on_path(&mut self, name: &str, path: &str) -> &mut Self {
            self.path.insert(name.to_string(), PathBuf::from(path));
            self
        }

        pub fn answer(&mut self, exe: &str, args: &str, out: &str) -> &mut Self {
            self.probes
                .insert((PathBuf::from(exe), args.to_string()), out.to_string());
            self
        }
    }

    impl Toolchain for FakeToolchain {
        fn which(&self, name: &str) -> Option<PathBuf> {
            self.path.get(name).cloned()
        }
        fn probe(&self, exe: &Path, args: &[&str]) -> Option<String> {
            self.probes
                .get(&(exe.to_path_buf(), args.join(" ")))
                .cloned()
        }
        fn git_for_windows(&self) -> Option<PathBuf> {
            self.git.clone()
        }
        fn exists(&self, p: &Path) -> bool {
            self.files.contains(p)
        }
        fn system_root(&self) -> PathBuf {
            self.root.clone()
        }
    }

    /// Exécuteur de test : tous les interpréteurs simulés
    /// ([`FakeToolchain::everything`]), lancements enregistrés ; dossiers
    /// temporaires sous `root/run`, journal `root/run-log.jsonl`.
    pub fn recording_runner(root: &Path) -> (super::Runner, std::sync::Arc<RecordingLauncher>) {
        let launcher = std::sync::Arc::new(RecordingLauncher::default());
        let runner = super::Runner::new(
            std::sync::Arc::new(FakeToolchain::everything()),
            launcher.clone(),
            root.join("run"),
            root.join(super::LOG_FILE),
        );
        (runner, launcher)
    }

    /// [`Launcher`] des tests de bout en bout (variable `NOTEAPP_FAKE_LAUNCH`) :
    /// ajoute à `path` une ligne JSON `{ "spec": …, "snippet": "<code>" }`
    /// au lieu de lancer quoi que ce soit.
    #[derive(Debug)]
    pub struct FileLauncher {
        pub path: PathBuf,
        lock: Mutex<()>,
    }

    impl FileLauncher {
        pub fn new(path: PathBuf) -> Self {
            Self {
                path,
                lock: Mutex::new(()),
            }
        }
    }

    impl Launcher for FileLauncher {
        fn spawn(&self, spec: &LaunchSpec) -> Result<(), String> {
            use std::io::Write as _;
            let _guard = self.lock.lock().unwrap_or_else(|e| e.into_inner());
            let snippet = std::fs::read_dir(&spec.cwd)
                .map_err(|e| e.to_string())?
                .flatten()
                .find(|e| e.file_name().to_string_lossy().starts_with("snippet."))
                .and_then(|e| std::fs::read(e.path()).ok())
                .map(|b| {
                    String::from_utf8_lossy(&b)
                        .trim_start_matches('\u{feff}')
                        .to_string()
                });
            let line = serde_json::json!({ "spec": spec, "snippet": snippet });
            let mut f = std::fs::OpenOptions::new()
                .create(true)
                .append(true)
                .open(&self.path)
                .map_err(|e| e.to_string())?;
            writeln!(f, "{line}").map_err(|e| e.to_string())
        }
    }

    /// [`Launcher`] qui enregistre les lancements ; `fail_wt` : refuse
    /// Windows Terminal (repli console).
    #[derive(Debug, Default)]
    pub struct RecordingLauncher {
        pub calls: Mutex<Vec<LaunchSpec>>,
        pub fail_wt: bool,
        pub fail_all: bool,
    }

    impl RecordingLauncher {
        pub fn calls(&self) -> Vec<LaunchSpec> {
            self.calls.lock().unwrap_or_else(|e| e.into_inner()).clone()
        }
    }

    impl Launcher for RecordingLauncher {
        fn spawn(&self, spec: &LaunchSpec) -> Result<(), String> {
            if self.fail_all || (self.fail_wt && !spec.new_console) {
                return Err("refusé (test)".into());
            }
            self.calls
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .push(spec.clone());
            Ok(())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::testing::{FakeToolchain, RecordingLauncher};
    use super::*;

    fn p(s: &str) -> PathBuf {
        PathBuf::from(s)
    }

    fn argv(i: &Interp) -> (PathBuf, Vec<String>) {
        (i.exe.clone(), i.args.clone())
    }

    fn strs(v: &[&str]) -> Vec<String> {
        v.iter().map(|s| s.to_string()).collect()
    }

    const PY_ERR: &str = "Python est introuvable";

    // -------------------------------------------------------------- langages

    #[test]
    fn language_serializes_as_long_lowercase_id() {
        for l in RunLanguage::ALL {
            assert_eq!(serde_json::to_value(l).unwrap(), serde_json::json!(l.id()));
            assert_eq!(RunLanguage::from_info_word(l.id()), Some(l));
            assert!(l.aliases().contains(&l.id()));
            assert!(!l.title().contains(';'));
        }
        assert_eq!(
            serde_json::to_value(RunTerminal::WindowsTerminal).unwrap(),
            serde_json::json!("windowsTerminal")
        );
        assert_eq!(
            RunLanguage::from_info_word("PS1"),
            Some(RunLanguage::Powershell)
        );
        assert_eq!(RunLanguage::from_info_word("C#"), Some(RunLanguage::Csharp));
        assert_eq!(RunLanguage::from_info_word("sql"), None);
    }

    /// Parité avec le registre des langages du front.
    #[test]
    fn aliases_match_front_registry() {
        let text = include_str!("../../ui/src/lib/markdown/code/run-aliases.json");
        let front: BTreeMap<String, Vec<String>> = serde_json::from_str(text).unwrap();
        let rust: BTreeMap<String, Vec<String>> = RunLanguage::ALL
            .into_iter()
            .map(|l| {
                let mut a = strs(l.aliases());
                a.sort();
                (l.id().to_string(), a)
            })
            .collect();
        let front: BTreeMap<String, Vec<String>> = front
            .into_iter()
            .map(|(k, mut v)| {
                v.sort();
                (k, v)
            })
            .collect();
        assert_eq!(front, rust);
    }

    // ------------------------------------------------------------- contrôles

    #[test]
    fn invisible_characters_are_refused() {
        let refused = ('\u{202A}'..='\u{202E}')
            .chain('\u{2066}'..='\u{2069}')
            .chain([
                '\u{200E}', '\u{200F}', '\u{061C}', '\u{200B}', '\u{2060}', '\u{FEFF}',
            ]);
        for c in refused {
            let code = format!("echo 1{c}2");
            assert!(contains_refused_invisible(&code), "{:04X}", c as u32);
            let e = check_code(&code).unwrap_err();
            assert_eq!(e.kind, ErrorKind::InvalidInput);
            assert!(e.message.contains("invisibles"), "{}", e.message);
        }
        // U+FEFF admis en tête seulement ; U+200D (emoji) et voisins admis.
        assert!(check_code("\u{FEFF}echo 1").is_ok());
        assert!(check_code("echo \u{FEFF}").is_err());
        assert!(check_code("echo '👨\u{200D}👩\u{200D}👧'").is_ok());
        assert!(!contains_refused_invisible(
            "é ‘’ — \u{200C} \u{200D} \u{2065} \u{206A} \u{2029} \u{00AD}"
        ));
    }

    #[test]
    fn check_code_limits() {
        assert!(check_code("print(1)").is_ok());
        assert_eq!(
            check_code("a\0b").unwrap_err().kind,
            ErrorKind::InvalidInput
        );
        assert!(check_code(&"x".repeat(MAX_CODE_BYTES)).is_ok());
        assert_eq!(
            check_code(&"x".repeat(MAX_CODE_BYTES + 1))
                .unwrap_err()
                .kind,
            ErrorKind::InvalidInput
        );
    }

    #[test]
    fn code_in_note_cases() {
        use RunLanguage::*;
        let note = "# Titre\n\n```python\nprint('a')\nprint('b')\n```\n\nTexte\n";
        assert!(code_in_note(note, Python, "print('a')\nprint('b')"));
        assert!(
            !code_in_note(note, Python, "print('a')\nprint('c')"),
            "un caractère"
        );
        assert!(
            !code_in_note(note, Python, "print('a')\nprint('b')\n"),
            "saut final"
        );
        assert!(!code_in_note(note, Python, "print('a')"), "partiel");
        assert!(
            !code_in_note(note, Bash, "print('a')\nprint('b')"),
            "mauvais langage"
        );
        for (alias, lang) in [
            ("ps1", Powershell),
            ("py", Python),
            ("cs", Csharp),
            ("sh", Bash),
            ("ts", Typescript),
            ("PY", Python),
        ] {
            let n = format!("```{alias} titre\nx = 1\n```");
            assert!(code_in_note(&n, lang, "x = 1"), "{alias}");
        }
        assert!(code_in_note("~~~bash\nls\n~~~\n", Bash, "ls"));
        assert!(
            !code_in_note("~~~bash\nls\n```\n", Bash, "ls"),
            "clôture d'un autre caractère : non fermé, saut final toléré seulement"
        );
        // Clôture de 4 : une ligne de 3 ne la ferme pas.
        let four = "````js\nconst s = `\n```\n`;\n````\n";
        assert!(code_in_note(four, Javascript, "const s = `\n```\n`;"));
        // Bloc dans une liste : indentation de la clôture retirée.
        let list = "- étape\n\n  ```powershell\n  Get-Date\n    indenté\n  ```\n";
        assert!(code_in_note(list, Powershell, "Get-Date\n  indenté"));
        let marker = "1. ```py\n   print(1)\n   ```\n";
        assert!(code_in_note(marker, Python, "print(1)"));
        // CRLF de part et d'autre.
        assert!(code_in_note("```py\r\na\r\nb\r\n```\r\n", Python, "a\nb"));
        assert!(code_in_note("```py\na\nb\n```", Python, "a\r\nb"));
        // Bloc non fermé : jusqu'à la fin.
        assert!(code_in_note("```py\na\nb", Python, "a\nb"));
        assert!(code_in_note("```py\na\nb\n", Python, "a\nb"));
        // Deux blocs identiques.
        assert!(code_in_note(
            "```py\nx\n```\n\n```py\nx\n```\n",
            Python,
            "x"
        ));
        // Second bloc seulement.
        assert!(code_in_note(
            "```js\nx\n```\n\n```py\ny\n```\n",
            Python,
            "y"
        ));
        // Bloc vide.
        assert!(code_in_note("```py\n```", Python, ""));
        // Citation : non reconnue.
        assert!(!code_in_note("> ```py\n> x\n> ```\n", Python, "x"));
        // Info avec accent grave : pas une clôture.
        assert!(!code_in_note("```py `x`\nx\n```", Python, "x"));
        // Texte hors bloc.
        assert!(!code_in_note("print(1)\n", Python, "print(1)"));
        // CommonMark : 4 espaces = code indenté, pas une clôture.
        assert!(!code_in_note("    ```py\n    x\n    ```\n", Python, "x"));
        assert!(code_in_note("   ```py\n   x\n   ```\n", Python, "x"));
        // Dans une liste : au plus 3 espaces de plus que le contenu de l'élément.
        assert!(!code_in_note(
            "- a\n\n      ```py\n      x\n      ```\n",
            Python,
            "x"
        ));
        assert!(code_in_note(
            "- a\n  - b\n\n    ```py\n    x\n    ```\n",
            Python,
            "x"
        ));
        assert!(!code_in_note(
            "- a\n\nfin de liste\n\n    ```py\n    x\n    ```\n",
            Python,
            "x"
        ));
        assert!(
            !code_in_note("-      ```py\n       x\n       ```\n", Python, "x"),
            "5 espaces après le marqueur : code indenté"
        );
        // Commentaire HTML : clôtures ignorées, bloc suivant reconnu.
        assert!(!code_in_note("<!--\n```py\nx\n```\n-->\n", Python, "x"));
        assert!(!code_in_note("<!-- ```py\nx\n``` -->\n", Python, "x"));
        assert!(code_in_note("<!-- note -->\n```py\nx\n```\n", Python, "x"));
        assert!(code_in_note(
            "<!--\n```py\n-->\n```py\nx\n```\n",
            Python,
            "x"
        ));
        // Clôture trop indentée (4 espaces de plus) : contenu.
        assert!(code_in_note("```py\na\n    ```\n```", Python, "a\n    ```"));
    }

    // ---------------------------------------------------------- interpréteurs

    #[test]
    fn powershell_prefers_pwsh() {
        let mut tc = FakeToolchain::windows();
        let i = resolve_interpreter(RunLanguage::Powershell, &tc).unwrap();
        assert_eq!(
            argv(&i),
            (
                p(r"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe"),
                strs(&[
                    "-NoLogo",
                    "-NoProfile",
                    "-ExecutionPolicy",
                    "Bypass",
                    "-File"
                ])
            )
        );
        tc.on_path("pwsh.exe", r"C:\PS7\pwsh.exe");
        let i = resolve_interpreter(RunLanguage::Powershell, &tc).unwrap();
        assert_eq!(
            argv(&i),
            (
                p(r"C:\PS7\pwsh.exe"),
                strs(&[
                    "-NoLogo",
                    "-NoProfile",
                    "-ExecutionPolicy",
                    "Bypass",
                    "-File"
                ])
            )
        );
        let e =
            resolve_interpreter(RunLanguage::Powershell, &FakeToolchain::default()).unwrap_err();
        assert_eq!(e.kind, ErrorKind::Unavailable);
    }

    #[test]
    fn python_detection() {
        let mut tc = FakeToolchain::windows();
        // Rien.
        let e = resolve_interpreter(RunLanguage::Python, &tc).unwrap_err();
        assert_eq!(e.kind, ErrorKind::Unavailable);
        assert!(e.message.starts_with(PY_ERR));
        // Faux Python du Store : présent dans le PATH, `--version` échoue.
        tc.on_path(
            "python.exe",
            r"C:\Users\u\AppData\Local\Microsoft\WindowsApps\python.exe",
        );
        assert!(
            resolve_interpreter(RunLanguage::Python, &tc)
                .unwrap_err()
                .message
                .starts_with(PY_ERR)
        );
        // python.exe réel.
        tc.on_path("python.exe", r"C:\Python312\python.exe").answer(
            r"C:\Python312\python.exe",
            "--version",
            "Python 3.12.4\n",
        );
        let i = resolve_interpreter(RunLanguage::Python, &tc).unwrap();
        assert_eq!(
            argv(&i),
            (p(r"C:\Python312\python.exe"), strs(&["-X", "utf8"]))
        );
        assert_eq!(i.display, "Python 3.12.4 (python.exe)");
        assert_eq!(i.env.get("PYTHONUTF8").map(String::as_str), Some("1"));
        assert_eq!(
            i.env.get("PYTHONIOENCODING").map(String::as_str),
            Some("utf-8")
        );
        // py.exe dont `-3 --version` échoue : python.exe.
        tc.on_path("py.exe", r"C:\Windows\py.exe");
        assert_eq!(
            resolve_interpreter(RunLanguage::Python, &tc).unwrap().exe,
            p(r"C:\Python312\python.exe")
        );
        // py.exe valide : prioritaire.
        tc.answer(r"C:\Windows\py.exe", "-3 --version", "Python 3.13.1");
        let i = resolve_interpreter(RunLanguage::Python, &tc).unwrap();
        assert_eq!(
            argv(&i),
            (p(r"C:\Windows\py.exe"), strs(&["-3", "-X", "utf8"]))
        );
        assert_eq!(i.display, "Python 3.13.1 (py.exe)");
    }

    #[test]
    fn javascript_and_typescript_detection() {
        let node = r"C:\node\node.exe";
        let mut tc = FakeToolchain::windows();
        assert!(
            resolve_interpreter(RunLanguage::Javascript, &tc)
                .unwrap_err()
                .message
                .starts_with("Node.js est introuvable")
        );
        assert_eq!(
            resolve_interpreter(RunLanguage::Typescript, &tc)
                .unwrap_err()
                .kind,
            ErrorKind::Unavailable
        );
        tc.on_path("node.exe", node);
        assert_eq!(
            argv(&resolve_interpreter(RunLanguage::Javascript, &tc).unwrap()),
            (p(node), vec![])
        );
        let ts =
            |tc: &FakeToolchain| resolve_interpreter(RunLanguage::Typescript, tc).map(|i| argv(&i));
        // Version illisible.
        assert!(
            ts(&tc)
                .unwrap_err()
                .message
                .contains("version trouvée : inconnue")
        );
        let cases: [(&str, Option<&[&str]>); 9] = [
            ("v20.11.1", None),
            ("v22.5.1", None),
            ("v22.6.0", Some(&["--experimental-strip-types"])),
            ("v22.10.0", Some(&["--experimental-strip-types"])),
            ("v22.17.1", Some(&["--experimental-strip-types"])),
            ("v22.18.0", Some(&[])),
            ("v23.3.0", Some(&["--experimental-strip-types"])),
            ("v23.6.0", Some(&[])),
            ("v24.1.0", Some(&[])),
        ];
        for (v, expected) in cases {
            tc.answer(node, "--version", &format!("{v}\r\n"));
            match expected {
                Some(flags) => assert_eq!(ts(&tc).unwrap(), (p(node), strs(flags)), "{v}"),
                None => {
                    let e = ts(&tc).unwrap_err();
                    assert_eq!(e.kind, ErrorKind::Unavailable);
                    assert_eq!(
                        e.message,
                        format!(
                            "TypeScript demande Node.js 22.18 ou plus récent (version trouvée : {v})."
                        )
                    );
                }
            }
        }
    }

    #[test]
    fn bash_detection() {
        let mut tc = FakeToolchain::windows();
        assert_eq!(
            resolve_interpreter(RunLanguage::Bash, &tc)
                .unwrap_err()
                .message,
            "Bash est introuvable : installez Git for Windows ou WSL."
        );
        // WSL présent sans distribution : absent.
        let wsl = r"C:\Windows\System32\wsl.exe";
        tc.files.insert(p(wsl));
        tc.answer(wsl, "-l -q", "\0\r\n");
        assert_eq!(
            resolve_interpreter(RunLanguage::Bash, &tc)
                .unwrap_err()
                .kind,
            ErrorKind::Unavailable
        );
        // WSL avec une distribution.
        tc.answer(wsl, "-l -q", "Ubuntu\r\n");
        let i = resolve_interpreter(RunLanguage::Bash, &tc).unwrap();
        assert_eq!(argv(&i), (p(wsl), strs(&["-e", "bash"])));
        assert!(i.wsl && !i.forward_slashes);
        // System32\bash.exe (lanceur WSL) jamais retenu, même trouvé par git.exe.
        tc.on_path("git.exe", r"C:\Windows\System32\cmd\git.exe");
        tc.files.insert(p(r"C:\Windows\System32\bin\bash.exe"));
        tc.files.insert(p(r"C:\Windows\System32\bash.exe"));
        assert!(resolve_interpreter(RunLanguage::Bash, &tc).unwrap().wsl);
        // Git Bash par git.exe (`<Git>\cmd\git.exe` → `<Git>\bin\bash.exe`).
        tc.on_path("git.exe", r"D:\Outils\Git\cmd\git.exe");
        tc.files.insert(p(r"D:\Outils\Git\bin\bash.exe"));
        let i = resolve_interpreter(RunLanguage::Bash, &tc).unwrap();
        assert_eq!(argv(&i), (p(r"D:\Outils\Git\bin\bash.exe"), vec![]));
        assert!(i.forward_slashes && !i.wsl);
        assert_eq!(i.display, "Git Bash");
        // Par le registre : prioritaire.
        tc.git = Some(p(r"C:\Program Files\Git"));
        tc.files.insert(p(r"C:\Program Files\Git\bin\bash.exe"));
        assert_eq!(
            resolve_interpreter(RunLanguage::Bash, &tc).unwrap().exe,
            p(r"C:\Program Files\Git\bin\bash.exe")
        );
    }

    #[test]
    fn csharp_detection() {
        let dotnet = r"C:\Program Files\dotnet\dotnet.exe";
        let mut tc = FakeToolchain::windows();
        let msg =
            "Le SDK .NET 10 est requis (`dotnet run fichier.cs`). Installez-le depuis dot.net.";
        assert_eq!(
            resolve_interpreter(RunLanguage::Csharp, &tc)
                .unwrap_err()
                .message,
            msg
        );
        tc.on_path("dotnet.exe", dotnet).answer(
            dotnet,
            "--list-sdks",
            "8.0.404 [C:\\Program Files\\dotnet\\sdk]\r\n",
        );
        assert_eq!(
            resolve_interpreter(RunLanguage::Csharp, &tc)
                .unwrap_err()
                .message,
            msg
        );
        tc.answer(
            dotnet,
            "--list-sdks",
            "8.0.404 [C:\\sdk]\r\n10.0.100 [C:\\sdk]\r\n",
        );
        assert_eq!(
            argv(&resolve_interpreter(RunLanguage::Csharp, &tc).unwrap()),
            (p(dotnet), strs(&["run", "--no-launch-profile", "--file"]))
        );
    }

    // --------------------------------------------------------------- lancement

    const HOST: &str = r"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe";

    fn host_tail(run: &str) -> Vec<String> {
        strs(&[
            HOST,
            "-NoLogo",
            "-NoProfile",
            "-ExecutionPolicy",
            "Bypass",
            "-NoExit",
            "-File",
            run,
        ])
    }

    #[test]
    fn launch_with_and_without_windows_terminal() {
        let run = r"C:\Users\u\AppData\Local\Temp\NoteApp-run\0f0f\run.ps1";
        let wt = p(r"C:\Users\u\AppData\Local\Microsoft\WindowsApps\wt.exe");
        for lang in RunLanguage::ALL {
            let spec = build_launch(lang, Path::new(HOST), Path::new(run), Some(&wt)).unwrap();
            let mut expected = strs(&[
                "-w",
                "0",
                "new-tab",
                "--title",
                &format!("NoteApp · {}", lang.label()),
            ]);
            expected.extend(host_tail(run));
            assert_eq!(
                spec,
                LaunchSpec {
                    program: wt.clone(),
                    args: expected,
                    cwd: p(r"C:\Users\u\AppData\Local\Temp\NoteApp-run\0f0f"),
                    new_console: false
                }
            );
            assert_eq!(spec.terminal(), RunTerminal::WindowsTerminal);

            let spec = build_launch(lang, Path::new(HOST), Path::new(run), None).unwrap();
            let mut tail = host_tail(run);
            tail.remove(0);
            assert_eq!(
                spec,
                LaunchSpec {
                    program: p(HOST),
                    args: tail,
                    cwd: p(r"C:\Users\u\AppData\Local\Temp\NoteApp-run\0f0f"),
                    new_console: true
                }
            );
            assert_eq!(spec.terminal(), RunTerminal::Console);
        }
    }

    #[test]
    fn temp_path_with_semicolon_falls_back_to_console() {
        let run = r"C:\Users\a;b\Temp\NoteApp-run\1\run.ps1";
        let spec = build_launch(
            RunLanguage::Python,
            Path::new(HOST),
            Path::new(run),
            Some(Path::new(r"C:\wt.exe")),
        )
        .unwrap();
        assert!(spec.new_console);
        assert_eq!(spec.program, p(HOST));
        assert!(!validate_wt_path(Path::new(run)));
        assert!(validate_wt_path(Path::new(
            r"C:\Users\Jean Dupont\Temp\run.ps1"
        )));
        let e = build_launch(
            RunLanguage::Python,
            Path::new(HOST),
            Path::new("C:\\a\"b\\run.ps1"),
            None,
        )
        .unwrap_err();
        assert_eq!(e.kind, ErrorKind::Unavailable);
    }

    // ------------------------------------------------------ fichiers temporaires

    #[test]
    fn snippet_encodings() {
        let ps = snippet_bytes(RunLanguage::Powershell, "Write-Host é\r\n");
        assert_eq!(&ps[..3], b"\xEF\xBB\xBF");
        assert_eq!(&ps[3..], "Write-Host é\n".as_bytes());
        let sh = snippet_bytes(RunLanguage::Bash, "echo a\r\necho b\rok\n");
        assert!(!sh.contains(&b'\r'));
        assert_eq!(sh, b"echo a\necho b\nok\n");
        for lang in [
            RunLanguage::Python,
            RunLanguage::Javascript,
            RunLanguage::Typescript,
            RunLanguage::Csharp,
        ] {
            let b = snippet_bytes(lang, "a\r\nb");
            assert_eq!(b, b"a\nb", "{lang:?}");
        }
        assert!(RUN_PS1.is_ascii());
        assert!(RUN_PS1.contains("job.json"));
        // Préparation (job.json, variables, dossier de la note) : arrêt net en cas d'échec.
        assert!(RUN_PS1.contains("Set-Location -LiteralPath $job.cwd -ErrorAction Stop"));
        assert!(RUN_PS1.contains("exit 1"));
        let prep_end = RUN_PS1.find("} catch {").unwrap();
        assert!(RUN_PS1.find("Set-Location").unwrap() < prep_end);
        assert!(RUN_PS1.find("& $job.exe @argv").unwrap() > prep_end);
        // WSL : wslpath par le chemin absolu de wsl.exe (job.exe), résultat vérifié.
        assert!(RUN_PS1.contains("& $job.exe -e wslpath -a -u $argv[-1]"));
        assert!(!RUN_PS1.contains("& wsl.exe"));
        assert!(RUN_PS1.contains("$LASTEXITCODE -ne 0"));
    }

    /// Dossier de note, code et titre piégés : rien sur la ligne de commande,
    /// tout dans `job.json` (relu à l'identique) et `snippet.*`.
    #[test]
    fn user_data_never_reaches_the_command_line() {
        let tmp = tempfile::tempdir().unwrap();
        let cwd = p("C:\\x\\a;b 'c' \u{2018}d\u{2019} \"e\" & %f% \u{e9}\\");
        let code = "\"; rm -rf; & calc";
        let tc = FakeToolchain::everything();
        let wt = tc.which("wt.exe").unwrap();
        for lang in RunLanguage::ALL {
            let interp = resolve_interpreter(lang, &tc).unwrap();
            let dir = tmp.path().join(lang.id());
            let run = write_job(&dir, lang, &interp, code, &cwd).unwrap();
            for spec in [
                build_launch(lang, Path::new(HOST), &run, Some(&wt)).unwrap(),
                build_launch(lang, Path::new(HOST), &run, None).unwrap(),
            ] {
                let all: Vec<String> = std::iter::once(spec.program.to_string_lossy().into_owned())
                    .chain(spec.args.iter().cloned())
                    .collect();
                for arg in &all {
                    for bad in [
                        "rm -rf",
                        "calc",
                        "a;b",
                        "'c'",
                        "\u{2018}d",
                        "\"e\"",
                        "%f%",
                        "\u{e9}",
                        "x\\a",
                    ] {
                        assert!(!arg.contains(bad), "{lang:?} : {bad:?} dans {arg:?}");
                    }
                }
                assert_eq!(spec.cwd, dir);
            }
            let job: Job =
                serde_json::from_slice(&fs::read(dir.join("job.json")).unwrap()).unwrap();
            assert_eq!(job.cwd, cwd.to_string_lossy());
            assert_eq!(job.exe, interp.exe.to_string_lossy());
            assert_eq!(job.title, lang.title());
            let snippet = dir.join(format!("snippet.{}", lang.extension()));
            let mut expected_last = snippet.to_string_lossy().into_owned();
            if lang == RunLanguage::Bash {
                expected_last = expected_last.replace('\\', "/");
            }
            assert_eq!(job.args.last(), Some(&expected_last));
            assert_eq!(job.args[..job.args.len() - 1], interp.args[..]);
            let written = fs::read(&snippet).unwrap();
            assert!(String::from_utf8_lossy(&written).ends_with(code));
            assert_eq!(fs::read_to_string(&run).unwrap(), RUN_PS1);
            assert!(
                !fs::read(dir.join("job.json"))
                    .unwrap()
                    .starts_with(b"\xEF\xBB\xBF")
            );
        }
    }

    #[test]
    fn purge_old_removes_only_old_directories() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let (a, b) = (Uuid::new_v4().to_string(), Uuid::new_v4().to_string());
        fs::create_dir_all(root.join(&a)).unwrap();
        fs::write(root.join(&a).join("run.ps1"), "x").unwrap();
        fs::create_dir_all(root.join(&b)).unwrap();
        fs::create_dir_all(root.join("pas-un-uuid")).unwrap();
        fs::write(root.join("fichier.txt"), "x").unwrap();
        let now = SystemTime::now();
        purge_old(root, now + Duration::from_secs(60 * 60));
        assert!(
            root.join(&a).is_dir() && root.join(&b).is_dir(),
            "moins de 24 h : gardés"
        );
        purge_old(root, now + Duration::from_secs(25 * 60 * 60));
        assert!(
            !root.join(&a).exists() && !root.join(&b).exists(),
            "plus de 24 h : supprimés"
        );
        assert!(
            root.join("pas-un-uuid").is_dir(),
            "nom autre qu'un UUID : jamais supprimé"
        );
        assert!(
            root.join("fichier.txt").is_file(),
            "fichiers isolés ignorés"
        );
        // Racine qui est un fichier : rien.
        purge_old(
            &root.join("fichier.txt"),
            now + Duration::from_secs(25 * 60 * 60),
        );
        assert!(root.join("fichier.txt").is_file());
        // Dossier absent : sans erreur.
        purge_old(&root.join("absent"), now);
    }

    /// Racine ou sous-dossier lien symbolique : jamais suivi ni vidé. (Créer
    /// un lien demande le mode développeur ou des droits : test sauté sinon.)
    #[cfg(windows)]
    #[test]
    fn purge_old_never_follows_links() {
        let tmp = tempfile::tempdir().unwrap();
        let target = tmp.path().join("cible");
        let victim = target.join(Uuid::new_v4().to_string());
        fs::create_dir_all(&victim).unwrap();
        fs::write(victim.join("precieux.txt"), "x").unwrap();
        let link_root = tmp.path().join("NoteApp-run");
        if std::os::windows::fs::symlink_dir(&target, &link_root).is_err() {
            eprintln!("liens symboliques non autorisés : test sauté");
            return;
        }
        assert!(!is_plain_dir(&link_root));
        let later = SystemTime::now() + Duration::from_secs(25 * 60 * 60);
        purge_old(&link_root, later);
        assert!(
            victim.join("precieux.txt").is_file(),
            "racine-lien : rien supprimé"
        );
        // Sous-dossier lien au nom d'UUID dans une vraie racine.
        let root = tmp.path().join("racine");
        fs::create_dir_all(&root).unwrap();
        let link = root.join(Uuid::new_v4().to_string());
        std::os::windows::fs::symlink_dir(&target, &link).unwrap();
        purge_old(&root, later);
        assert!(
            victim.join("precieux.txt").is_file(),
            "sous-dossier lien : rien supprimé"
        );
    }

    #[test]
    fn quoting_follows_msvc_rules() {
        assert_eq!(quote_arg("-NoLogo"), "-NoLogo");
        assert_eq!(quote_arg(""), r#""""#);
        assert_eq!(
            quote_arg(r"C:\Users\Jean Dupont\run.ps1"),
            r#""C:\Users\Jean Dupont\run.ps1""#
        );
        assert_eq!(quote_arg(r#"a"b"#), r#""a\"b""#);
        assert_eq!(quote_arg(r"a b\"), r#""a b\\""#);
        assert_eq!(quote_arg(r#"a\"b"#), r#""a\\\"b""#);
        assert_eq!(quote_arg(r"C:\a\b"), r"C:\a\b");
        assert_eq!(
            command_line(Path::new(HOST), &strs(&["-File", r"C:\T\Jean D\run.ps1"])),
            format!(r#""{HOST}" -File "C:\T\Jean D\run.ps1""#)
        );
    }

    #[test]
    fn probe_output_decoding() {
        assert_eq!(decode_output(b"Python 3.13.1\r\n"), "Python 3.13.1\r\n");
        let utf16: Vec<u8> = "\u{feff}Ubuntu\r\n"
            .encode_utf16()
            .flat_map(u16::to_le_bytes)
            .collect();
        assert_eq!(decode_output(&utf16), "Ubuntu\r\n");
        assert_eq!(decode_output(b""), "");
    }

    #[test]
    fn file_launcher_records_spec_and_snippet() {
        let tmp = tempfile::tempdir().unwrap();
        let tc = FakeToolchain::everything();
        let interp = resolve_interpreter(RunLanguage::Powershell, &tc).unwrap();
        let run = write_job(
            &tmp.path().join("job"),
            RunLanguage::Powershell,
            &interp,
            "Get-Date",
            Path::new(r"C:\n"),
        )
        .unwrap();
        let spec = build_launch(RunLanguage::Powershell, Path::new(HOST), &run, None).unwrap();
        let out = tmp.path().join("launch.jsonl");
        let l = super::testing::FileLauncher::new(out.clone());
        l.spawn(&spec).unwrap();
        l.spawn(&spec).unwrap();
        let text = fs::read_to_string(&out).unwrap();
        assert_eq!(text.lines().count(), 2);
        let v: serde_json::Value = serde_json::from_str(text.lines().next().unwrap()).unwrap();
        assert_eq!(v["snippet"], "Get-Date");
        assert_eq!(v["spec"]["newConsole"], true);
    }

    // --------------------------------------------------------------- journal

    fn entry(code: &str) -> LogEntry {
        LogEntry {
            at: "2026-12-03T10:00:00+01:00".into(),
            workspace_id: Uuid::nil(),
            page_id: Uuid::nil(),
            language: RunLanguage::Python,
            interpreter: Some(r"C:\Windows\py.exe".into()),
            terminal: Some(RunTerminal::WindowsTerminal),
            code_bytes: code.len(),
            code_hash: code_hash(code),
            ok: true,
            error: None,
        }
    }

    #[test]
    fn log_lines_without_code_and_rotation() {
        let tmp = tempfile::tempdir().unwrap();
        let log = tmp.path().join("data").join(LOG_FILE);
        let code = "print('secret-du-code')";
        append_log(&log, &entry(code)).unwrap();
        let text = fs::read_to_string(&log).unwrap();
        assert_eq!(text.lines().count(), 1);
        assert!(!text.contains("secret-du-code"));
        let v: serde_json::Value = serde_json::from_str(text.lines().next().unwrap()).unwrap();
        assert_eq!(v["language"], "python");
        assert_eq!(v["terminal"], "windowsTerminal");
        assert_eq!(v["codeBytes"], code.len());
        assert_eq!(v["codeHash"].as_str().unwrap().len(), 16);
        assert_eq!(v["ok"], true);
        assert!(v["error"].is_null());
        // Rotation : au-delà du plafond, l'ancien journal devient run-log.1.jsonl.
        let line_len = fs::metadata(&log).unwrap().len();
        append_log_with_limit(&log, &entry(code), line_len * 2).unwrap();
        assert_eq!(fs::read_to_string(&log).unwrap().lines().count(), 2);
        append_log_with_limit(&log, &entry(code), line_len * 2).unwrap();
        assert_eq!(fs::read_to_string(&log).unwrap().lines().count(), 1);
        let old = tmp.path().join("data").join(LOG_FILE_OLD);
        assert_eq!(fs::read_to_string(&old).unwrap().lines().count(), 2);
        // Deuxième rotation : l'ancien est écrasé.
        append_log_with_limit(&log, &entry(code), 1).unwrap();
        assert_eq!(fs::read_to_string(&old).unwrap().lines().count(), 1);
        assert_eq!(code_hash(code), code_hash(code));
        assert_ne!(code_hash(code), code_hash("print(1)"));
    }

    // -------------------------------------------------------------- exécution

    fn runner(tc: FakeToolchain, launcher: Arc<RecordingLauncher>, root: &Path) -> Runner {
        Runner::new(
            Arc::new(tc),
            launcher,
            root.join("run"),
            root.join("data").join(LOG_FILE),
        )
    }

    fn request<'a>(lang: RunLanguage, code: &'a str, cwd: &'a Path) -> RunRequest<'a> {
        RunRequest {
            workspace_id: Uuid::nil(),
            page_id: Uuid::nil(),
            language: lang,
            code,
            cwd,
        }
    }

    #[test]
    fn execute_launches_once_and_logs() {
        let tmp = tempfile::tempdir().unwrap();
        let launcher = Arc::new(RecordingLauncher::default());
        let r = runner(FakeToolchain::everything(), launcher.clone(), tmp.path());
        let report = r
            .execute(&request(RunLanguage::Python, "print(1)", tmp.path()))
            .unwrap();
        assert_eq!(
            report,
            RunReport {
                terminal: RunTerminal::WindowsTerminal,
                interpreter: "Python 3.13.1 (py.exe)".into()
            }
        );
        let calls = launcher.calls();
        assert_eq!(calls.len(), 1);
        assert!(calls[0].cwd.starts_with(tmp.path().join("run")));
        assert!(calls[0].cwd.join("snippet.py").is_file());
        let log = fs::read_to_string(tmp.path().join("data").join(LOG_FILE)).unwrap();
        let v: serde_json::Value = serde_json::from_str(log.trim()).unwrap();
        assert_eq!(v["ok"], true);
        assert_eq!(v["interpreter"], r"C:\Windows\py.exe");
    }

    #[test]
    fn execute_refuses_a_missing_note_folder() {
        let tmp = tempfile::tempdir().unwrap();
        let launcher = Arc::new(RecordingLauncher::default());
        let r = runner(FakeToolchain::everything(), launcher.clone(), tmp.path());
        let e = r
            .execute(&request(
                RunLanguage::Python,
                "print(1)",
                &tmp.path().join("disparu"),
            ))
            .unwrap_err();
        assert_eq!(e.kind, ErrorKind::NotFound);
        assert!(launcher.calls().is_empty());
        assert!(!tmp.path().join("run").exists());
    }

    #[test]
    fn execute_refuses_a_linked_temp_root() {
        let tmp = tempfile::tempdir().unwrap();
        let launcher = Arc::new(RecordingLauncher::default());
        let mut r = runner(FakeToolchain::everything(), launcher.clone(), tmp.path());
        // Racine temporaire qui est un fichier : refus.
        fs::write(tmp.path().join("fichier"), "x").unwrap();
        r.temp_root = tmp.path().join("fichier");
        assert!(
            r.execute(&request(RunLanguage::Python, "print(1)", tmp.path()))
                .is_err()
        );
        assert!(launcher.calls().is_empty());
    }

    #[test]
    fn log_refusal_records_size_and_hash_only() {
        let tmp = tempfile::tempdir().unwrap();
        let r = runner(
            FakeToolchain::everything(),
            Arc::new(RecordingLauncher::default()),
            tmp.path(),
        );
        let err = AppError::new(ErrorKind::InvalidInput, "refus");
        r.log_refusal(
            Uuid::nil(),
            Uuid::nil(),
            RunLanguage::Bash,
            "rm -rf secret",
            &err,
        );
        let text = fs::read_to_string(tmp.path().join("data").join(LOG_FILE)).unwrap();
        assert!(!text.contains("secret"));
        let v: serde_json::Value = serde_json::from_str(text.trim()).unwrap();
        assert_eq!(
            (v["ok"].clone(), v["error"].clone(), v["language"].clone()),
            (
                serde_json::json!(false),
                serde_json::json!("refus"),
                serde_json::json!("bash")
            )
        );
        assert_eq!(v["codeBytes"], "rm -rf secret".len());
        assert_eq!(v["codeHash"], code_hash("rm -rf secret"));
        assert!(v["interpreter"].is_null() && v["terminal"].is_null());
    }

    /// Écritures simultanées avec rotations : aucune ligne perdue ni mêlée.
    #[test]
    fn concurrent_log_writes_are_serialized() {
        let tmp = tempfile::tempdir().unwrap();
        let mut r = runner(
            FakeToolchain::everything(),
            Arc::new(RecordingLauncher::default()),
            tmp.path(),
        );
        r.log_max_bytes = 4096;
        let r = Arc::new(r);
        let threads: Vec<_> = (0..8)
            .map(|t| {
                let r = Arc::clone(&r);
                std::thread::spawn(move || {
                    for i in 0..40 {
                        let err = AppError::new(ErrorKind::InvalidInput, format!("t{t} i{i}"));
                        r.log_refusal(Uuid::nil(), Uuid::nil(), RunLanguage::Python, "x", &err);
                    }
                })
            })
            .collect();
        for t in threads {
            t.join().unwrap();
        }
        for name in [LOG_FILE, LOG_FILE_OLD] {
            let text = fs::read_to_string(tmp.path().join("data").join(name)).unwrap();
            for line in text.lines() {
                let v: serde_json::Value =
                    serde_json::from_str(line).unwrap_or_else(|e| panic!("{name} : {e} : {line}"));
                assert_eq!(v["ok"], false);
            }
        }
        let current = fs::metadata(tmp.path().join("data").join(LOG_FILE))
            .unwrap()
            .len();
        assert!(current <= 4096 + 512, "{current}");
    }

    #[test]
    fn execute_falls_back_to_console_when_wt_fails() {
        let tmp = tempfile::tempdir().unwrap();
        let launcher = Arc::new(RecordingLauncher {
            fail_wt: true,
            ..Default::default()
        });
        let r = runner(FakeToolchain::everything(), launcher.clone(), tmp.path());
        let report = r
            .execute(&request(RunLanguage::Bash, "ls", tmp.path()))
            .unwrap();
        assert_eq!(report.terminal, RunTerminal::Console);
        assert_eq!(launcher.calls().len(), 1);
        assert!(launcher.calls()[0].new_console);
    }

    #[test]
    fn execute_reports_missing_interpreter_and_launch_failure() {
        let tmp = tempfile::tempdir().unwrap();
        let launcher = Arc::new(RecordingLauncher::default());
        let r = runner(FakeToolchain::windows(), launcher.clone(), tmp.path());
        let e = r
            .execute(&request(RunLanguage::Python, "print(1)", tmp.path()))
            .unwrap_err();
        assert_eq!(e.kind, ErrorKind::Unavailable);
        assert!(launcher.calls().is_empty());
        assert!(
            !tmp.path().join("run").exists(),
            "rien d'écrit sans interpréteur"
        );

        let failing = Arc::new(RecordingLauncher {
            fail_all: true,
            ..Default::default()
        });
        let r = runner(FakeToolchain::everything(), failing, tmp.path());
        let e = r
            .execute(&request(RunLanguage::Javascript, "1", tmp.path()))
            .unwrap_err();
        assert_eq!(e.kind, ErrorKind::Unavailable);
        assert!(e.message.starts_with("Lancement du terminal impossible"));

        let log = fs::read_to_string(tmp.path().join("data").join(LOG_FILE)).unwrap();
        let lines: Vec<serde_json::Value> = log
            .lines()
            .map(|l| serde_json::from_str(l).unwrap())
            .collect();
        assert_eq!(lines.len(), 2);
        assert_eq!(lines[0]["ok"], false);
        assert!(lines[0]["interpreter"].is_null());
        assert!(lines[0]["error"].as_str().unwrap().starts_with(PY_ERR));
        assert_eq!(lines[1]["ok"], false);
        assert_eq!(lines[1]["terminal"], "console");
    }
}
