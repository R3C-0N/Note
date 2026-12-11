## Description

<!-- Quoi et pourquoi. Lien vers l'issue : « Corrige #123 ». -->

## Type de changement

- [ ] `fix` : correction
- [ ] `feat` : nouveauté
- [ ] `docs`, `test`, `refactor`, `chore`, `ci`…
- [ ] Changement incompatible (`!` ou `BREAKING CHANGE:`)

## Vérifications

- [ ] Titre et commits au format Conventional Commits, en français
- [ ] `cargo fmt --all --check` et `cargo clippy --workspace --all-targets -- -D warnings`
- [ ] `cargo test --workspace`
- [ ] `npm run check` et `npx vitest run` (dans `ui/`)
- [ ] Commande ou DTO modifié : `bindings/bindings.ts` régénéré et committé
- [ ] Aucun appel réel à l'assistant IA dans les tests (faux CLI ou `ScriptedBackend`)
- [ ] Documentation mise à jour si besoin (`src-tauri/README.md`, `docs/`)

## Captures

<!-- Pour un changement visible : avant / après. Aucune donnée personnelle. -->
