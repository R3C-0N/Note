//! Build Tauri. Sous Windows (MSVC), le manifeste d'application (Common
//! Controls v6, exigé par la boîte de dialogue de dossier) est embarqué par
//! l'éditeur de liens dans **tous** les binaires du paquet, tests compris :
//! sinon les binaires de test qui lient tauri échouent au chargement
//! (`STATUS_ENTRYPOINT_NOT_FOUND`). tauri-build ne le fait que pour l'exécutable.

fn main() {
    let windows_msvc = std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows")
        && std::env::var("CARGO_CFG_TARGET_ENV").as_deref() == Ok("msvc");
    let mut windows = tauri_build::WindowsAttributes::new();
    if windows_msvc {
        windows = tauri_build::WindowsAttributes::new_without_app_manifest();
        let manifest =
            std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("windows-app-manifest.xml");
        println!("cargo:rerun-if-changed={}", manifest.display());
        println!("cargo:rustc-link-arg=/MANIFEST:EMBED");
        println!("cargo:rustc-link-arg=/MANIFESTINPUT:{}", manifest.display());
        println!("cargo:rustc-link-arg=/WX");
    }
    tauri_build::try_build(tauri_build::Attributes::new().windows_attributes(windows))
        .expect("tauri-build");
}
