# Contribuer à Note

Merci de votre intérêt ! Ce guide explique comment compiler, tester et
proposer une modification. Le code, les commentaires, la documentation et les
messages de commit sont **en français**.

## Prérequis

- Windows 10 ou 11 (x64) : l'application ne vise que Windows (Job Object,
  WebView2) ;
- [Rust](https://rustup.rs) ≥ 1.90 (la CI utilise 1.94.1), avec `rustfmt` et
  `clippy` ;
- [Node.js](https://nodejs.org) ≥ 22 ;
- Visual Studio Build Tools (charge « Développement Desktop en C++ ») et
  WebView2 (déjà présent sur Windows 11) : voir les
  [prérequis Tauri](https://tauri.app/start/prerequisites/).

## Compiler et lancer

```sh
npm ci --prefix ui                     # une fois
cd ui && npm run tauri dev             # Vite + application, rechargement à chaud
```

Installateurs locaux (NSIS + MSI) : `node build-installer.mjs --version X.Y.Z`
(non signés ; la publication officielle passe par la CI).

Architecture, stockage et règles du dépôt : [CLAUDE.md](CLAUDE.md) et
[src-tauri/README.md](src-tauri/README.md).

## Tester

Avant d'ouvrir une PR, les mêmes vérifications que la CI :

```sh
cargo fmt --all --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace

cd ui
npm run check                          # svelte-check, avertissements = erreurs
npx vitest run --maxWorkers=2
```

Audit des dépendances (facultatif en local) : `cargo deny check`
([cargo-deny](https://github.com/EmbarkStudios/cargo-deny), règles dans
`deny.toml`) et `npm audit --omit=dev` dans `ui/`.

### Bindings TypeScript

`bindings/bindings.ts` est **généré** par tauri-specta : ne l'éditez jamais à
la main. Après tout changement d'une commande ou d'un DTO :

```sh
cargo run -p note-app --features export-bindings --bin export-bindings
```

puis committez le fichier régénéré (le test `bindings_are_up_to_date` échoue
sinon).

### Assistant IA : jamais d'appel réel

Aucun test ne doit lancer le vrai `claude.exe` ni utiliser une clé. Utilisez
`ScriptedBackend` (scénarios de `src-tauri/src/ai/testing.rs`) ou le faux CLI
`src-tauri/src/bin/fake-claude.rs` (feature `test-hooks`, variable
`NOTEAPP_CLAUDE_PATH`). La feature `test-hooks` n'est **jamais** activée dans
un binaire livré.

### E2E (vrai binaire, WebView2 pilotée par CDP)

```sh
node src-tauri/e2e/run-e2e.mjs         # backend par l'IPC
node src-tauri/e2e/run-ui-e2e.mjs      # interface ; --skip-build, --keep, --shots <dossier>
node src-tauri/e2e/guard-selftest.mjs  # auto-test de la mise de côté de la config
```

Attention : les E2E **mettent de côté puis restaurent** votre configuration
(`%APPDATA%` et `%LOCALAPPDATA%\com.noteapp.desktop`), utilisent le
presse-papiers et exigent qu'aucune instance de Note ne tourne. Fermez Note
avant de les lancer. La CI les exécute sur `main` et à la demande.

## Proposer une modification

1. Pour un changement important, ouvrez d'abord une issue pour en discuter.
2. Créez une **branche courte** depuis `main` (`feat/…`, `fix/…`, `docs/…`).
3. Faites des commits petits et cohérents, au format
   [Conventional Commits](https://www.conventionalcommits.org/fr/), **en
   français**, comme l'historique :

   ```
   feat: recherche dans les commentaires
   fix(editeur): curseur perdu après un collage formaté
   docs: captures du README
   chore: mise à jour de tauri
   ```

   Types courants : `feat` (nouveauté), `fix` (correction), `perf`, `refactor`,
   `docs`, `test`, `style`, `chore`, `ci`, `build`. Un changement incompatible
   se signale par `!` (`feat!: …`) ou un pied `BREAKING CHANGE: …`.
   Ces messages alimentent le CHANGELOG et le numéro de version (release-please) :
   `feat` ⇒ version mineure, `fix` ⇒ correctif.
4. Ouvrez une **pull request vers `main`** en remplissant le modèle ; la CI
   doit passer. Les PR sont fusionnées après relecture.

## Versions et publication

Vous n'avez rien à faire : release-please tient à jour une PR « chore: version
x.y.z ». Sa fusion par le mainteneur crée le tag et la release, puis la CI
construit, signe et publie les installateurs.
