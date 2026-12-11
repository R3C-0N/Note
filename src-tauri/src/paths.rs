//! Validation et normalisation des chemins de workspace reçus du front.
//!
//! Un workspace est un dossier dans lequel l'app écrit (`.note/`) et qu'elle
//! scanne récursivement : on refuse donc les chemins vides ou relatifs, les
//! racines de volume (`C:\`, `\\serveur\partage`), les dossiers système et le
//! dossier profil lui-même. Les chemins sont stockés et affichés sans le
//! préfixe `\\?\` que `canonicalize` ajoute sous Windows.

use std::path::{Component, Path, PathBuf};

use crate::error::{AppError, AppResult, ErrorKind};

fn invalid(message: impl Into<String>) -> AppError {
    AppError::new(ErrorKind::InvalidPath, message)
}

/// Retire le préfixe verbatim (`\\?\C:\x` → `C:\x`, `\\?\UNC\s\p` → `\\s\p`).
pub fn strip_verbatim(p: &Path) -> PathBuf {
    let s = p.to_string_lossy();
    if let Some(rest) = s.strip_prefix(r"\\?\UNC\") {
        PathBuf::from(format!(r"\\{rest}"))
    } else if let Some(rest) = s.strip_prefix(r"\\?\") {
        PathBuf::from(rest)
    } else {
        p.to_path_buf()
    }
}

/// Clé de comparaison : chemin canonique si possible, sans préfixe verbatim,
/// séparateurs `\`, sans `\` final, en minuscules (systèmes de fichiers
/// Windows insensibles à la casse).
pub fn path_key(p: &Path) -> String {
    let canon = std::fs::canonicalize(p)
        .map(|c| strip_verbatim(&c))
        .unwrap_or_else(|_| strip_verbatim(p));
    canon
        .to_string_lossy()
        .replace('/', "\\")
        .trim_end_matches('\\')
        .to_lowercase()
}

/// `inner` est `outer` ou se trouve dessous (par composants).
pub fn is_within(inner: &Path, outer: &Path) -> bool {
    let (i, o) = (path_key(inner), path_key(outer));
    !o.is_empty() && (i == o || i.starts_with(&format!("{o}\\")))
}

/// Chemin absolu normalisé. `must_exist` : le dossier doit exister (sinon
/// `workspaceMissing`) ; sinon le plus proche ancêtre existant est canonisé et
/// le reste ajouté tel quel (sans `..`).
pub fn normalize(raw: &str, must_exist: bool) -> AppResult<PathBuf> {
    let raw = raw.trim();
    if raw.is_empty() {
        return Err(invalid("chemin vide"));
    }
    let path = Path::new(raw);
    if !path.is_absolute() {
        return Err(invalid(format!("chemin non absolu : {raw}")));
    }
    if path.components().any(|c| matches!(c, Component::ParentDir)) {
        return Err(invalid(format!("chemin avec `..` refusé : {raw}")));
    }
    if path.exists() {
        let canon = std::fs::canonicalize(path).map_err(|e| invalid(format!("{raw} : {e}")))?;
        return Ok(strip_verbatim(&canon));
    }
    if must_exist {
        return Err(AppError::new(
            ErrorKind::WorkspaceMissing,
            format!("dossier introuvable : {raw}"),
        ));
    }
    let mut existing = path;
    let mut rest = Vec::new();
    while !existing.exists() {
        match (existing.parent(), existing.file_name()) {
            (Some(parent), Some(name)) => {
                rest.push(name.to_os_string());
                existing = parent;
            }
            _ => return Err(invalid(format!("volume introuvable : {raw}"))),
        }
    }
    let mut out = strip_verbatim(
        &std::fs::canonicalize(existing).map_err(|e| invalid(format!("{raw} : {e}")))?,
    );
    for name in rest.into_iter().rev() {
        out.push(name);
    }
    Ok(out)
}

/// Dossiers système présents à la racine des volumes Windows (minuscules).
const VOLUME_SYSTEM_DIRS: &[&str] = &["$recycle.bin", "system volume information", "recovery"];

/// Dossiers interdits comme workspace.
#[derive(Debug, Clone, Default)]
pub struct PathPolicy {
    /// Interdits, ainsi que tout leur contenu.
    forbidden_trees: Vec<PathBuf>,
    /// Interdits eux-mêmes (leurs sous-dossiers restent permis).
    forbidden_exact: Vec<PathBuf>,
    /// Exceptions dans un arbre interdit (dossier temporaire, sous AppData).
    allowed_trees: Vec<PathBuf>,
}

impl PathPolicy {
    /// Politique de la machine : Windows, Program Files*, ProgramData,
    /// `%USERPROFILE%\AppData` (sauf le dossier temporaire), le profil lui-même.
    pub fn from_env() -> Self {
        let var = |k: &str| {
            std::env::var_os(k)
                .filter(|v| !v.is_empty())
                .map(PathBuf::from)
        };
        let mut forbidden_trees: Vec<PathBuf> = [
            "SystemRoot",
            "windir",
            "ProgramFiles",
            "ProgramFiles(x86)",
            "ProgramW6432",
            "ProgramData",
        ]
        .iter()
        .filter_map(|k| var(k))
        .collect();
        forbidden_trees.extend(["APPDATA", "LOCALAPPDATA"].iter().filter_map(|k| var(k)));
        let mut forbidden_exact = Vec::new();
        if let Some(profile) = var("USERPROFILE").or_else(|| var("HOME")) {
            forbidden_trees.push(profile.join("AppData"));
            // Le profil et ses ancêtres (`C:\Users`) ; la racine est refusée à part.
            forbidden_exact.extend(
                profile
                    .ancestors()
                    .filter(|a| a.parent().is_some())
                    .map(Path::to_path_buf),
            );
        }
        Self {
            forbidden_trees,
            forbidden_exact,
            allowed_trees: vec![std::env::temp_dir()],
        }
    }

