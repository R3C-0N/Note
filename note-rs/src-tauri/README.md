# note-app (src-tauri)

Couche application **Tauri 2** de NoteApp : commandes, état, événements. Le
stockage est dans `crates/note-core`, la recherche plein texte dans
`crates/note-search` (tantivy). Rust ≥ 1.90 pour cette crate (exigé par
tauri 2.12 et tauri-plugin-dialog 2.8) ; 1.88 pour le reste du workspace.

## Lancer

Le front est dans `note-rs/ui/` (Svelte 5 + Vite + TypeScript, éditeur
CodeMirror 6). `tauri.conf.json` pointe `frontendDist` sur `../ui/dist` et
lance `npm run dev` / `npm run build` dans `../ui` (`beforeDevCommand` /
`beforeBuildCommand`). Une fois : `npm ci --prefix note-rs/ui`.

```sh
# Développement (Vite sur http://localhost:5173, rechargement à chaud)
cd note-rs/ui
npm run tauri dev        # CLI Tauri locale (@tauri-apps/cli) : lance Vite puis l'app
# ou en deux terminaux : `npm run dev` (dans ui/) puis `cargo run -p note-app` (dans note-rs/)

# Build
npm run build            # ui/dist, embarqué dans le binaire à la compilation
npm run tauri build      # binaire + installeurs (lance npm run build lui-même)
cargo run -p note-app --features tauri/custom-protocol   # depuis note-rs/, après npm run build

# Tests du front
npm run check            # svelte-check (TypeScript + Svelte, avertissements = erreurs)
npm test                 # vitest : autosave, onglets/panneaux, filtrage d'événements,
                         # mise en forme Markdown, fidélité de l'éditeur (jsdom), dates…
# Tests du backend (depuis note-rs/)
cargo test --workspace   # dont l'IPC simulé (mock runtime) et bindings_are_up_to_date
```

