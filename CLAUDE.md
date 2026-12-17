# CLAUDE.md

Guide pour Claude Code dans ce dépôt. Référence détaillée (décisions, commandes,
sécurité, E2E) : `src-tauri/README.md` ; décisions de conception :
`docs/decisions-*.md`.

## Projet

Note : application de prise de notes pour Windows, **Tauri 2** (Rust) + front
**Svelte 5** / Vite / TypeScript, éditeur **CodeMirror 6**. Identifiant
`com.noteapp.desktop`. Rust ≥ 1.90 pour `src-tauri` (1.88 pour le reste),
Node ≥ 22. Tout le code, les commentaires et la doc sont en français.

## Commandes (depuis la racine sauf mention)

```sh
npm ci --prefix ui                               # une fois

# Développement
cd ui && npm run tauri dev                       # Vite (5173) + app, rechargement à chaud

# Tests backend
cargo test --workspace                           # dont IPC simulé et bindings_are_up_to_date
cargo test -p note-core                          # une crate
cargo clippy --workspace --all-targets

# Tests front (dans ui/)
npm run check                                    # svelte-check, avertissements = erreurs
npx vitest run --maxWorkers=2

# Bindings TypeScript (après tout changement de commande ou de DTO)
cargo run -p note-app --features export-bindings --bin export-bindings

# E2E dans le vrai binaire (WebView2 pilotée par CDP)
node src-tauri/e2e/run-ui-e2e.mjs                # interface ; --skip-build, --keep, --shots <dossier>
node src-tauri/e2e/run-e2e.mjs                   # backend par l'IPC
node src-tauri/e2e/run-files-e2e.mjs             # mode fichier simple (docs/decisions-2026-12-16-fichier-simple.md)
node src-tauri/e2e/guard-selftest.mjs            # auto-test de la mise de côté de la config

# Installateurs NSIS + MSI (écrit la version dans tauri.conf.json, Cargo.toml, ui/package*.json)
node build-installer.mjs --version X.Y.Z
```

## Architecture

```
ui/ (Svelte 5, CodeMirror 6) ──IPC typé──► src-tauri/ (crate note-app) ──► crates/note-core
        ▲                                         │                    └─► crates/note-search (tantivy)
        └──── bindings/bindings.ts (généré) ◄─────┘
```

- `crates/note-core` : stockage sur disque (`FsPageStore`, scanner, frontmatter,
  liens, pièces jointes, commentaires, watcher, import, collage). Sans Tauri.
- `crates/note-search` : index plein texte tantivy (analyseur, requêtes).
- `src-tauri/` : couche application. `state.rs` (`AppCore`, toute la logique,
  testable sans fenêtre), `commands.rs`, `dto.rs` (DTO miroirs pour specta),
  `events.rs`, `indexer.rs`, `config.rs`, `ai/` (assistant), `run/` (exécution
  de code). Tests d'intégration dans `src-tauri/tests/`, E2E dans `src-tauri/e2e/`.
- `ui/` : `src/components/`, `src/lib/` (stores, markdown, ai…), tests vitest
  dans `src/lib/__tests__/` (jsdom).
- `bindings/bindings.ts` : contrat TS **généré** par tauri-specta, versionné ;
  ne jamais l'éditer à la main.
- `docs/` : décisions datées, auxquelles le code renvoie par numéro de section.

## Stockage

Un espace de travail (workspace) est un **dossier choisi par l'utilisateur** :

- une page = un fichier `.md` ; le titre affiché vient du nom de fichier
  (renommer une page renomme le fichier) ; frontmatter `cle: valeur` (pas du
  YAML complet) : `id`, `icon`, `sortOrder`, `createdAt`, `updatedAt`,
  `isFolder` ; format compatible avec l'ancienne app .NET (dates
  `timefmt::format_dotnet`), à conserver à l'octet près ;
- une page dossier = un sous-dossier avec `_index.md` ;
- `.note/` : `favorites.json`, `index.json`, `recent.json`, `attachments.json`,
  `comments/`, `search-index/` (tantivy, reconstruit à l'ouverture),
  `paste-undo/`.

Hors workspace : `%APPDATA%\com.noteapp.desktop\` (`workspaces.json`,
`settings.json`, `sessions/`) et `%LOCALAPPDATA%\com.noteapp.desktop\`
(journaux `run-log.jsonl`, `ai-log.jsonl`).

## Règles

- Commande ou DTO modifié ⇒ régénérer `bindings/bindings.ts` (commande
  ci-dessus) et le committer ; `bindings_are_up_to_date` échoue sinon.
- Toute mutation du store met à jour le cache **et** les fichiers `.note/`.
- Assistant IA : **jamais d'appel réel** à `claude.exe` en test. Utiliser
  `ScriptedBackend` ou le faux CLI `src/bin/fake-claude.rs` (feature
  `test-hooks`, scénarios de `src/ai/testing.rs`, `NOTEAPP_CLAUDE_PATH`).
- Les E2E mettent de côté puis restaurent la vraie configuration de
  l'utilisateur (`%APPDATA%` / `%LOCALAPPDATA%\com.noteapp.desktop`) et
  exigent qu'aucune instance de Note ne tourne : ne pas les lancer sans accord,
  ne jamais tuer une instance de l'utilisateur.
- Disque limité : profil `dev` allégé (`Cargo.toml`) ; ne pas multiplier les
  dossiers `target/`.