    /// Vérifie un chemin déjà normalisé.
    pub fn check(&self, p: &Path) -> AppResult<()> {
        if p.parent().is_none() {
            return Err(invalid(format!(
                "racine de volume refusée : {}",
                p.display()
            )));
        }
        // Dossiers système à la racine de tout volume (et leur contenu).
        if let Some(Component::Normal(first)) =
            p.components().find(|c| matches!(c, Component::Normal(_)))
        {
            let first = first.to_string_lossy().to_lowercase();
            if VOLUME_SYSTEM_DIRS.contains(&first.as_str()) {
                return Err(invalid(format!("dossier système refusé : {}", p.display())));
            }
        }
        if self
            .forbidden_exact
            .iter()
            .any(|f| path_key(f) == path_key(p))
        {
            return Err(invalid(format!(
                "dossier profil refusé (choisir un sous-dossier) : {}",
                p.display()
            )));
        }
        let allowed = self.allowed_trees.iter().any(|a| is_within(p, a));
        if !allowed && let Some(f) = self.forbidden_trees.iter().find(|f| is_within(p, f)) {
            return Err(invalid(format!(
                "dossier système refusé : {} (sous {})",
                p.display(),
                f.display()
            )));
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalize_rejects_bad_input() {
        assert_eq!(
            normalize("", false).unwrap_err().kind,
            ErrorKind::InvalidPath
        );
        assert_eq!(
            normalize("   ", false).unwrap_err().kind,
            ErrorKind::InvalidPath
        );
        assert_eq!(
            normalize("relatif/dossier", false).unwrap_err().kind,
            ErrorKind::InvalidPath
        );
        let tmp = tempfile::tempdir().unwrap();
        let dotdot = format!("{}\\a\\..\\b", tmp.path().display());
        assert_eq!(
            normalize(&dotdot, false).unwrap_err().kind,
            ErrorKind::InvalidPath
        );
        let missing = tmp.path().join("x");
        assert_eq!(
            normalize(&missing.to_string_lossy(), true)
                .unwrap_err()
                .kind,
            ErrorKind::WorkspaceMissing
        );
    }

    #[test]
    fn normalize_strips_verbatim_and_keeps_missing_tail() {
        let tmp = tempfile::tempdir().unwrap();
        let p = normalize(&tmp.path().join("a").join("b").to_string_lossy(), false).unwrap();
        assert!(!p.to_string_lossy().starts_with(r"\\?\"), "{}", p.display());
        assert!(p.ends_with("a/b") || p.ends_with(r"a\b"), "{}", p.display());
        let q = normalize(&tmp.path().to_string_lossy(), true).unwrap();
        assert!(!q.to_string_lossy().starts_with(r"\\?\"));
        assert_eq!(
            strip_verbatim(Path::new(r"\\?\UNC\srv\share\x")),
            PathBuf::from(r"\\srv\share\x")
        );
    }

    #[cfg(windows)]
    #[test]
    fn policy_rejects_roots_and_system_folders() {
        let policy = PathPolicy::from_env();
        for p in [r"C:\", r"\\srv\share\"] {
            assert_eq!(
                policy.check(Path::new(p)).unwrap_err().kind,
                ErrorKind::InvalidPath,
                "{p}"
            );
        }
        let windir = std::env::var("SystemRoot").unwrap();
        assert!(policy.check(Path::new(&windir)).is_err());
        assert!(
            policy
                .check(&Path::new(&windir).join("Temp").join("ws"))
                .is_err()
        );
        if let Ok(pf) = std::env::var("ProgramFiles") {
            assert!(policy.check(&Path::new(&pf).join("Notes")).is_err());
        }
        let profile = PathBuf::from(std::env::var("USERPROFILE").unwrap());
        assert!(policy.check(&profile).is_err(), "profil lui-même");
        assert!(
            policy.check(profile.parent().unwrap()).is_err(),
            r"C:\Users (ancêtre du profil)"
        );
        for p in [
            r"C:\$Recycle.Bin",
            r"C:\$Recycle.Bin\S-1\x",
            r"D:\System Volume Information",
            r"C:\Recovery\ws",
        ] {
            assert_eq!(
                policy.check(Path::new(p)).unwrap_err().kind,
                ErrorKind::InvalidPath,
                "{p}"
            );
        }
        assert!(
            policy.check(Path::new(r"D:\Notes\Recovery")).is_ok(),
            "seulement à la racine"
        );
        assert!(
            policy
                .check(&profile.join("AppData").join("Roaming").join("x"))
                .is_err()
        );
        assert!(
            policy
                .check(&profile.join("Documents").join("Notes"))
                .is_ok()
        );
        // Le dossier temporaire (sous AppData\Local) reste permis.
        assert!(policy.check(&std::env::temp_dir().join("ws")).is_ok());
    }
}