Sans la feature `tauri/custom-protocol`, un binaire construit par `cargo`
charge `build.devUrl` (Vite), pas `build.frontendDist`. La CLI Tauri active
cette feature elle-même pour `tauri build`. `ui/dist` doit exister quand on
compile avec la feature (`generate_context!` l'embarque) : `npm run build` avant.

Disque : le profil `dev` du workspace (`note-rs/Cargo.toml`) n'émet que les
numéros de ligne pour le code du workspace et pas de debuginfo pour les
dépendances, sans cache incrémental ; la lib n'est qu'en `rlib`.

## Installateur

Configuration : `tauri.conf.json` → `bundle` (cibles `nsis` et `msi`,
`productName` « Note », éditeur « NoteApp », WebView2 par
`downloadBootstrapper` silencieux s'il manque). Les outils NSIS et WiX sont
téléchargés par la CLI Tauri au premier build.

```sh
cd note-rs/ui
npm run tauri build      # front + note-app en release + installateurs (~7 min à froid)
```

Sortie (depuis `note-rs/`) :

- `target/release/bundle/nsis/Note_<version>_x64-setup.exe` — **installation
  par utilisateur, sans droits admin** (`installMode: currentUser`) dans
  `%LOCALAPPDATA%\Note\`, raccourci menu Démarrer `Note.lnk`, entrée
  `HKCU\…\Uninstall\Note`. Silencieux : `Note_<version>_x64-setup.exe /S` ;
  désinstallation : `%LOCALAPPDATA%\Note\uninstall.exe /S`.
- `target/release/bundle/msi/Note_<version>_x64_fr-FR.msi` — installation
  par machine (WiX, `Program Files`, droits admin).

Le paquet ne contient que `note-app.exe` (et `uninstall.exe`) :
`export-bindings` est derrière une feature (voir « Contrat TypeScript »), la
CLI embarquant sinon tous les `[[bin]]` du crate.

Désinstallation : `nsis-hooks.nsh` (`installerHooks`, macro
`NSIS_HOOK_POSTUNINSTALL`) supprime `HKCU\Software\NoteApp\Note` (dossier
d'installation mémorisé, que le modèle de Tauri ne retire que si l'on coche
« supprimer les données », jamais en `/S`) et `HKCU\Software\NoteApp` si elle
est vide ; pas pendant une mise à jour (`/UPDATE`). La configuration
`%APPDATA%\com.noteapp.desktop`, `%LOCALAPPDATA%\com.noteapp.desktop` (cache
WebView2) et les workspaces ne sont jamais touchés.

## Front (ui/)

- `src/lib/app.svelte.ts` : état (runes Svelte 5) et règles d'intégration :
  `getActiveWorkspace()` au démarrage, `expectedWorkspaceId` à chaque commande
  (réponse `workspaceChanged` ignorée), événements filtrés par workspace
  (`src/lib/events.ts`), flush de tous les autosaves avant bascule, renommage,
  déplacement, suppression et fermeture de la fenêtre (`onCloseRequested`,
  d'où la permission `core:window:allow-destroy`), `deletePreview` puis
  confirmation (insistante si `otherFiles > 0`), session écrite seulement après
  une action de l'utilisateur (jamais au chargement), `mark_opened` seulement
  sur une ouverture explicite.
- `src/lib/autosave.ts` : debounce 700 ms, un seul envoi en vol, `flush()`.
  Rien n'est perdu en silence : un envoi en échec remet son texte en file
  (`flush()` réessaie et renvoie `false` s'il échoue encore ; fermer l'onglet,
  le panneau ou la fenêtre, ou changer d'espace, demande alors confirmation) ;
  sur `page-changed` / `pages-rewritten` pendant une frappe non envoyée,
  l'autosave est **suspendu** jusqu'au choix « Recharger » (version du disque)
  ou « Garder ma version » (envoi explicite). Éditeurs en lecture seule pendant
  une bascule de workspace.
- Fins de ligne : l'éditeur travaille en LF ; une note CRLF (app .NET) est
  renvoyée en CRLF (fin de ligne majoritaire du fichier). Un fichier aux fins
  de ligne mélangées est normalisé sur la majoritaire à la première frappe.
- Texte diffusé entre deux panneaux d'une même page : numéroté (`liveSeq`), un
  panneau n'applique qu'une diffusion postérieure à son dernier chargement.
- Brouillons (`src/lib/drafts.ts`) : un panneau détruit (changement d'onglet,
  panneau remplacé ou replié) avec du texte en conflit ou en échec le garde
  dans le store ; il est repris avec son bandeau au retour sur la page, compté
  avant toute fermeture ou bascule. Il est retiré tout de suite quand la page
  est supprimée dans l'app ; une page absente d'un arbre relu (ou un envoi en
  `notFound`) n'est purgée qu'après 1,5 s, si elle est toujours absente ET que
  `get_page` confirme `notFound` (`DraftKeeper` : un outil qui supprime puis
  recrée le fichier ne fait rien perdre). Même règle pour les onglets, panneaux
  et commentaires d'une page absente : fermés seulement une fois la disparition
  confirmée. Un enregistrement en `notFound` garde le texte et l'article affiché
  (bandeau « le fichier a disparu… ») ; si le fichier réapparaît, la page est
  relue et un éventuel écart devient un conflit à trancher. Tant qu'une
  vérification est en cours, le brouillon compte comme non enregistré. Une note neuve est écrite avec la fin
  de ligne de la plateforme (CRLF sous Windows, comme le frontmatter du coeur).
- Chemins affichés : le dossier personnel de l'utilisateur courant
  (`homeDir()`, permission `core:path:default`) est abrégé en `~` ; rien
  d'autre (autres profils, `Public`, autres lecteurs). Info-bulle = chemin complet.
- `src/lib/markdown/` : éditeur CodeMirror 6. Le document **est** le texte du
  fichier : le mode « Riche » ne fait que masquer la syntaxe hors du curseur
  (décorations), le mode « Markdown » l'affiche. Les mises en forme insèrent de
  la syntaxe Markdown (`**`, `==`, `[[…]]`, `- [ ]`…), jamais de HTML ; tant
  qu'on ne tape pas, le texte n'est pas réécrit (test `fidelity.test.ts`).
  Extensions du parseur : `[[lien wiki]]`, `==surlignage==`.
- `src/lib/tabs.ts` : onglets et panneaux empilés (`TabState` du backend).
- Bindings : `$bindings` → `../bindings/bindings.ts` (alias Vite + `paths` TS ;
  `@tauri-apps/api` résolu depuis `ui/node_modules`).
- Police Onest embarquée (`@fontsource/onest`) : la CSP interdit les polices externes.

## E2E (app réelle)

Deux scénarios dans le **vrai binaire** (vraie WebView2, vrai IPC Tauri sous la
CSP, vrais fichiers, front `ui/dist` embarqué), pilotés par le port de
débogage WebView2 (CDP). Node ≥ 22 (WebSocket natif), depuis `note-rs/` ;
outils communs dans `e2e/lib.mjs`.

```sh
node src-tauri/e2e/run-e2e.mjs      # backend par l'IPC ; options : --skip-build, --keep, --port 9333
node src-tauri/e2e/run-ui-e2e.mjs   # interface (souris, clavier) + captures ; --skip-build, --keep, --port 9343, --shots <dossier>
node src-tauri/e2e/guard-selftest.mjs   # auto-test de la sauvegarde/restauration de config (dossiers temporaires)
```

Configuration de l'utilisateur : mise de côté **dans** le `try` (restaurée par
le `finally`), et restaurée aussi sur sortie anticipée (exception,
`process.exit`) et sur Ctrl+C / fermeture de la console (SIGINT, SIGTERM,
SIGBREAK, SIGHUP : l'app est tuée, la configuration restaurée, code 130).
`guard-selftest.mjs` vérifie ces chemins sur des dossiers temporaires.

### `run-e2e.mjs` (backend)

- construit le front (`npm run build` dans `ui/`, précédé de `npm ci` si
  `node_modules` manque) puis `note-app` avec `--features tauri/custom-protocol`,
  copie l'exe dans `%TEMP%\note-e2e-<horodatage>\` et y crée le workspace de
  test (`ws\`) ;
- met de côté `%APPDATA%\com.noteapp.desktop` et `%LOCALAPPDATA%\com.noteapp.desktop`
  s'ils existent, les restaure à la fin (absents avant ⇒ supprimés) ; refuse de
  démarrer si un `note-app` tourne déjà (instance unique) ;
- lance l'app avec `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=…`,
  attend le front (`<html data-ready="1">`, posé après `getActiveWorkspace`),
  injecte `e2e/scenario.js` (n'utilise que `window.__TAURI_INTERNALS__` :
  `invoke` et `plugin:event|listen`) et exécute les phases avec `Runtime.evaluate` ;
- phase 1 : `createWorkspace`, activation + `workspace-changed`, dossier
  « Projects », pages, `updateContent`, `backlinks`, `renamePage` ⇒
  `pages-rewritten` et `[[Note App v2]]` réécrit, recherche tolérante
  (« planing »), favoris, récents, fil d'Ariane, note rapide, commentaires,
  réglages, session, erreurs typées `notFound` / `workspaceChanged` ;
- phase 2 : le runner réécrit `Projects/Q3 Planning.md` **hors de l'app** ⇒
  `page-changed` reçu dans la page, `getPage` et la recherche voient le nouveau
  contenu ; phase 3 : `deletePreview` (compte un `image.png` non-page) +
  `deletePage` d'un dossier ; aucun `store-warning` ;
- ferme la fenêtre (WM_CLOSE ⇒ le front envoie l'autosave puis détruit la
  fenêtre ⇒ `RunEvent::Exit` ⇒ `shutdown`), vérifie le disque
  (frontmatter `id/icon/sortOrder/createdAt/updatedAt`, `Projects/_index.md`,
  `.note/favorites.json`, `index.json`, `recent.json`, `comments/`,
  `search-index/`, `workspaces.json`, `settings.json`, `sessions/<id>.json`) ;
- relance l'app sur la même configuration : l'interface rouvre le workspace
  « E2E » et sa session (onglet Q3 Planning + panneau Note App v2) ; workspace
  actif, session, réglages, recherche, favoris, récents et commentaires
  restaurés ; supprime « Projects », referme et revérifie le disque ;
- sortie : une ligne `OK`/`KO` par étape (les vérifications disque affichent ce
  qu'elles ont lu), `== N/N OK`, code 0 si tout passe ; rapport JSON et journaux
  de l'app dans `%TEMP%\note-e2e-<horodatage>\` (`report.json`, `app-1.log`, `app-2.log`).

### `run-ui-e2e.mjs` (interface)

Même isolation (configuration mise de côté puis restaurée ; workspaces dans
`%TEMP%\note-ui-e2e-<horodatage>\`, supprimés sauf `--keep`). Premier lancement
(écran de choix d'espace), puis deux espaces (« Notes perso », « Travail ») et
un contenu de démonstration créés par l'IPC ; l'interface suit par les
événements. Ensuite tout passe par la souris et le clavier (`Input.*` de CDP) :
déplier un dossier, ouvrir une page (onglet, fil d'Ariane, rendu riche),
sélection ⇒ pilule de mise en forme, Gras puis Ctrl+Z (fichier identique à
l'octet), saisie ⇒ autosave débouncé, case à cocher, lien `[[…]]` ⇒ panneau
empilé et « Lié depuis », commentaires (réponse, nouveau fil depuis la pilule),
Ctrl+K + recherche tolérante saisie lettre à lettre, icône, épingle,
modification externe ⇒ rechargement, nouvelle note renommée au clavier, mode
Markdown, réglages (thème sombre, correcteur), menu et écran des espaces,
bascule A→B→A (session restaurée), suppression d'un dossier avec confirmation,
lien vers une page inexistante ⇒ création ; régressions de relecture : conflit
avec une modification externe (autosave suspendu, « Recharger » / « Garder ma
version »), onglet rouvert après une modification externe (pas de texte diffusé
périmé), écriture refusée (fichier en lecture seule : texte gardé, confirmation
à Ctrl+W, enregistré après correction), réglage « Replier la barre latérale »
toujours effectif, focus sur « Annuler » dans les confirmations dangereuses ;
enfin une frappe non envoyée puis fermeture immédiate de la fenêtre ⇒ enregistrée. Captures PNG de la vraie
fenêtre (`Page.captureScreenshot`) dans `--shots`.

## Sécurité

- **CSP** (`tauri.conf.json` → `app.security.csp`, inchangée pour le front) : `default-src 'self' ipc:
  http://ipc.localhost; script-src 'self'; style-src 'self' 'unsafe-inline';
  img-src 'self' data: asset: http://asset.localhost; font-src 'self' data:;
  connect-src 'self' ipc: http://ipc.localhost`. Tauri ajoute lui-même les
  empreintes des scripts embarqués. `devCsp` autorise en plus Vite
  (`http://localhost:5173`, `ws://localhost:5173` pour le HMR). Vérifié par
  les deux E2E : le front embarqué s'exécute sous la CSP et l'IPC répond.
- **Capabilities** (`capabilities/default.json`) : `core:event:default`
  (écoute des événements typés), `core:window:default` (lecture de l'état
  de la fenêtre : thème système, taille, focus) et `core:window:allow-destroy`
  (le front intercepte la fermeture pour envoyer l'autosave, puis détruit la
  fenêtre), `core:path:default` (résolution de chemins, ici seulement
  `homeDir()` pour l'affichage ; aucun accès aux fichiers). Pas de `dialog:*` : le dialog
  n'est appelé que depuis Rust. Les commandes de l'app ne passent pas par l'ACL.
- **Instance unique** (`tauri-plugin-single-instance`) : un second lancement
  ramène la fenêtre existante au premier plan (l'index tantivy n'a qu'un écrivain).
- Identifiant : `com.noteapp.desktop`.

## Contrat TypeScript

`note-rs/bindings/bindings.ts` est **généré** par tauri-specta (specta
`=2.0.0-rc.28`, tauri-specta `=2.0.0-rc.29`, épinglés) à partir des DTO miroirs
de `src/dto.rs` (note-core n'a pas de derive specta) :

```sh
cargo run -p note-app --features export-bindings --bin export-bindings   # régénère le fichier
```

Le binaire `export-bindings` exige la feature `export-bindings` (absente par
défaut, `required-features` dans `Cargo.toml`) : sans elle, `tauri build` ne
l'embarque pas dans l'installateur.

Le test `bindings_are_up_to_date` (`tests/ipc.rs`) échoue si le fichier
versionné est périmé. Un seul type TS par type Rust (`disable_serde_phases`) ;
tous les champs sont requis.

Chaque commande renvoie `Promise<{ status: "ok"; data: T } | { status: "error"; error: AppError }>`.
Les identifiants sont des UUID (`string`), les dates des chaînes ISO 8601,
les décalages de texte en unités UTF-16 quand le nom le dit (`startUtf16`, `highlights`).

`AppError.kind` : `notFound`, `notAFolder`, `invalidMove`, `unsafeWrite`,
`pathTooLong`, `invalidWorkspace`, `noActiveWorkspace`, `workspaceChanged`,
`invalidPath`, `shuttingDown` (l'app se ferme : plus aucune commande n'est
exécutée), `unknownWorkspace`, `workspaceMissing`, `io`, `search`,
`indexLocked`, `watch`, `invalidInput`, `internal`.

## Workspace attendu (`expectedWorkspaceId`)

Toutes les commandes qui agissent sur le workspace actif prennent en **premier
argument** `expectedWorkspaceId` : l'id du workspace que le front affiche. Si
ce n'est plus l'actif (bascule entre-temps), **rien n'est fait** et l'erreur
`workspaceChanged` est renvoyée : le front ignore la réponse et relit l'état
du nouveau workspace. Une bascule attend la fin des commandes en vol.

```ts
const ws = (await commands.getActiveWorkspace()); // au chargement, voir ci-dessous
const r = await commands.getTree(ws.data!.id);
await events.pageChanged.listen((e) => {
  if (e.payload.workspaceId !== current.id) return; // filtrer par workspace
  reloadPane(e.payload.id);
});
```

## Commandes (nom Rust → accesseur TS en camelCase)

`W` = `expectedWorkspaceId: string` en premier argument.

| Domaine | Commandes |
|---|---|
| Workspaces | `list_workspaces`, `add_existing_workspace(path)`, `create_workspace(path, name)`, `remove_workspace(id)` (registre seul, disque intact), `rename_workspace(id, name)`, `set_workspace_icon(id, icon)`, `set_active_workspace(id)`, `get_active_workspace`, `pick_folder` |
| Pages | `get_tree(W)`, `get_page(W, id)`, `create_page(W, parentId, title)`, `create_folder(W, parentId, title)`, `create_quick_note(W, parentId)`, `update_content(W, id, content)`, `update_icon(W, id, icon)`, `rename_page(W, id, title)`, `move_page(W, id, newParentId, index)`, `reorder(W, parentId, orderedIds)`, `delete_preview(W, id)`, `delete_page(W, id)` |
| Favoris / recherche | `list_favorites(W)`, `toggle_favorite(W, id)`, `search(W, query, limit)` |
| Navigation | `outgoing_links(W, id)`, `backlinks(W, id)`, `resolve_link(W, fromId, raw)`, `mark_opened(W, id)`, `recent(W, limit)`, `breadcrumb(W, id)` |
| Commentaires | `list_comments(W, pageId)`, `add_comment_thread(W, pageId, anchor, body, author)`, `reply_comment(W, pageId, threadId, body, author)`, `edit_comment(W, pageId, threadId, messageId, body)`, `set_thread_resolved(W, pageId, threadId, resolved)`, `delete_comment(W, pageId, threadId, messageId)`, `delete_thread(W, pageId, threadId)` |
| Réglages / session | `get_settings`, `set_settings(settings)`, `get_session(workspaceId)` (doit être l'actif), `set_session(workspaceId, session)` (tout workspace enregistré : sauver la session de l'ancien pendant une bascule est permis) |

Toutes les commandes sont `async` ; le travail disque tourne dans
`spawn_blocking`, jamais sur le thread principal.

### Chemins de workspace

`add_existing_workspace` / `create_workspace` refusent (`invalidPath`) : chemin
vide ou relatif, `..`, racine de volume (`C:\`, `\\serveur\partage`), dossiers
système (Windows, Program Files*, ProgramData, `%USERPROFILE%\AppData` sauf le
dossier temporaire, et à la racine de tout volume `$Recycle.Bin`,
`System Volume Information`, `Recovery`), le dossier profil et ses ancêtres
(`C:\Users`), un dossier imbriqué dans un
workspace enregistré ou qui en contient un, un fichier. Tout est validé avant
de créer quoi que ce soit. Les chemins sont stockés normalisés (canoniques,
sans préfixe `\\?\`). Ré-ajouter un dossier déjà enregistré renvoie son entrée.

## Événements

| Nom | Charge | Quand |
|---|---|---|
| `workspace-changed` | `{ workspace: WorkspaceInfo \| null }` | le workspace **actif** change : ouverture, bascule, retrait de l'actif |
| `workspace-updated` | `{ workspace: WorkspaceInfo }` | nom ou icône d'un workspace modifié (actif ou non) ; ne change jamais l'actif (`workspace.active` est indicatif) |
| `tree-changed` | `{ workspaceId, external }` | arbre à relire (`external` : changement fait hors de l'app) |
| `page-changed` | `{ workspaceId, id: string \| null, path }` | fichier d'une page modifié hors de l'app : recharger les panneaux qui l'affichent |
| `pages-rewritten` | `{ workspaceId, ids }` | liens réécrits par un renommage/déplacement : recharger ces pages |
| `store-warning` | `{ workspaceId, messages: string[] }` | avertissements non bloquants (store, index de recherche, workspace actif non mémorisé) |

Aucun événement n'est émis pour un workspace fermé, mais un événement déjà en
route peut arriver juste après une bascule : **le front filtre par
`workspaceId`**. Un même `store-warning` d'index répété (une erreur par lot)
n'est émis qu'une fois ; l'échec de recherche aussi (remis à zéro à chaque bascule).

## Recommandations pour le front

- **Au chargement, appeler `getActiveWorkspace()`** : le backend rouvre le
  dernier workspace dès le démarrage, et l'événement `workspace-changed`
  correspondant peut partir avant que le front écoute.
- Passer l'id du workspace affiché à chaque commande ; sur `workspaceChanged`,
  ignorer la réponse (une bascule a eu lieu).
- **Autosave débouncé** : appeler `update_content` 500 à 1000 ms après la
  dernière frappe, et **forcer l'envoi** (flush) à la fermeture d'un onglet ou
  d'un panneau, **avant** `set_active_workspace` et à la fermeture de la fenêtre.
- **Suppression** : appeler `delete_preview(W, id)` avant `delete_page`, et
  demander confirmation au moins quand `otherFiles > 0` (images, PDF… d'un
  dossier qui ne sont pas des pages et partiraient avec lui) ; afficher
  `pages.length`.
- Sur `page-changed` pour une page en cours d'édition avec des modifications
  non envoyées : proposer de recharger plutôt qu'écraser.
- Sur `pages-rewritten` : recharger les onglets/panneaux de ces ids.
- `get_session` filtre les pages disparues ; `set_session` attend l'objet
  complet (`openTabs[{pageId, panes[]}]`, `activeTab`, `sidebarCollapsed`,
  `sidebarWidth`, `expandedNodes`, `lastPageId`).

## Architecture

- `state.rs` (`AppCore`) : toute la logique, testable sans fenêtre. Le
  workspace actif = `Arc<FsPageStore>` + `TantivyIndexer` + `WorkspaceWatcher`,
  derrière un `RwLock` : chaque commande le tient en lecture pendant toute son
  exécution, ouvrir / basculer / retirer / fermer le prend en écriture. Ordre
  des verrous : `open_lock` → `active` → `registry_edit` → verrous feuilles.
  Le callback du watcher et le thread d'indexation ne prennent aucun verrou
  d'`AppCore`. Le callback du watcher **peut écrire** (`reload`/`refresh_path`
  réécrivent `.note/index.json`) : il passe par une porte (`CallbackGate`) qui
  le compte, et la fermeture d'un workspace attend qu'il ait fini (au plus
  10 s) avant d'arrêter l'indexeur, si bien qu'un A→B→A rapide n'a jamais deux
  stores qui écrivent le même dossier. Registre : copie → I/O → sauvegarde →
  substitution (mémoire modifiée seulement après une sauvegarde réussie ; un
  renommage restaure `workspace.json` si le registre n'a pas pu être sauvé),
  sauf l'id actif : si sa mémorisation échoue, la bascule est conservée et
  signalée (`store-warning`). `remove_workspace` sauve le registre avant de
  prendre `active` (pas d'I/O sous ce verrou).
  À la sortie (`RunEvent::Exit`) : `AppCore::shutdown` (drapeau « fermé » :
  toute commande ultérieure échoue en `shuttingDown`, jamais de réouverture ;
  watcher arrêté, callback en vol attendu, file de l'indexeur appliquée,
  verrou tantivy libéré).
- `indexer.rs` : adaptateur `note_core::SearchIndexer` → tantivy. Écritures en
  file traitées par un thread dédié, regroupées par lots (un commit) ; un seul
  instantané de rebuild gardé en attente (le plus récent) ; ordre des
  opérations garanti ; échec d'un élément sans perte du reste du lot ;
  panique rattrapée et signalée, le thread continue. Index verrouillé par une
  autre instance → `store-warning` et recherche de repli (sans index) ; échec
  de recherche signalé une fois, pas à chaque frappe.
- `paths.rs` : normalisation et politique des chemins de workspace.
- `config.rs` : fichiers JSON dans `app_config_dir`, écriture atomique
  (temporaire unique, `fsync`, renommage avec quelques tentatives sur
  `PermissionDenied` — antivirus, OneDrive) sérialisée par fichier (suppression
  de session comprise), temporaires orphelins de plus d'une minute purgés à
  l'ouverture, lecture tolérante (fichier corrompu → défauts, champ invalide →
  défaut de ce champ).
- `events.rs` : `EventSink` abstrait (`TauriSink` en prod, `CollectingSink`
  en test).
- `build.rs` : manifeste Windows (Common Controls v6) embarqué dans tous les
  binaires du paquet, tests compris (sinon `STATUS_ENTRYPOINT_NOT_FOUND`).

## Fichiers

- Configuration machine (`%APPDATA%\com.noteapp.desktop\`) : `workspaces.json`
  (`{ workspaces: [{id, name, icon, root}], activeId }`), `settings.json`
  (`theme`, `spellcheckEnabled`, `spellcheckLanguage`, `sidebarCollapsed`),
  `sessions/<workspaceId>.json`.
- Dans chaque workspace : `.note/search-index/` (tantivy ; ignoré par le scanner
  et le watcher, reconstruit à chaque ouverture).
