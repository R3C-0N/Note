//! Régénère le contrat TypeScript : `cargo run -p note-app --features export-bindings --bin export-bindings [chemin]`.
//! Par défaut : `note-rs/bindings/bindings.ts`.

fn main() {
    let path = std::env::args_os()
        .nth(1)
        .map(std::path::PathBuf::from)
        .unwrap_or_else(note_app_lib::default_bindings_path);
    match note_app_lib::export_bindings(&path) {
        Ok(()) => println!("bindings écrits : {}", path.display()),
        Err(e) => {
            eprintln!("échec de l'export des bindings : {e}");
            std::process::exit(1);
        }
    }
}
