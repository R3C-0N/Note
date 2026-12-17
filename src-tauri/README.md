# note-app (src-tauri)

Couche application **Tauri 2** de NoteApp : commandes, état, événements. Le
stockage est dans `crates/note-core`, la recherche plein texte dans
`crates/note-search` (tantivy). Rust ≥ 1.90 pour cette crate (exigé par
tauri 2.12 et tauri-plugin-dialog 2.8) ; 1.88 pour le reste du workspace.

## Lancer

Le front est dans `ui/` (Svelte 5 + Vite + TypeScript, éditeur
CodeMirror 6). `tauri.conf.json` pointe `frontendDist` sur `../ui/dist` et
lance `npm run dev` / `npm run build` dans `../ui` (`beforeDevCommand` /
`beforeBuildCommand`). Une fois : `npm ci --prefix ui`.

```sh
# Développement (Vite sur http://localhost:5173, rechargement à chaud)
cd ui
npm run tauri dev        # CLI Tauri locale (@tauri-apps/cli) : lance Vite puis l'app
# ou en deux terminaux : `npm run dev` (dans ui/) puis `cargo run -p note-app` (à la racine du dépôt)

# Build
npm run build            # ui/dist, embarqué dans le binaire à la compilation
npm run tauri build      # binaire + installeurs (lance npm run build lui-même)
cargo run -p note-app --features tauri/custom-protocol   # depuis la racine, après npm run build

# Tests du front
npm run check            # svelte-check (TypeScript + Svelte, avertissements = erreurs)
npm test                 # vitest : autosave, onglets/panneaux, filtrage d'événements,
                         # mise en forme Markdown, fidélité de l'éditeur (jsdom), dates,
                         # édition directe (rich-edit), barre d'outils (format-toolbar),
                         # animations et vols (motion), monogrammes (monogram)…
# Tests du backend (depuis la racine du dépôt)
cargo test --workspace   # dont l'IPC simulé (mock runtime) et bindings_are_up_to_date
```

Sans la feature `tauri/custom-protocol`, un binaire construit par `cargo`
charge `build.devUrl` (Vite), pas `build.frontendDist`. La CLI Tauri active
cette feature elle-même pour `tauri build`. `ui/dist` doit exister quand on
compile avec la feature (`generate_context!` l'embarque) : `npm run build` avant.

Disque : le profil `dev` du workspace (`Cargo.toml` à la racine) n'émet que les
numéros de ligne pour le code du workspace et pas de debuginfo pour les
dépendances, sans cache incrémental ; la lib n'est qu'en `rlib`.

## Installateur

Configuration : `tauri.conf.json` → `bundle` (cibles `nsis` et `msi`,
`productName` « Note », éditeur « NoteApp », WebView2 par
`downloadBootstrapper` silencieux s'il manque). Les outils NSIS et WiX sont
téléchargés par la CLI Tauri au premier build.

```sh
cd ui
npm run tauri build      # front + note-app en release + installateurs (~7 min à froid)

# ou, avec un numéro de version (depuis la racine du dépôt) :
node build-installer.mjs --version 1.2.3
```

Version courante : voir `version` dans `src-tauri/tauri.conf.json` (repris
par `build-installer.mjs` dans les autres fichiers). `build-installer.mjs` vérifie le
numéro (`X.Y.Z`, contraintes du MSI : X et Y ≤ 255, Z ≤ 65535), l'écrit dans
`src-tauri/tauri.conf.json`, `Cargo.toml` (`[workspace.package]`, donc tous les
crates), `ui/package.json` et `ui/package-lock.json` (`Cargo.lock` suit au
build), lance `npm ci` si `ui/node_modules` manque, puis `npm run tauri build`,
et liste les installateurs produits. Les fichiers modifiés restent à committer
avec la version publiée.

Icône : **Monogramme N** (`113ab40`) — source `icons/app-icon.svg`, PNG 1024
`icons/app-icon-source.png`, toutes les tailles (`.ico`, `.icns`, `Square*Logo`)
régénérées par `tauri icon`. Le même dessin est repris dans l'interface (voir
« Redesign »).

Sortie (depuis la racine du dépôt) :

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
  fichier. Mode « Richtext » (libellé ; mode interne `rich`) : édition directe,
  syntaxe **toujours** cachée, même sous le curseur (voir « Édition directe en
  mode Richtext ») ; mode « Markdown » : syntaxe brute. Les mises en forme
  écrivent de la syntaxe Markdown (`**`, `==`, `[[…]]`, `- [ ]`…), plus deux
  balises HTML seulement : `<u>…</u>` (souligné) et
  `<span style="color:…">…</span>` (couleur). Tant qu'on ne tape pas, le texte
  n'est pas réécrit (test `fidelity.test.ts`). Extensions du parseur :
  `[[lien wiki]]`, `==surlignage==`. Modules : `inline.ts` (analyse des éléments
  en ligne et des préfixes de bloc), `livePreview.ts` (décorations),
  `richEdit.ts` (comportement d'édition), `format.ts` (commandes),
  `linkBubble.ts` (bulle de lien), `editor.ts` (`MarkdownEditor`).
- Préférences du poste dans `localStorage` (pas dans `settings.json`) :
  `note.editorMode` (`rich` | `markdown`) et `note.motion`
  (`system` | `on` | `off`, voir décision 33).
- `src/lib/tabs.ts` : onglets et panneaux empilés (`TabState` du backend).
- Bindings : `$bindings` → `../bindings/bindings.ts` (alias Vite + `paths` TS ;
  `@tauri-apps/api` résolu depuis `ui/node_modules`).
- Police Onest embarquée (`@fontsource/onest`) : la CSP interdit les polices externes.

### Glisser-déposer dans l'arbre

Règles pures dans `src/lib/dnd.ts` (`zoneOf`, `planDrop`, testées par
`dnd.test.ts`), contrôleur en runes `src/lib/treeDrag.svelte.ts` (testé sous
jsdom par `tree-drag.test.ts`), exécution `app.applyDrop(plan)` (testée par
`app-drop.test.ts`), garde des dépôts externes `src/lib/dropGuard.ts`
(`drop-guard.test.ts`) ; vérifié de bout en bout par `run-ui-e2e.mjs`.

| Décision | Conséquence |
|---|---|
| Événements **pointeur** (pas le DnD HTML5 natif : Échap géré par l'OS, E2E incertain dans WebView2) | `pointerdown` sur une ligne (bouton gauche, sans modificateur, pas sur l'icône `.emobtn` ni sur « ⋯ »), glisser au-delà de **4 px** ; `pointermove` / `pointerup` / `pointercancel` / `keydown` écoutés en capture sur `window`, filtrés par le `pointerId` de l'appui. En deçà du seuil, c'est un clic normal. Pas de nouveau glisser tant qu'un déplacement est en cours d'envoi (`app.dropping`). |
| `tauri.conf.json` : `"dragDropEnabled": false` (fenêtre `main`) | Les événements de glisser restent à la page. Garde globale (`dropGuard.ts`, installée par `main.ts`, en capture sur `window`) : `dragover` **et** `drop` dont `dataTransfer.types` contient `Files` ou `text/uri-list` ⇒ `preventDefault()` (`dropEffect = "none"` sur `dragover`), **partout, éditeur compris** (CodeMirror insérerait le texte des fichiers). Les autres glisser (texte déplacé dans l'éditeur ou un champ) ne sont pas touchés : CodeMirror ignore un `drop` déjà `defaultPrevented`. Le dépôt de fichiers venus de l'Explorateur n'est pas traité ici : voir « Import de fichiers depuis l'Explorateur » (il est accepté dans l'arbre et sur l'éditeur). |
| Zones : page = avant (< 50 %) / après ; dossier = avant (< 25 %) / dedans / après (> 75 %) | `zoneOf(isFolder, fracY)`. Cible = `elementFromPoint(…).closest("[data-id]")` ; sous la dernière ligne, une zone `[data-drop-end]` = **fin de la racine**. |
| « Dedans » un dossier ⇒ **en dernier** parmi ses enfants | `move(F, nombre d'enfants)` ; même règle pour « Déplacer vers » du menu, qui passe désormais par `applyDrop`. |
| « Après » un dossier **déplié non vide** ⇒ en tête de ce dossier | Le trait est affiché juste au-dessus de son premier enfant : `move(F, 0)`. Replié (ou vide) : frère suivant. |
| Avant / après une ligne N | Parent = `N.parentId`, ramené à la racine s'il est absent de l'arbre (orpheline) ; `dragId` retiré des frères, puis `index = avant ? i : i + 1` (orpheline visée : fin de racine). |
| Refus : la page elle-même, ou un parent visé qui est la page ou l'un de ses descendants | Rien n'est envoyé (pas de toast) ; ligne teintée (`--danger-soft`), curseur interdit, court tremblement. Le backend refuserait de toute façon (`invalidMove`). |
| Même parent ⇒ `reorder(W, parent, ids)` (`noop` si l'ordre ne change pas) ; autre parent ⇒ `movePage(W, id, parent, index)` | À la racine, `reorder` ne reçoit que les nœuds `parentId === null` (les orphelines rattachées par `get_tree` n'en sont pas enfants : `invalidMove`) ; une orpheline déplacée passe donc par `movePage`. `reorder` ne réécrit pas les liens, `movePage` si (`pages-rewritten`). |
| `applyDrop` : `flushAll()` d'abord ; s'il reste du non-enregistré, **annulé** avec l'avertissement du renommage (« Déplacement annulé : … ») | Les liens réécrits partent du dernier texte. « Déplacer vers » est maintenant annulé dans ce cas aussi (il ignorait l'échec du flush). |
| Un seul déplacement à la fois ; plan lié à son workspace | `app.dropping` (remis à faux dans un `finally`) : un second `applyDrop` (glisser ou « Déplacer vers ») pendant le premier est ignoré. Le plan porte le `W` du début du glisser : `applyDrop` le refuse (sans message) s'il diffère du workspace actif ; une bascule de workspace pendant un glisser l'annule. |
| Pas de mise à jour optimiste | L'arbre est relu après la commande (et sur `tree-changed`) ; en erreur : toast (`errorText`, préfixe « Pas un dossier » pour `notAFolder`) puis relecture. Onglets et panneaux restent ouverts (indexés par id). Un déplacement déplie le dossier d'arrivée et sauve la session. |
| Survol prolongé « dedans » d'un dossier replié | Déplié après **400 ms** (`app.expandFolder`) ; cible remesurée à l'image suivante puis à la fin du dépliage animé (~280 ms), le pointeur immobile n'émettant pas de `pointermove`. |
| Défilement automatique | À moins de **24 px** du bord haut ou bas de `.scroll`. |
| Échap | Annule ; `stopPropagation` **seulement pendant un glisser actif** (ContextMenu, Dialogs, PagePane écoutent aussi Échap). |
| Clic piégé après un glisser | Le `click` qui suit un glisser (relâché, Échap, perte du focus) est neutralisé une fois, en capture, pour ne ni ouvrir ni replier la ligne de départ. Si le bouton est encore enfoncé (Échap), le piège attend le prochain `pointerup` puis son `click`. Retiré au premier `click`, au prochain `pointerdown`, ou **300 ms** après le relâché si aucun clic ne suit. `pointercancel` : piège de 300 ms seulement. |
| Nettoyage | Fin de glisser (relâché, Échap, `pointercancel`, `blur`, bascule de workspace, barre latérale démontée) : écouteurs, minuteries (dépliage, remesure, défilement), indication, fantôme et classes `dragging` / `drag-refuse` de `<html>` retirés. Sans cible sous le pointeur, `drag-refuse` est retiré aussi. |
| Indicateurs « accent affirmé » | Insertion : trait `--accent` de 2 px (rayon 1 px), pastille ronde de 6 px à gauche, retrait selon la profondeur d'arrivée. Dedans : fond `--accent-soft` + `inset 0 0 0 1.5px --accent-line`. Ligne visée au-dessus des voisines (`z-index: 2`, le trait « après » n'est pas masqué par la ligne suivante). Ligne source : opacité .45. Transitions .12s `cubic-bezier(.2,.8,.2,1)`. `<html class="dragging">` : pas de sélection, curseur « saisi ». |
| Fantôme : pilule icône + titre | Fond `--surface`, bordure fine, ombre `0 4px 14px rgb(0 0 0/.18)`, à 12 px du pointeur, `pointer-events: none` (`data-testid="drag-ghost"`). |

Animations de l'arbre (reprises de la maquette) : surbrillance de survol
unique `.hl` qui glisse d'une ligne à l'autre (`transform`/`height` .2s,
opacité .15s ; apparaît sur place au premier survol ; masquée pendant un
glisser) ; chevron 12×12 à droite des dossiers (−90° fermé, 0° ouvert, .22s ;
le compteur reste) ; dépliage `grid-template-rows: 0fr ↔ 1fr` (.26s), enfants
repliés `inert` (ni focusables ni lus), montés au premier dépliage seulement,
débordement visible une fois le dépliage fini (`transitionend`, ou 300 ms de
secours) ; ligne et enfants d'un dossier dans un même bloc (`.fnode`), pour
un espacement de 1 px entre frères identique à tous les niveaux ;
cascade des enfants (opacité .2s, translation .24s, délai 40 ms + i × 25 ms à
l'ouverture, plafonné à i = 12 ; 0 à la fermeture). Le réglage « Animations »
(décision 33) ramène toutes les durées et tous les délais à .01ms quand il vaut
« Jamais », ou « Système » avec le mouvement réduit de Windows
(`prefers-reduced-motion: reduce`) ; par défaut (« Toujours ») ils sont gardés.

### Redesign (23/11/2026)

Reprise de la maquette « Panneaux — stacked panes » : **tous** ses éléments
sont intégrés (barre de titre, onglets, en-tête de page, capsule et barre de
mise en forme, édition directe, cases, panneaux, navigation, icônes, vols,
tuiles Récents, monogrammes). Commits `9180a2e..173264c` (branche `develop`) :
`a305539` (version 1.0.0, installeur), `113ab40` / `00882a9` / `50b5d81`
(Monogramme N), `5c6fd1f` / `a11e540` / `3f95763` (en-tête de page, Richtext,
Récents), `45c572d` / `8bd434d` / `604c87d` / `ab66cb2` (barre de titre,
onglets), `c747d23` / `a849afd` / `c3038d2` (capsule, Animations, indicateur
d'enregistrement), `e7317ce` / `daa049e` / `cf30b96` / `884ddd0` / `11ad619` /
`e99ac72` / `173264c` (édition directe), `17ba3e0` / `075bf46` / `3476381`
(barre d'outils), `bbfbf63` / `6f8f360` / `5656ab4` / `2fccde4` / `2df9a7f`
(animations, vols).

| Décision | Conséquence |
|---|---|
| 30. Édition « Richtext » **directe sur CodeMirror** (marques toujours cachées, plages atomiques, formats en attente) plutôt qu'un éditeur WYSIWYG (ProseMirror / Tiptap) | Le document reste le texte exact du fichier : **fidélité à l'octet conservée** (`fidelity.test.ts`, E2E). La règle « masquer la syntaxe hors du curseur » est **remplacée** : la syntaxe n'est plus jamais dévoilée en Richtext (seules exceptions : clôtures ` ``` ` d'un bloc de code quand le curseur est dedans, image dont l'URL est refusée). Règles d'édition : voir « Édition directe en mode Richtext ». |
| 31. HTML autorisé dans les fichiers pour `<u>…</u>` et `<span style="color:…">…</span>` seulement (révision de la règle « pas de HTML ») | Balises cachées et atomiques en Richtext, texte rendu souligné / coloré ; visibles en Markdown. Couleur acceptée seulement si elle passe `COLOR_RE` (`inline.ts:46` : `#rgb`…`#rrggbbaa`, nom de 3 à 24 lettres, `rgb()` / `rgba()`, `var(--…)`) ; sinon rien n'est écrit et un `<span>` existant n'est pas coloré. Tout autre HTML reste du texte. **Conséquence** : ces balises apparaissent en clair dans les extraits de recherche (l'index et `snippet` lisent le texte brut, comme pour la syntaxe Markdown). |
| 32. Libellés du sélecteur de mode « **Richtext** \| Markdown » | Modes internes (`rich` / `markdown`) et clé `note.editorMode` inchangés ; sélecteurs E2E `.seg button` « Richtext ». Le mot « Riche » n'apparaît plus dans l'interface. |
| 33. Réglage **Animations** : Système / Toujours / Jamais, défaut **Toujours** (même si Windows réduit les animations) | Réglages > Apparence (`data-motion-choice`), mémorisé dans `localStorage` `note.motion` (`system` \| `on` \| `off`, valeur inconnue ⇒ `on`) et écrit sur `<html data-motion>`. `app.css` ramène durées et délais à .01ms pour `off`, et pour `system` sous `prefers-reduced-motion: reduce`. Les animations pilotées en JS (Svelte `out:`, FLIP, vols) consultent `motionReduced()` (`app.svelte.ts:84`). |
| 34. **Barre d'outils fixe en plus de la capsule** ; image et tableau de la maquette omis | `FormatToolbar.svelte` sous l'en-tête de la page principale seulement ; la capsule reste sur une sélection. Image et tableau : pas d'API d'insertion. |
| 35. **Croix d'onglets nettes, toujours visibles** | Glyphe de 8 px, trait de 2 px sur des pixels entiers (SVG 16 px dans un bouton 20×20), info-bulle « Fermer (Ctrl+W) ». |
| 36. **Fenêtre sans cadre** : `"decorations": false` + `"shadow": true` dans `tauri.conf.json` (fenêtre `main`) ; `set_decorations` à l'exécution écarté | Boutons Réduire / Agrandir-Restaurer / Fermer dessinés par l'app (`WindowControls.svelte`, `role="group"` « Fenêtre »). **Snap Layouts perdu** (survol du bouton Agrandir). Permissions ajoutées : `core:window:allow-start-dragging`, `allow-minimize`, `allow-toggle-maximize`, `allow-close` (voir « Sécurité »). |
| 37. Pastille d'espace : **initiale dessinée en monogramme** (style de l'icône) ; emoji conservé | `WsAvatar` affiche l'emoji choisi s'il y en a un, sinon l'initiale sans accent (É → E) dessinée par `Monogram.svelte` (glyphes A-Z et 0-9 de `lib/monogram.ts` : carré `#0A4F52`, traits blancs de 116 aux bouts arrondis, un accent `#7FD3D6`, absent dans la pastille) ; repli en texte hors A-Z / 0-9. `AppLogo` (écran de choix d'espace) réutilise le N. |
| 20 *révisée*. Image en mode Richtext = **bloc** | Voir la décision 20 (import) : toujours affichée, même sous le curseur ; clic = image sélectionnée entière ; Suppr / Retour arrière = image retirée. |

**Barre de titre et fenêtre** (`45c572d`, `ab66cb2`)

- L'en-tête des onglets est la barre de titre : `data-tauri-drag-region="deep"`
  (déplacement, double-clic = agrandir / restaurer), zone vide d'au moins 24 px,
  boutons de fenêtre au coin haut-droit. Sur l'écran de choix d'espace
  (`data-testid="workspace-picker"`), une bande de titre dans le flux, au-dessus
  de la zone qui défile, porte les mêmes boutons.
- Agrandir / Restaurer : l'icône suit `isMaximized()` (un seul appel par image
  pendant un redimensionnement). Fermer = `close()`, donc `onCloseRequested`
  (envoi des modifications en attente, confirmation) ; drapeau « fermeture en
  cours » : un 2e `close()` ou Alt+F4 pendant l'envoi ou la confirmation est
  ignoré.
- Couleur de fond au thème dès l'ouverture (`window_theme.rs`) : la fenêtre
  `main` a `"create": false` et est créée dans `setup` avec la couleur `--bg`
  du thème retenu (réglage `theme`, « Système » : `AppsUseLightTheme` de
  Windows), pour la fenêtre native et la vue WebView2 ; un script
  d'initialisation pose `data-theme` sur `<html>` et le front le garde jusqu'à
  `app.booted`. Plus d'éclair blanc pendant le démarrage de WebView2 (~0,7 à
  1,3 s). La couleur suit le réglage (`set_settings`) et le thème de Windows
  (`ThemeChanged`, réglage « Système »). Le thème natif de la fenêtre n'est pas
  forcé : il fixerait aussi `prefers-color-scheme`, dont dépend « Système ».

**Onglets** (`TabBar.svelte`, `data-testid="tabbar"` ; `8bd434d`, `604c87d`, `ab66cb2`)

- Une seule ligne, onglets rétrécis jusqu'à 72 px (240 au plus) ; la barre
  défile horizontalement (sans barre visible, molette verticale convertie),
  l'onglet actif est ramené en vue, « + » reste hors de la zone qui défile.
- Fond unique `.ind` qui glisse vers l'onglet actif (transform + largeur, .28s
  `cubic-bezier(.2,.8,.2,1)`), recalé sans glissement au redimensionnement.
  Ouverture `tabIn` .24s ; fermeture `tabOut` .18s sur un **fantôme inerte**
  (sans rôle `tab`) gardé ~190 ms : l'onglet est retiré tout de suite de
  `app.layout` (envoi, session et seconde fermeture inchangés).
- Clé stable par onglet (même page ouverte deux fois : le bon onglet se
  replie) ; pas d'animation au chargement de session ni au changement d'espace.
- Raccourcis inchangés (Ctrl+Tab, Ctrl+W, Ctrl+N, Ctrl+K, Ctrl+,) ; l'aide
  « Ctrl+Tab pour changer » est retirée, remplacée par des info-bulles (onglet,
  croix « Fermer (Ctrl+W) », « + » « Nouvelle note (Ctrl+N) »).

**En-tête de page et enregistrement** (`5c6fd1f`, `a849afd`, `c3038d2`)

- Page principale : icône 64 px et titre sur une même rangée, « Modifié… » en
  tête de l'article ; sélecteur d'emoji (`data-testid="emoji-picker"`) posé sous
  cette rangée. Panneau empilé : icône puis titre, comme avant.
- Indicateur à gauche du sélecteur de mode : pendant l'envoi, pastille qui pulse
  (1 s) et « Enregistrement… » ; après un envoi réussi, « Enregistré » avec une
  coche qui se dessine (.3s), jusqu'à la frappe suivante. Page principale
  seulement : `data-testid="save-indicator"` et `role="status"` (seul
  « Enregistré » est annoncé) ; panneaux empilés : visuel seul (`aria-hidden`).

**Capsule de mise en forme** (`FormatPill.svelte`, `data-testid="format-pill"` ; `c747d23`, `c3038d2`, `17ba3e0`)

- En **position fixe** (coordonnées de la fenêtre) : n'est plus découpée par le
  panneau ; suit le défilement, le redimensionnement de la fenêtre et du panneau
  (`ResizeObserver` sur `.scroll`) ; masquée quand la sélection sort du panneau
  (aussi en largeur) ; sélection juste sous le haut du panneau ⇒ capsule
  **sous** la sélection ; reste dans la fenêtre, largeur dépliée mémorisée.
- Boutons : Gras, Italique, Souligné, Barré, Lien vers une page, Surligner,
  Commenter (`pill-comment`) ; « ⋯ » : Titre 1, Titre 2, puces, tâches,
  Citation, Code (cascade).
- Animations : entrée `pillIn` .22s, sortie `pillOut` .14s, glissement à rebond
  de `left` / `top` (pas au premier positionnement ni pendant le défilement).

**Barre d'outils** (`FormatToolbar.svelte`, `data-testid="format-toolbar"`, `role="toolbar"` ; `17ba3e0`, `075bf46`, `3476381`)

- Style de bloc (Paragraphe, Titre 1 à 3, Citation, Bloc de code :
  `block-select` + liste `block-menu`, `role="listbox"`) | B I U S | lien,
  surlignage, couleur (`color-button` + `color-palette` : Rouge, Orange, Jaune,
  Vert, Turquoise, Bleu, Violet, Gris, « Aucune ») | puces, numérotée, tâches |
  citation, code, séparateur (`---`).
- Active dans les deux modes (en Markdown, elle écrit la syntaxe). Boutons
  enfoncés et libellé du menu suivent le curseur (`onCursor`, sélection vide
  comprise) ; les boutons ne prennent pas le focus à la souris.
- Clavier : *roving tabindex* (flèches, Début, Fin) ; menu de style : les
  flèches l'ouvrent et déplacent la surbrillance, seuls Entrée / Espace / clic
  appliquent ; palette : ←/→, ↑/↓ par rangée de 4 ; Échap dans la palette ⇒
  focus au bouton Couleur, ailleurs ⇒ focus à l'éditeur. Bouton Couleur en
  motif *disclosure* (`aria-controls`, pas d'`aria-haspopup`).
- Grisée tant que le focus est dans l'éditeur d'une **autre colonne** (panneau
  empilé) ; si elle se grise avec le focus dedans, focus rendu à l'éditeur.
- Orange, jaune et gris assombris : contraste ≥ 3:1 sur `--bg` et `--surface`,
  thèmes clair et sombre (testé dans `format-toolbar.test.ts`).

**Panneaux, navigation, icônes, vols** (`bbfbf63`, `6f8f360`, `5656ab4`, `2fccde4`, `2df9a7f`)

- Panneau empilé : `paneIn` .34s à l'ouverture **par l'utilisateur seulement**
  (`app.paneEnter` ; ni au changement d'onglet ni au chargement) ; à la
  fermeture, retrait immédiat de l'état et copie inerte à largeur figée
  (`data-ghost`, sans rôle, libellé ARIA ni testid) qui se replie (`paneOut`
  .22s).
- Navigation (`data-testid="sidebar"`) et dos (`data-testid="spine"`) dans un
  même conteneur dont la largeur s'anime (.32s), fondus croisés ; pas d'animation
  tant que la session n'est pas chargée.
- Contenu de la page principale qui glisse selon le sens du changement d'onglet
  (`inR` / `inL` .22s, `slideDirection`).
- Sélecteur d'emoji déplié depuis l'icône (`pickIn` .2s) ; emoji choisi qui
  **vole** (`lib/fly.ts` : fantôme fixe, cible remesurée à chaque image,
  `easeOutCubic`, 380 ms) jusqu'à l'icône de la page ou du dossier, masquée
  pendant le vol (masquage compté `data-fly-*`). L'icône est enregistrée
  **d'abord**, au clic, dans l'espace du clic (`app.setIcon(W, …)` renvoie
  `true` si réussi) ; la cible reste masquée jusqu'à la fin de l'enregistrement
  (borne 15 s, filet du trajet = durée + 4 s), puis rebondit (`bounce` .42s)
  seulement si l'enregistrement a réussi et que l'icône change. Toutes les
  occurrences de l'icône (onglet, fil d'Ariane, tuiles, arbre, dos) pulsent
  (.45s) quand la même page change d'icône.
- Texte d'un lien suivi (ou d'un « Lié depuis » / « Dans ce dossier ») qui vole
  jusqu'au titre du panneau ouvert ; source oubliée si l'on tape entre-temps.
- Tuiles Récents : FLIP au réordonnancement et apparition (`scale` .9 → 1,
  320 ms), appui (.12s).
- Tout est instantané si `motionReduced()`.

### Édition directe en mode Richtext

`richEdit.ts`, `inline.ts`, `livePreview.ts`, `format.ts`, `linkBubble.ts` ;
tests `rich-edit.test.ts`, `markdown.test.ts`, `fidelity.test.ts`.

- **Marques cachées et atomiques** (`EditorView.atomicRanges`) : le curseur les
  saute ; il ne se place jamais avant un préfixe de bloc caché.
- **Retour arrière / Suppr** sautent une marque cachée au lieu de l'effacer en
  morceaux. En début de contenu, Retour arrière retire le préfixe de bloc
  (titre, citation, puce, case) ; sur une puce imbriquée, il désindente
  d'abord. Suppr en fin de ligne fusionne la ligne suivante sans son préfixe.
  Jonction de deux formats (`**a**` / `**b**`) : une espace seulement si les
  marques se colleraient (même caractère d'emphase ou de code). Plusieurs
  curseurs : chaque préfixe est traité.
- **Paires de marques** : une suppression à cheval sur un format garde la
  paire ; un format vidé perd ses marques ; une espace en bord de gras, italique,
  barré ou surligné passe hors des marques (`**a **` n'est pas du gras), la
  frappe suivante rejoint le format.
- **Formats en attente** : Ctrl+B (etc.) ou un bouton sans sélection, puis
  frappe ⇒ `**texte**`, curseur à l'intérieur. Un caractère de marque tapé
  (`*`, `_`, `` ` ``, `#`…) est **échappé** (`\*`, barre oblique cachée et
  atomique) et le format est gardé ; `_` entre deux lettres n'est pas échappé ;
  collée à une lettre, une ponctuation passe avant les marques (règle de flanc
  CommonMark) ; dans un code ou un lien wiki, contenu littéral.
- **Entrée** sur une puce vide : sortie de liste (dans une citation, on reste
  dans la citation) ; sur une puce imbriquée vide : désindente d'abord. Préfixe
  posé sur une ligne vide : curseur après le préfixe (« 1. A »).
- **Plusieurs blocs** : format et couleur posés ligne par ligne, après le
  préfixe (titres, listes, citations) ; blocs de code, soulignements Setext,
  séparateurs, tableaux et blocs HTML exclus ; barre oblique finale (saut de
  ligne dur) laissée hors des marques. Le frontmatter n'atteint jamais
  l'éditeur (retiré par note-core, `frontmatter.rs` `parse`) : un `---` en
  ligne 1 est une règle.
- **Couleur et souligné** (`htmlMark`, `format.ts`) : d'après les balises
  appariées de l'arbre seulement (jamais dans du code ni après `\`). La zone
  touchée est recalculée caractère par caractère puis réécrite en plages
  maximales ; seules des balises changent, jamais le texte. Souligné : retiré
  si tout le texte sélectionné l'est, sinon un seul `<u>` sur l'union (pas
  d'empilement, `a<u>b</u>c` ⇒ `<u>abc</u>`) ; partie d'un texte souligné :
  `<u>a</u>bc<u>d</u>`. Couleur : remplace toutes celles de la sélection
  (couches imbriquées comprises), spans adjacents de même couleur fusionnés,
  même couleur sur une partie d'un span de même couleur ⇒ rien (couleurs
  comparées sans casse ni espaces, `#f00` = `#ff0000` ; texte déjà de cette
  couleur : sa balise d'origine est gardée, `color:Red` n'est pas réécrit en
  `color:red`). Sélection qui commence ou finit dans une marque (mode
  Markdown : `b*` dans `a **b** d`, `b](u` dans `a [b](u) d`) : la borne est
  élargie à toute la marque (`alignToMarks`), jamais de balise écrite dedans
  (`b*` ⇒ `a **<u>b</u>** d`, `*b** d` ⇒ `a <u>**b** d</u>`) ; sélection
  entièrement dans une marque ⇒ rien. HTML toujours bien
  imbriqué : une plage qui ne contiendrait qu'une marque d'un autre élément
  (balise de l'autre type, `**`, `[` / `](url)` d'un lien) est coupée à cette
  marque, balises posées dedans et dehors (`a [lnk](x)`, sélection `a ln` ⇒
  `<u>a </u>[<u>ln</u>k](x)` ; `<u><span>ABCD</span></u>`, souligné retiré sur
  BC ⇒ `<span><u>A</u>BC<u>D</u></span>`) ; code, lien wiki, image et
  échappement ne sont jamais coupés (partie sélectionnée : laissés tels quels).
  Balise `<u>` / `<span>` orpheline (ou span non reconnu) : jamais dans une
  plage, gardée telle quelle, aucune balise posée ne s'y apparie. Barre
  d'outils : souligné et couleur actifs selon le même prédicat (tout le texte
  sélectionné porte le format).
- **Blocs** (`setBlock`) : paragraphe, H1-H3, citation (imbriquée gardée), bloc
  de code ; un titre Setext est converti (curseur sur le soulignement compris,
  ligne vide gardée avant la ligne suivante). Séparateur (`insertRule`) : jamais
  dans un bloc de code, ferme d'abord un bloc jamais fermé (au niveau de la
  citation ou de la liste), réutilise la ligne vide suivante.
- **Bulle de lien** (`.cm-link-bubble`) : curseur dans `[texte](url)` ou
  `[[Cible|alias]]` ⇒ champ « Adresse du lien » / « Page liée » (Entrée ou perte
  du focus appliquent, Échap annule), « Ouvrir », « Retirer » ; focus du champ
  seulement à l'ouverture par `link()` ; masquée hors focus.
- **Image en bloc** (décision 20 révisée) : `img.cm-md-img` toujours affichée ;
  clic ⇒ image sélectionnée entière (`cm-md-img-selected`, même `<img>`) ;
  Suppr / Retour arrière sur une image seule sur sa ligne ⇒ image et ligne
  retirées (`deleteImageLine`).
- **Cases à cocher** : case 18 px rayon 5, coche SVG tracée
  (`stroke-dashoffset` .22s après .06s), barré qui traverse le texte (.3s après
  .12s) sur chaque ligne visuelle d'une tâche longue (fond porté par
  `.cm-task-strike`, en ligne dans `.cm-task-text` qui est un élément flex,
  `box-decoration-break: clone`), pression `scale(.88)` ; la bascule met à jour le même élément
  (`updateDOM`) ; `aria-label` « Tâche faite » / « Tâche à faire ». Ligne de
  tâche en flex **sans `gap`** (les tampons de widget de CodeMirror et les
  marques cachées en tête du texte sont des éléments flex) : case alignée sur
  le texte des paragraphes, écart de 12 px porté par la case (`app.css`).
- **Raccourcis** : Ctrl+B gras, Ctrl+I italique, Ctrl+E code, Ctrl+Maj+X barré,
  Ctrl+Maj+H surlignage (`editor.ts:100-104`) ; pas de raccourci pour le
  souligné.
- **Performances** : éléments en ligne bornés au bloc feuille (40 lignes autour
  du point), mis en cache par état ; balises `<u>` / `<span>` repérées par
  balayage du texte et appariées dans tout le bloc ; le test vérifie que le
  parcours de l'arbre reste borné à ces 81 lignes (paragraphe de 5 000 lignes),
  sans mesure de temps.

### Import de fichiers depuis l'Explorateur (décisions du 21/11/2026)

**Codée** (lots 1 à 6) :

| Lot | Commit | Contenu |
|---|---|---|
| 1a, 1b | `009257a` | Pièces jointes dans l'arbre : scan, watcher, renommage, suppression, ordre (`.note/attachments.json`). |
| 2 | `a973647` | Liens vers les pièces jointes (`LinkKind::Attachment`), réécrits au déplacement / renommage. |
| 4a | `92b1c24` | Front : `ui/src/lib/dropGuard.ts` laisse passer `Files` dans les zones `[data-file-drop]` et refuse le reste (la WebView ne navigue plus vers le fichier) ; `fileDrop.ts` = côté page du message WebView2. |
| 3, 4b | `ea177b6` | Commandes `import_files`, `attach_files`, `cancel_import` ; événement `import-progress` ; erreur `invalidImport` ; transport WebView2 (`src-tauri/src/drops.rs`, `webview_drop.rs`) ; import côté Rust (`crates/note-core/src/import.rs`, `FsPageStore::import` dans `store.rs`) ; branchement front (arbre et éditeur, progression avec « Annuler », toast récapitulatif : `app.svelte.ts` `importDropped` / `attachDropped`, `importJobs.ts`, `editorDrop.ts`). |
| 5a, 5b | `b7d123c` | Protocole d'aperçu `noteatt` (`src-tauri/src/attachments.rs`, enregistré `lib.rs:139`) ; `open_attachment` / `reveal_attachment` (`commands.rs:277`, `286`) avec `tauri-plugin-opener` côté Rust seulement ; clic sur une pièce jointe, menu « Ouvrir » / « Afficher dans l'Explorateur », « Fichier introuvable ». |
| 6 | (après `b7d123c`) | Scénarios E2E réels : dépôts simulés par CDP `Input.dispatchDragEvent` (voir « E2E (app réelle) »). |

**Non faite** : la vérification manuelle du vrai glisser depuis l'Explorateur,
que l'utilisateur a choisi de passer (voir « Points ouverts »).

**Comportements du lot 5 (relecture)** :

- **Clic sur une image affichée en mode « Richtext »** : *révisé le 23/11/2026
  (`cf30b96`, décision 20 révisée)* : l'image est sélectionnée entière
  (`cm-md-img-selected`), la syntaxe n'est jamais montrée. L'image ne
  s'ouvre **pas** depuis l'éditeur : l'ouverture passe par l'arbre ou par un lien
  texte `[…](…)` (décision de conception, 22/11/2026).
- **Garde double-clic** : dans l'arbre, le 2e clic d'un double-clic (`e.detail` 2)
  est ignoré (`TreeItem.svelte:79`) ; en plus, un verrou par id dans
  `app.activateAttachment` (`app.svelte.ts:916-928`) empêche une seconde ouverture
  tant que la première n'a pas répondu.
- **Lien vers un fichier absent** : un lien Markdown dont la destination a une
  extension autre que `.md` (`linkedFileName`, `ui/src/lib/linkTarget.ts` :
  extension de 1 à 8 lettres ou chiffres, **au moins une lettre**, donc
  `Budget v1.2` ou `Dr. Martin` restent des titres de page) et qui ne se résout
  pas ⇒ toast « Fichier introuvable : <nom> » (`app.svelte.ts:568-575`), jamais
  de proposition de créer une page. Sans extension (ou `.md`) : proposition de
  création, comme avant. Fichier disparu entre-temps à l'ouverture (`notFound`)
  ⇒ même toast, puis arbre relu (`app.svelte.ts:967`).
- **Protocole `noteatt`** (`src-tauri/src/attachments.rs`) : **`GET` seulement**
  (`handle_request`, l.296 : toute autre méthode ⇒ 404 sans lecture) ; image de
  **64 Mio** au plus (`MAX_PREVIEW_BYTES`, l.31, testé avant et pendant la
  lecture, l.282-289) ; **8 lectures simultanées** au plus
  (`MAX_CONCURRENT_PREVIEWS`, l.36, sémaphore pris avant la lecture, `lib.rs:142`) ;
  segments décodés une seule fois, chemin canonisé et vérifié sous la racine,
  puis **revérifié par le handle** du fichier ouvert (`final_path`,
  `GetFinalPathNameByHandleW`, l.213 ; `read_preview`, l.271-281 : racine, noms
  masqués, attributs, type) ; tout refus ⇒ 404 au corps vide.

Vocabulaire : **page** = `.md` (frontmatter, comme aujourd'hui) ; **pièce
jointe** = tout autre fichier copié dans le workspace, sans frontmatter et
**sans note compagnon** ; **nom réservé** = nom que le scanner n'affiche pas (décision 26, liste exacte dans « Précisions de codage » ci-dessous) ; `is_page_file` (`scanner.rs:94`) s'appuie sur `is_hidden_file_name` (`attachment.rs:84`). Toutes les règles valent avec ou sans
Maj, sauf mention contraire.

| Décision | Conséquence pour l'implémentation |
|---|---|
| *Base.* Copie par défaut ; **Maj** enfoncée au relâché = déplacer | Lu sur l'événement DOM `drop` (`e.shiftKey`), transmis à la commande (`mode: "copy" \| "move"`). Déplacer = copier, vérifier (taille identique), puis supprimer la source **seulement si** la copie a réussi (jamais de suppression sur échec ; `rename` direct possible sur un même volume). |
| *Base.* `.md` déposé dans l'arbre ⇒ page | Copié à l'emplacement visé (parent + index calculés comme le glisser interne, en mode « cible seule », voir *Front*), frontmatter complété (`id`, `icon`, `sortOrder`, dates) comme une page créée (`import_page_file`, `store.rs:1946`). |
| *Base.* Autre fichier déposé dans l'arbre ⇒ pièce jointe, **sans note compagnon** | Fichier copié tel quel (octets intacts) dans le dossier visé ; aucun `.md` créé à côté. Affiché dans l'arbre comme nœud « pièce jointe » (icône selon l'extension). |
| *Base.* Déposé sur l'éditeur ⇒ copie + lien inséré — décidé le 21/11/2026 (question 22) | Pièce jointe copiée dans le **dossier du `.md` réel** de la page ouverte : son dossier pour une page simple, `dossier/` (à côté de `_index.md`) pour une page-dossier. Lien relatif calculé depuis ce fichier, destination **toujours entre `<…>`** : `![nom](<chemin>)` pour une image (décision 20), `[nom](<chemin>)` sinon (forme lue par `parse_md_dest`, `links.rs:234-236` ; pas de `%20` à produire, et un nom Windows ne contient jamais `>`). Plusieurs fichiers : ordre du dépôt, **un lien par ligne**. |
| *Relecture.* Source refusée : le workspace lui-même, un dossier qui le **contient**, ou un fichier / dossier **déjà dedans** | Comparaison sur chemins canonisés, avant toute copie ; refus fichier par fichier (`failed`, `kind: "invalidImport"`), avec ou sans Maj. Pas de « déplacement interne » déguisé : on passe par le glisser de l'arbre. |
| *Relecture.* Liens symboliques et jonctions | Jamais suivis : seuls ces deux types sont refusés (`symlink_metadata().file_type().is_symlink()`, qui sous Windows ne retient que liens symboliques et jonctions). Tout autre point d'analyse (`FILE_ATTRIBUTE_REPARSE_POINT`) n'est **pas** refusé : les fichiers OneDrive (même « en ligne seulement », téléchargés pendant la copie) sont importés comme les autres. Ni à la racine du dépôt ni dans un dossier déposé : ignorés et listés dans `failed` (`invalidImport`). — décidé le 21/11/2026 (question 25) |
| *Relecture.* Maj sur un **dossier** | Suppression de la source **fichier par fichier**, seulement pour les fichiers copiés **et vérifiés** (taille identique), puis élagage des dossiers devenus vides (de bas en haut, `remove_dir` seul). **Jamais `remove_dir_all`** : ce qui n'a pas été importé (échec, nom réservé, lien) reste en place. |
| *Relecture.* Source verrouillée / en lecture seule après une copie réussie | Fichier compté dans `imported` avec l'avertissement « source non supprimée » (champ `warning`) ; jamais dans `failed`. |
| *Relecture.* Collision de nom (page ou pièce jointe) | Suffixe automatique comme les pages (`make_unique`, `filename.rs:137` : « Nom (2).ext »), comparé à **tous** les fichiers et dossiers du dossier cible, sans casse (`existing_names`, `store.rs:872` : tous les noms du dossier, plus ceux réservés par un import en cours, l.883-885). Le nom final est renvoyé dans `imported` et sert au lien inséré. |
| *Relecture.* `_index.md` déposé directement | Page ordinaire, **renommée** par suffixe même sans collision (« _index (2).md ») pour ne pas devenir le contenu du dossier visé. |
| *Relecture.* Nom réservé déposé directement | Refusé dans `failed` (`invalidImport`) : il serait invisible. Dans un dossier déposé, ignoré sans bruit, comme le scanner. |
| 9. Transport : **garder `"dragDropEnabled": false`** — *validée par un essai simulé (21/11/2026, code retiré), puis par les E2E (lot 6 : dépôts simulés par CDP, arbre et éditeur) ; vrai glisser depuis l'Explorateur NON vérifié à la main (choix de l'utilisateur, voir « Points ouverts »)* | `true` casserait le glisser de texte dans CodeMirror (wry remplace la cible OLE de WebView2, cf. wry `drag_drop.rs`) et l'événement Tauri ne porte pas Maj. Donc : la page, sur `drop`, envoie `e.dataTransfer.files` par `chrome.webview.postMessageWithAdditionalObjects` ; côté Rust, un handler `WebMessageReceived` (webview2-com, via `with_webview`) lit `ICoreWebView2File::Path()` et range les chemins dans un `DropRegistry` sous un **`dropId` à usage unique** qui expire après **60 s**. Le handler : vérifie `args.Source()` (origine de l'app, dev compris, sinon ignoré) ; ne range que des `ICoreWebView2File` (le reste est ignoré) ; **ignore** un `dropId` déjà présent (pas d'écrasement) ; plafonne les dépôts en attente (**16**, confirmé, décision 27 ; les plus anciens expirés d'abord ; au-delà, ignoré). La page appelle ensuite la commande d'import avec ce `dropId`. **Jamais de chemin arbitraire venant de la page** : un `dropId` inconnu, expiré ou déjà consommé ⇒ toute la commande échoue en `invalidInput`. Essai (dépôt simulé par CDP `Input.dispatchDragEvent`) : le glisser de texte CodeMirror reste intact, les `invoke` Tauri marchent avec le handler en plus, les chemins reviennent absolus et accents conservés. |
| 10. `.md` déposé sur l'éditeur ⇒ page **sœur** de la page ouverte + lien — décidé le 21/11/2026 (question 22) | Page créée dans le même dossier disque que la pièce jointe ci-dessus (page simple : même parent ; page-dossier ouverte : dans `dossier/`, donc enfant d'elle), en dernier parmi les frères. Lien produit par la **fabrique du résolveur** (extraite : `page_link_for`, `links.rs:747`, même forme `[[…]]` que la réécriture de `build_rewrite`, `links.rs:765` ; utilisée par `finish_import`, `store.rs:1885` : titre, sinon forme chemin depuis la racine, la première qui se résout vers la nouvelle page depuis la page ouverte), jamais `[[Titre]]` construit à la main. Plusieurs `.md` : ordre du dépôt, un lien par ligne. |
| 11. Lien inséré **au point de dépôt** | Position CodeMirror `view.posAtCoords({x, y})` de l'événement `drop` (repli : curseur courant si `null`) ; une seule transaction pour tous les liens d'un dépôt (un Ctrl+Z les retire tous). Le texte passe ensuite par l'autosave normal. |
| 12. Liens vers les pièces jointes **réécrits** au déplacement / renommage (de la pièce jointe, ou d'un dossier qui la contient), **dans cette tâche** | Le blocage était dans le **parseur** (fait, lot 2, `a973647`) : `parse_links` sautait `![…](…)` et ne gardait que les destinations `.md` ; il repère maintenant l'image (`links.rs:333`) et choisit le type d'après la destination (`links.rs:370-381`) ; `LinkKind` (`links.rs:17-25`) a `Wiki` / `Markdown` / `Attachment`, et `PageLink.target` (`links.rs:42`) vise une page ou une pièce jointe. Fait : `LinkKind::Attachment` pour `[t](chemin)` **et** `![t](chemin)` dont la destination n'est ni externe (`is_external`, `links.rs:257`) ni `.md` ; le `!` est conservé à la réécriture ; destination lue avec ou sans `<…>` (`parse_md_dest`), `%xx` décodé (`percent_decode`), relative au dossier du `.md` source, normalisée (`normalize`, `links.rs:481`), comparée sans casse ; `target` = id de la pièce jointe. Pas de `[[…]]` vers une pièce jointe : lien Markdown seulement (`[…](<…>)`, `![…](<…>)` pour une image) — décidé le 21/11/2026 (question 24). `LinkResolver::new` (`links.rs:525`) indexe aussi les pièces jointes par chemin ; `LinkSnapshot` (`store.rs:267-270`) porte donc l'**ancien** chemin, et le résolveur d'après le **nouveau** ; `rewrite_after_structure` (`store.rs:1094`) traite `Attachment` comme `Markdown` (réécrit seulement si le lien était valide par chemin) ; `rewrite_prefix` (`store.rs:907`) déplace aussi les chemins des pièces jointes sous le préfixe. Pages modifiées annoncées par `pages-rewritten`. |
| 13. Dossier qui ne contient **que** des pièces jointes : **affiché** | Dossier **synthétique**, sans `_index.md` écrit (le scanner n'écrit rien, `scanner.rs:17`) : créé dans `scan_dir` (`scanner.rs:142-168`), retiré seulement s'il n'a **ni page ni pièce jointe** en dessous (`scanner.rs:219-222`). Dossiers vides, ou ne contenant que des noms réservés : toujours masqués. Compteur du dossier = nœuds affichés (pages + pièces jointes), **pas** `count_other_files` (`store.rs:2243`, qui compte aussi les fichiers des dossiers cachés, `store.rs:2255-2257`). `delete_preview` (`store.rs:2372-2393`) aligné : pièces jointes listées comme nœuds supprimés, `otherFiles` = le reste seulement. |
| 14. Dossier déposé ⇒ **import récursif immédiat** | `.md` ⇒ pages ; sous-dossiers ⇒ dossiers-pages avec `_index.md` créé (repris s'il existe dans la source : son texte devient le contenu du dossier-page, son en-tête (frontmatter) est relu, et un `id` déjà utilisé dans le workspace est remplacé par un nouveau ; frontmatter complété) ; autres fichiers ⇒ pièces jointes ; noms réservés ignorés comme par le scanner (`is_scanned_dir`, `is_page_file`) ; liens symboliques et jonctions : voir plus haut. Même règle d'échec que la décision 18, fichier par fichier. — décidé le 21/11/2026 (question 23) |
| 15. Exécutables : importés, **jamais lancés** depuis l'app | **Liste blanche** côté Rust (*décidé le 21/11/2026 (question 21)*) des extensions ouvertes avec l'application système : `png jpg jpeg gif webp bmp avif`, `pdf`, `txt csv`, `docx xlsx pptx odt ods odp`, `mp3 wav m4a mp4 webm`. Tout le reste (dont `svg`, `html`, macros `docm`/`xlsm`, scripts, `.lnk`) : seulement « Afficher dans l'Explorateur » (`reveal_attachment`). Nom normalisé avant le test (points et espaces finaux retirés, comme Windows, puis minuscules). `open_attachment(W, id)` reçoit un **id** du workspace, jamais un chemin, et revérifie que le chemin canonisé est sous la racine canonisée du workspace actif. Aucune ouverture n'est décidée par le front. |
| 16. Aperçu par un **protocole interne** `noteatt` | `register_asynchronous_uri_scheme_protocol` (`lib.rs:139`, fait, `b7d123c`) ; URL `http://noteatt.localhost/<workspaceId>/<chemin>` (WebView2 sert un schéma personnalisé en `http://<schéma>.localhost`, comme `asset` déjà dans la CSP, `tauri.conf.json:26`). Refus (404) si `<workspaceId>` n'est plus l'actif, si le chemin décodé et canonisé sort de la racine (`..`, lien symbolique, jonction) ou vise `.note/`. `Content-Type` tiré d'une **liste fermée** d'extensions (les images de la décision 20), 404 sinon ; `X-Content-Type-Options: nosniff` ; SVG avec `Content-Security-Policy: sandbox; default-src 'none'`, servi **seulement via `<img>`** (jamais `<iframe>`, `<object>` ni navigation). CSP (`csp` et `devCsp`, `tauri.conf.json:26-27`) : ajouter `http://noteatt.localhost` à `img-src` ; `connect-src` inchangé. |
| 17. Pièces jointes **mêlées aux pages et réordonnables** | `sortOrder` dans `.note/attachments.json`, `{ "<chemin relatif au workspace, séparateur />": { "sortOrder": n } }`, écrit de façon atomique comme `favorites.json` (`write_favorites`, `dotnote.rs:63-72`, par `atomic_write`, `fsutil.rs:305`). **Clé = chemin relatif**, mise à jour par l'app à chaque déplacement / renommage (de la pièce jointe ou d'un dossier parent) et suppression ; entrées orphelines jamais purgées au chargement ni au rescan, seulement à une écriture de l'app et si leur fichier est absent à ce moment (`store.rs:768`) ; une pièce jointe déplacée **hors de l'app** perd sa place (accepté : ordre par défaut d'une page sans `sortOrder`). L'id **uuid v5** (chemin relatif en minuscules, espace de noms fixe de l'app) n'est jamais stocké : recalculé au scan, il sert à la sélection, à `app.expanded` et au glisser interne. Feature `v5` ajoutée à `uuid` (`Cargo.toml:20`, fait). `children_sorted` (`store.rs:845`), `sibling_key` (`store.rs:333`) et `next_sort_order` (`store.rs:858`) traitent pages **et** pièces jointes ; `reorder` / `move_page` (`store.rs:76-78`) acceptent leurs ids. `renumber` (`store.rs:1023`, appelé par `reorder_op`, `store.rs:1568`, l.1581) parcourt l'ordre mêlé : il écrit d'abord le frontmatter des pages modifiées (comme aujourd'hui, une à une, arrêt à la première erreur d'E/S, `store.rs:1051`), **puis** `attachments.json` en une écriture. Échec sur une page : erreur renvoyée, `attachments.json` non écrit, pages déjà écrites gardent leur nouvel ordre. Échec sur `attachments.json` : erreur `io`, pages déjà renumérotées, ordre des pièces jointes relu depuis le disque (pas de divergence cache / disque). Dans les deux cas le front relit l'arbre ; l'ordre peut rester mêlé jusqu'au prochain glisser. |
| 18. Échec **partiel** : chaque fichier à part | Un échec n'annule pas les autres (pas de rollback global). Rapport : `{ imported: [{ id, name, kind: "page" \| "attachment" \| "folder", warning: string \| null }], failed: [{ name, kind: ErrorKind, message }], cancelled: boolean }` (`name` = nom final pour `imported`, nom source pour `failed`). Le front affiche **un** toast récapitulatif des échecs et avertissements, puis relit l'arbre. |
| 19. Gros fichiers : copie **par blocs, annulable, avec progression** | Copie dans un temporaire (`TMP_PREFIX`, ignoré par le scanner) par blocs, puis renommage. Progression : **nouvel événement** `import-progress` `{ workspaceId, dropId, file, done, total }` (octets), à ajouter à « Événements » et aux bindings au codage. `cancel_import(W, dropId)` supprime le temporaire en cours, **garde** les fichiers déjà importés (et, en Maj, n'en supprime plus aucune source) ; la commande d'import renvoie alors un rapport **partiel** (`cancelled: true`, fichiers non traités absents), pas une erreur. |
| 20. Images **affichées en mode « Richtext »**, dans cette tâche — *révisée le 23/11/2026 : l'image est un bloc* | Formats : `png`, `jpg` / `jpeg`, `gif`, `webp`, `svg`, `bmp`, `avif`. Widget CodeMirror (décoration de remplacement) pour `![…](chemin relatif)` (avec ou sans `<…>`), servi par le protocole de la décision 16 ; en mode « Markdown », la syntaxe reste visible. Le texte du fichier n'est jamais modifié par l'affichage (`fidelity.test.ts` ; E2E : `.md` identique à l'octet après Richtext ⇒ Markdown ⇒ Richtext). ~~Clic sur l'image : place le curseur sur sa ligne (syntaxe visible)~~ **Révision (`cf30b96`)** : image toujours affichée, même sous le curseur ; **clic** ⇒ image sélectionnée entière (`cm-md-img-selected`), syntaxe jamais montrée ; **Suppr / Retour arrière** ⇒ image et ligne retirées. Le clic n'ouvre toujours rien ; l'ouverture passe par l'arbre ou un lien texte (décision de conception, 22/11/2026 ; vérifié par l'E2E). |
| 26. Fichiers cachés ou système de Windows, et noms commençant par `~$` (verrous Office) | Attributs `FILE_ATTRIBUTE_HIDDEN` / `FILE_ATTRIBUTE_SYSTEM` (ex. `desktop.ini`, `Thumbs.db`) ou nom `~$…` : **noms réservés** (voir « Vocabulaire ») : masqués dans l'arbre, ignorés à l'import d'un dossier (sans bruit), refusés en dépôt direct (`failed`, `invalidImport`) comme les autres noms réservés. Le watcher ne les retient pas : aucun `tree-changed` à leur ajout, retrait ou renommage. — décidé le 21/11/2026 (question 26) |
| 27. Plafond de 16 dépôts en attente (décision 9) | Confirmé : **16** dépôts en attente, valeur retenue. Retiré des points ouverts. — décidé le 21/11/2026 (question 27) |
| 28. Renommer une pièce jointe | Le nouveau nom remplace le **nom complet**, extension comprise. Le champ présélectionne le nom **sans** son extension ; un avertissement est affiché si l'extension change (`rename_attachment`). — décidé le 21/11/2026 (question 28) |
| 29. Clic sur une pièce jointe (arbre ou lien dans l'éditeur) | Extension dans la liste blanche (décision 15) : ouverture avec l'application système (`open_attachment`). Sinon : « Afficher dans l'Explorateur » directement (`reveal_attachment`). Les deux actions restent dans le menu contextuel. — décidé le 21/11/2026 (question 29). *Codé (`b7d123c`)* : image affichée en mode « Richtext » exclue (un clic la sélectionne, décision 20 révisée) ; double-clic = une seule ouverture ; lien vers un fichier absent (extension autre que `.md` : lettres ou chiffres, au moins une lettre) ⇒ « Fichier introuvable » (voir « Comportements du lot 5 » plus haut). |

**Précisions de codage (lots 1a et 1b, `009257a`)**

- **Noms masqués (décision 26)**, dans `crates/note-core/src/attachment.rs`. Même prédicat au scan (`scanner.rs:94`, `106`) et au watcher (`watcher.rs:99-116`) :
  - fichiers (`is_hidden_file_name`, l.84) : noms commençant par `.` (dont `.~note-`, `TMP_PREFIX`), noms `~$…` (verrous Office), temporaires Office `~….tmp` (`is_office_temp`), `desktop.ini`, `Thumbs.db`, `ehthumbs.db` (casse indifférente, l.76-78) ; et, pour les fichiers seulement, attributs Windows caché et système (`has_reserved_attributes`, l.110-114) ;
  - dossiers (`is_hidden_dir_name`, l.92) : les mêmes noms, plus les dossiers techniques `node_modules`, `.git`, `target`, `bin`, `obj` (`TECHNICAL_DIRS`, l.62, casse indifférente), masqués avec tout leur contenu (« masqués comme avant », décision de l'utilisateur). Un **fichier** nommé `bin` ou `obj` reste une pièce jointe (test l.221-223).
- **Noms produits par l'app.** `unmask_name` (`attachment.rs:102-105`) préfixe `_` un titre de page (`filename.rs:115`) ou de dossier (`filename.rs:122`) qui serait masqué : `~$50 budget` → `_~$50 budget.md`, `bin` → `_bin`.
  - Renommer une pièce jointe vers un nom masqué (dont `desktop.ini`), ou vers `.md` / `_index.md`, est refusé : `CoreError::InvalidName` (`store.rs:1442-1452`), mappé en `invalidInput` (`src-tauri/src/error.rs:87`).
  - Noms Windows réservés pour une pièce jointe (`attachment_file_name`, `filename.rs:75-103`) : `_` inséré après le radical, extension gardée (`con.png` → `con_.png`) ; coupe à 200 unités UTF-16 sur le radical seulement (`filename.rs:17`, `89`) ; une « extension » de plus de 32 unités n'en est pas une (`filename.rs:52`).
- **Décision 17** (`store.rs:486-514`, `736-751`) : le chargement lit `attachments.json`, met de côté les clés orphelines sans les purger, et n'écrit jamais le fichier. Une écriture déclenchée par l'app purge une clé orpheline seulement si son fichier est absent à ce moment (`store.rs:749`). Un fichier illisible est sauvegardé en `.bak` avant réécriture (`store.rs:739-744` ; test `tests/attachments.rs:151-156`).
- **`DeletePreview.attachments`** (`store.rs:151-157`, `dto.rs:369-375`) : ids des pièces jointes parmi `pages`. `pages` contient toujours **tous** les nœuds supprimés, pages et pièces jointes. Pour une pièce jointe seule : `pages = [id]`, `attachments = [id]` (`store.rs:1715`). `otherFiles` ne compte que le reste.
- **Commandes** `rename_attachment(W, id, name)` (nom complet, extension comprise) et `delete_attachment(W, id)` (`src-tauri/src/commands.rs:250-264`, enregistrées `lib.rs:53-54`). L'id d'une pièce jointe étant le uuid v5 de son chemin, **renommer ou déplacer une pièce jointe lui donne un nouvel id** : `rename_attachment` renvoie la pièce jointe sous ce nouvel id, et le front relit l'arbre.

**Précisions de codage (lots 3 et 4b, `ea177b6`)**

- **Déplacement (Maj)**, `import.rs` (`HeldSource`, l.224-318) et `store.rs` (`remove_source`, l.1717) :
  - La source est ouverte sans partage d'écriture (`FILE_SHARE_READ | FILE_SHARE_DELETE`, droit `DELETE`, `import.rs:242`) pendant la copie. Son empreinte (taille, date) est revérifiée (`unchanged`, `import.rs:270`), puis la suppression se fait par ce handle (`remove`, `import.rs:291`).
  - Source déjà ouverte en écriture ailleurs : lue en partage, jamais supprimée. Source modifiée, ou copie non vérifiée (taille écrite, lue et d'ouverture différentes, `copy_chunked`, `import.rs:411`) : importée, source gardée, avertissement `WARN_SOURCE_KEPT` (« source non supprimée », `import.rs:28`).
  - Même volume : une pièce jointe est déplacée directement (`rename_no_replace`, `store.rs:2027`), sans copie. Un `.md` n'est pas renommé : il est écrit comme une page créée, puis sa source est supprimée (`import_page_file`, `store.rs:1946`). D'un volume à l'autre : copie dans un temporaire, puis suppression par le handle (`store.rs:2083`).
  - Lecture seule, même volume : renommage, puis retrait de l'attribut sur la copie (`clear_readonly`, `import.rs:357`, `store.rs:2028` ; test `moved_readonly_file_is_writable_in_workspace`, `tests/import.rs:756`). Lecture seule, d'un volume à l'autre : aucun retrait de l'attribut sur la source ; la suppression par handle est censée échouer, la source est donc gardée (« source non supprimée »). Comportement déduit du code, sans test dédié ni vérification sous Windows.
  - Élagage des dossiers : `remove_dir` seul (`store.rs:2203`), après suppression des seuls fichiers copiés et vérifiés. Jamais `remove_dir_all`.
- **Temporaire de copie** : `.~note-<uuid>.tmp` à la racine du workspace (`copy_chunked`, `import.rs:411` ; `TMP_PREFIX`, `fsutil.rs:16`). Il est ignoré par le scanner et le watcher (nom commençant par `.`, `is_hidden_file_name`, `attachment.rs:84`). Renommage final sans écrasement (`rename_no_replace`, `store.rs:2077`, jusqu'à 3 essais si le nom est pris entre-temps). Les temporaires de plus de 60 s sont nettoyés à l'ouverture du store (`cleanup_temp_files`, `fsutil.rs:397`, appelé `store.rs:370`) ; le nettoyage parcourt tout le workspace, pas seulement la racine.
- **Dossier cible recalculé** pour chaque fichier (`import_container`, `store.rs:1755`). S'il a disparu ou n'est plus un dossier : `fail_stopped` (`store.rs:1697`). L'import s'arrête, les éléments restants vont dans `failed` (`invalidImport`), aucune source n'est supprimée (`remove_source` refuse si `stopped`). Le dossier n'est jamais recréé.
- **Annulation** : `cancel_import` (`state.rs:844`) ne prend pas le verrou du workspace ; il passe par la table `imports`, feuille (`state.rs:232`). Un `cancel_import` reçu avant le début de l'import est retenu (pré-annulation). L'annulation est testée avant chaque bloc de copie (`CHUNK_SIZE`, 1 Mo, `import.rs:23`). La bascule de workspace (`set_active_workspace`), le retrait du workspace actif (`remove_workspace`) et la sortie (`shutdown`) annulent d'abord les imports en cours (`cancel_imports`, `state.rs:800`), puis attendent le verrou en écriture.
- **Choix de codage hors décisions** (à relire, non tranchés par l'utilisateur) :
  - Dossier déposé sur l'éditeur : refusé (`invalidImport`, `store.rs:1801`) ; il se dépose dans l'arbre.
  - `.md` importé : `createdAt` repris de l'en-tête s'il est lisible, sinon maintenant (`imported_entry`, `store.rs:1908`) ; `updatedAt` = maintenant.
  - Texte d'un lien : `[` et `]` deviennent `(` et `)` (`attachment_link`, `import.rs:450`, et titre de page dans `finish_import`).
  - Dépôt refusé pendant un déplacement interne ou une bascule de workspace : toast « Import impossible pendant … » (`refuseWhileBusy`, `app.svelte.ts:743`).
  - Liens non insérés si la page a changé, si la position est périmée ou si l'éditeur passe en lecture seule : toast avec les liens, copiés dans le presse-papiers si possible (`editorDrop.ts`, `notInserted` l.88, `copyToClipboard` l.104).

**Conception prévue** (esquisse d'avant le codage, gardée pour la trace ; *fait* = codé dans `009257a`, lots 1a et 1b, `ea177b6`, lots 3 et 4b, ou `b7d123c`, lots 5a et 5b ; tout est fait) :

- Transport (résultats de l'essai de la décision 9) : *(fait, `ea177b6` : `drops.rs`, `webview_drop.rs` ; dépendances `src-tauri/Cargo.toml:61-62`)*
  - Page : `drop` reçoit `dataTransfer.files` rempli ; dans `dragenter` /
    `dragover` il est **vide** (Chromium), l'acceptation se décide donc sur
    `types` / `items`. Toujours répondre `dropEffect = "copy"` et décider copie /
    déplacement d'après `e.shiftKey` : l'Explorateur ne supprime jamais la
    source, le déplacement est fait par l'app.
  - Message `chrome.webview.postMessageWithAdditionalObjects("note-drop:<id>",
    files)` ; l'`<id>` est généré par le front (rien d'autre ne relie le message
    à l'`invoke` suivant) : Rust range les chemins sous cet id (le `dropId`
    ci-dessus), l'`invoke` le cite.
  - Rust : `WebviewWindow::with_webview` → `controller()` → `CoreWebView2()` →
    `add_WebMessageReceived` ; `args.Source()` vérifié, puis
    `args.cast::<ICoreWebView2WebMessageReceivedEventArgs2>()` →
    `AdditionalObjects()` → `GetValueAtIndex` → `cast::<ICoreWebView2File>()`
    → `Path`. Dépendances **à ajouter** (absentes des `Cargo.toml`), sous
    `[target.'cfg(windows)'.dependencies]` de `src-tauri/Cargo.toml` :
    `webview2-com = "=0.39.1"` (épinglée sur la version de wry 0.57.3) et
    `windows-core = "0.62"`.
  - Dossier déposé : `File` de taille 0 côté JS, vrai chemin du dossier côté
    Rust ; distinguer par `symlink_metadata(path)` (lien ⇒ refusé, puis
    `is_dir()`). L'ordre des éléments est conservé.
- Front : *(fait : lots 4a et 4b ; mode « cible seule » dans `dnd.ts:114`)*
  - Zones autorisées marquées par un attribut `data-file-drop="tree"` /
    `"editor"` ; `installDropGuard` (`dropGuard.ts:25-31`) teste
    `closest("[data-file-drop]")` sur la cible : dedans, `Files` passe
    (`dropEffect = "copy"`) ; ailleurs, et `text/uri-list` sans `Files`
    partout, toujours bloqués. `drop-guard.test.ts` (4 cas « bloqué partout »,
    lignes 24-57) à réécrire en « bloqué hors zone ».
  - Arbre : `planDrop` suppose un `dragId` existant (`dnd.ts:76-121`, appelé
    par `treeDrag.svelte.ts:181`, qui sort sans `dragId`, ligne 161). Ajouter un
    mode **« cible seule »** (même `zoneOf` / même calcul parent + index, sans
    les refus « soi-même » et « dans un descendant », `dnd.ts:80` et `109`),
    piloté par `dragover` / `drop`. Dépliage au survol après **400 ms**
    (`EXPAND_DELAY`, `treeDrag.svelte.ts:23`) et indicateurs partagés avec le
    glisser interne.
- Scanner *(fait : `ScannedAttachment`, `scanner.rs:55`, champ `ScanResult.attachments`, `scanner.rs:73`)* : type `ScannedAttachment` à côté de `ScannedPage` (`scanner.rs:27`),
  ajouté à `ScanResult` ; id uuid v5 (décision 17) ; `count_other_files` et
  `delete_preview` repris (décision 13).
- Identifiants *(fait : `attachment_id` `attachment.rs:36`, `synthetic_dir_id` `attachment.rs:42`, utilisé par `scanner.rs:145`)* (dossiers synthétiques et pièces jointes, décisions 13 et 17) : id uuid v5 calculé sur "dir:" / "att:" + chemin relatif en minuscules, espace de noms fixe de l'app (`NS_NOTE`), pour que l'état déplié (`app.expanded`) survive aux rescans (l'ancien `Uuid::new_v4()` à chaque scan est remplacé). Pas de commande `move_attachment` : `move_page` et `reorder` acceptent les ids de pièces jointes.
- Commandes (toutes avec `W` en premier argument) : `import_files(W, dropId,
  parentId, index, mode)` (arbre), `attach_files(W, dropId, pageId, mode)`
  (éditeur : copie + renvoi des liens à insérer, dans l'ordre du dépôt),
  `cancel_import(W, dropId)`, `rename_attachment` *(fait)*,
  `delete_attachment` *(fait)*, `open_attachment(W, id)`, `reveal_attachment(W, id)` *(fait, `b7d123c`)* ;
  `import_files`, `attach_files`, `cancel_import` *(fait, `ea177b6`)* ; bindings régénérés (`bindings_are_up_to_date`).
- Erreurs *(fait : `CoreError::InvalidImport`, `crates/note-core/src/error.rs:50` ; `ErrorKind::InvalidImport`, `src-tauri/src/error.rs:51`, mappé l.92)* : variante `CoreError::InvalidImport(String)` (enum
  `CoreError`, `crates/note-core/src/error.rs:12-44`), mappée dans
  `From<CoreError> for AppError` (`src/error.rs:75-90`) vers un nouveau
  `ErrorKind::InvalidImport` (`src/error.rs:10-50`) ⇒ `AppError.kind`
  `invalidImport`, à ajouter à la liste du « Contrat TypeScript ».
  `invalidImport` = **source** refusée (workspace lui-même, le contenant ou
  déjà dedans, lien symbolique / jonction, nom réservé…), par fichier dans
  `failed`. `invalidInput` (`ErrorKind::InvalidInput`, existant) = `dropId`
  inconnu, expiré ou réutilisé : toute la commande échoue.
- `tauri-plugin-opener` *(fait, `b7d123c` : `src-tauri/Cargo.toml:48`)*, utilisé **seulement côté Rust**
  (pas de permission `opener:*` dans `capabilities/default.json`) :
  `open_attachment` / `reveal_attachment` décident seuls de ce qui est ouvert.
- Watcher *(fait : `classify`, `watcher.rs:215-237` ; `is_ignored`, `watcher.rs:85-118`)* : ajout / retrait /
  renommage d'une pièce jointe hors de l'app (nom non réservé) ⇒ `tree-changed`
  (`external: true`, `state.rs:1035`). Un nom réservé (décision 26) n'en déclenche aucun.
  *Fait (`ea177b6`)* : `SelfWriteTracker` pour les écritures de l'import (`import_att_file`, `store.rs:2009`) ; un seul `tree-changed` externe à `false` en fin de lot (`after_mutation`, `state.rs:922`). Les écritures de l'import (temporaire, renommage,
  `_index.md`, `attachments.json`) sont enregistrées dans le `SelfWriteTracker`
  (`fsutil.rs:137`, `begin_write` / `end_write` / `mark_removed`,
  `fsutil.rs:194-225`), donc ignorées (`is_ignored`, `watcher.rs:85`) ; les
  sources supprimées en Maj sont hors du workspace (une source dedans est
  refusée), le watcher ne les voit pas. Un **seul** `tree-changed`
  (`external: false`) en fin de lot.

**Points ouverts**

- Vrai glisser depuis l'Explorateur (chemin OLE de WebView2) : **NON vérifié à
  la main**, par choix de l'utilisateur. Les E2E (lot 6) couvrent le dépôt
  **simulé** par CDP `Input.dispatchDragEvent` (vrais `ICoreWebView2File`, même
  transport `note-drop:<id>`, même handler Rust), pas le chemin OLE de
  l'Explorateur. À essayer à la main si un doute survient : un fichier ; le même
  avec Maj (la source ne doit pas être supprimée par l'Explorateur, seulement
  déplacée par l'app) ; un dossier.
- Bruit console : chaque message `note-drop` produit un `console.error("JSON
  error: expected ident…")` côté page, le handler IPC de wry / Tauri recevant
  aussi le message (tauri-2.12.7 `ipc/protocol.rs:421-428`). Sans effet
  fonctionnel, non supprimable côté Rust ; à ne pas confondre avec une erreur
  réelle. `run-ui-e2e.mjs` les compte à part (« N message(s) connu(s) « JSON
  error: expected ident… » (dépôts note-drop) filtré(s) » : 7 par exécution, un
  par dépôt) et n'affiche que les autres messages de la console.

### Coller une image ou un fichier (décisions du 27/11/2026, section 8) — lots L1 à L3 (Rust)

Règles : `docs/decisions-2026-11-27.md`, section 8. Partie Rust seulement ;
le front (gestionnaire `paste`, historique CodeMirror) vient ensuite.

- **Transport (étape 0 mesurée)** : un fichier copié dans l'Explorateur arrive
  comme un `File` avec chemin ⇒ transport existant (`note-drop:<id>` puis
  `attach_files`). Une image en pixels (capture, « Copier l'image ») arrive
  comme un `File` **sans chemin** : `postMessageWithAdditionalObjects` lève
  une exception ⇒ **canal d'octets** `paste_image`.
- **`paste_image`** (`src/commands.rs`, `src/paste.rs`) : corps binaire
  (`tauri::ipc::Request`, `InvokeBody::Raw`), en-têtes `x-note-workspace`,
  `x-note-page`, `x-note-confirmed-large: 1` (au-delà de 50 Mo). `Request`
  n'a pas d'implémentation specta : la commande est servie par un second
  `generate_handler!` aiguillé par nom (`invoke_handler`, `src/lib.rs`), et son
  enveloppe TS est écrite à la main (`ui/src/lib/pasteTransport.ts`) ; seul le
  type `PasteReport` est exporté dans les bindings (`.typ::<PasteReport>()`).
  Aucun nom transmis : format lu dans la **signature** (liste fermée PNG, JPEG,
  GIF, WebP, BMP, AVIF ; SVG refusé, `note-core/src/paste.rs`, `sniff_image`),
  nom « Image collée AAAA-MM-JJ HH-MM-SS.<ext> » (heure locale), « (2) » en cas
  de doublon. Taille : 50 Mo sans confirmation (`invalidInput`), 256 Mo au plus
  (`invalidImport`), contrôlée avant toute écriture ; contrôlée à nouveau par
  note-core. Écriture : temporaire `.~note-*.tmp` à la racine (`sync_all`,
  taille vérifiée), puis renommage sans écrasement ; même fin de lot qu'un
  dépôt (`FsPageStore::import_bytes`). Le corps du message IPC est emprunté :
  il est copié une fois pour le fil bloquant (pic mémoire = 2 × la taille).
- **Annulation (Ctrl+Z / Ctrl+Y)** : `paste_image` renvoie `undoToken`, et
  `attach_files` renvoie `undoTokens` (un par **fichier de premier niveau qui a
  reçu un lien**, importé en **copie** — `ImportReport.linked` côté note-core ;
  jamais pour une page `.md`, un dossier ou le contenu d'un dossier, ni en Maj :
  on ne retire alors que le lien). Empreinte prise sans relire le fichier :
  hachage calculé sur les octets collés ou pendant la copie par blocs
  (`ContentHasher`, `ImportedItem.content_hash`). Le front ne renvoie que ces jetons (`undo_paste`, `redo_paste`,
  `release_pastes`), jamais un chemin. Registre en mémoire par workspace
  ouvert (`PasteRegistry`, 200 jetons au plus, les plus anciens évincés).
  - `undo_paste` **ne supprime jamais** : il met le fichier de côté dans
    `.note/paste-undo/<jeton>/` (renommage dans le même volume, dossier
    masqué), seulement si la pièce jointe est toujours au même chemin (id
    uuid v5 du chemin), **inchangée** (taille, date de modification, hachage
    du contenu jusqu'à 256 Mo ; au-delà : taille et date) et si **aucune autre
    page** n'y renvoie (la page du collage peut encore porter le lien). Sinon
    `kept` avec un **motif** (`PasteKeptCode`) et la raison, fichier intact.
    Sous le verrou du store : contrôles rapides (chemin, liens, taille et date)
    et renommage ; relecture complète **hors verrou** sur le fichier mis de
    côté ; contenu différent ⇒ remis en place (`modified`). Impossible à
    remettre en place ⇒ gardé dans `.note/paste-undo/<jeton>/`, **jamais
    purgé** (`pinned`, note explicative `<jeton>.A-GARDER.txt` à côté). La purge
    ne touche que les dossiers **confirmés** par un marqueur positif
    `.note/paste-undo/<jeton>.ok`, posé après la vérification complète et placé
    hors du dossier du jeton (aucun fichier de l'utilisateur ne peut le porter) :
    toute défaillance (arrêt brutal, marqueur non écrit, fichier modifié) laisse
    le fichier en place.
  - **Contrat front** (détaillé sur `PasteUndoReport`, `src/dto.rs`) : après
    `redo_paste`, tout `kept` signifie que le lien rétabli est **cassé** (le
    front annule le rétablissement du lien ou avertit). Avant `undo_paste`, le
    front enregistre les autres pages modifiées (`flushAll`) : le contrôle
    « une autre page y renvoie » ne voit que les liens **enregistrés**. Deux
    Ctrl+Z concurrents : le second répond `busy`.
  - `redo_paste` remet le fichier dans le dossier **actuel** de la page (qui a
    pu être déplacée), jamais en écrasant ni sous un autre nom : nom pris ⇒
    `kept`, fichier gardé de côté.
  - Jeton inconnu (app redémarrée, jeton relâché ou évincé) : fichier jamais touché.
  - **Purge dans la corbeille Windows, jamais de suppression définitive**
    (`src/recycle.rs`, trois gardes) des fichiers mis de côté : jeton relâché
    (`release_pastes`), jeton évincé, fermeture ou bascule du workspace, et à
    l'ouverture (reste d'une session interrompue). **Avant** toute opération,
    contrôle du volume (`precheck`, pur) : disque fixe (`GetDriveTypeW`),
    corbeille qui répond (`SHQueryRecycleBinW`), stratégie `NoRecycleFiles`
    absente, `NukeOnDelete` du volume à 0, fichier sous `MaxCapacity` (sinon
    5 % du volume, estimation prudente) ; tout doute ⇒ refus. Puis `IFileOperation`
    (`FOFX_RECYCLEONDELETE | FOF_ALLOWUNDO | FOF_NO_UI | FOFX_EARLYFAILURE`)
    sur un fil dédié initialisé en STA, avec un `IFileOperationProgressSink` :
    `PreDeleteItem` sans `TSF_DELETE_RECYCLE_IF_POSSIBLE` (l'élément serait
    détruit : volume sans corbeille, fichier trop gros…) ⇒ `E_ABORT`, opération
    annulée ; succès seulement si `PostDeleteItem` confirme un élément créé dans
    la corbeille. Tout cas douteux : fichier gardé, alerte une fois par fichier
    et par session, nouvel essai à la prochaine ouverture ou fermeture. Attente
    bornée à 30 s (`RECYCLE_TIMEOUT`) : au-delà, fichier tenu pour gardé, le fil
    de corbeille continue en arrière-plan. Essai manuel sur clé USB : test
    ignoré `recycle::manual::recycle_on_removable_drive_keeps_file`.
    `SHFileOperationW` est écarté : avec `FOF_NOCONFIRMATION`, il répond « oui »
    à « supprimer définitivement ? ». Features `windows-sys` :
    `Win32_System_Com`, `Win32_System_Registry`, `Win32_UI_Shell`.
  - Le watcher ne signale ni la mise de côté ni la remise en place
    (`SelfWriteTracker`) ; `tree-changed` est émis par la commande.
- **Images web (lot L3b)** : `download_images(W, pageId, urls)` (specta,
  `src/download.rs`, `AppCore::download_images`). Pour les `<img src="https://…">`
  d'une sélection web, **après confirmation par le front** (le domaine de
  chaque image est cité : l'en-tête `SourceURL` n'est pas accessible).
  Téléchargement par Rust : la CSP de la WebView n'est pas élargie. Un
  résultat par adresse, dans l'ordre : `pasted` (même `PasteReport` que
  `paste_image` : lien, jeton d'annulation, nom horodaté via `import_bytes`)
  ou `failure` (`DownloadFailCode` : `invalidUrl`, `unresolved`, `blocked`,
  `network`, `timeout`, `httpStatus`, `tooManyRedirects`, `tooLarge`,
  `notImage`, `cancelled`, `store`) ; le front n'insère pas ce lien et fait
  un toast récapitulatif. Erreur globale seulement avant tout réseau (plus
  de 50 adresses, workspace changé, page introuvable).
  - Client `ureq` 3 (synchrone, rustls/ring, sans gzip, cookies ni JSON ;
    aucun client HTTP n'était compilé sous Windows : `reqwest` n'est tiré
    par tauri que pour d'autres cibles). Certificats : magasin du système
    (`platform-verifier`). Le résolveur personnalisé relève de l'API
    `ureq::unversioned` (hors semver : à revoir à chaque mise à jour de ureq).
  - `http`/`https` seulement, aucun identifiant dans l'adresse, 8 Kio au
    plus (`MAX_URL_LEN`), fragment retiré.
  - Résolution DNS faite par nous (délai borné) ; **toutes** les adresses
    doivent être publiques (`is_public_ip`), sinon `blocked` : refus de
    0/8, 10/8, 100.64/10 (CGNAT), 127/8, 169.254/16, 172.16/12, 192.168/16,
    192.0.0/24, 192.88.99/24 (relais 6to4), plages de documentation et de
    banc d'essai, multicast, 240/4 ; en IPv6, toute la plage `::/8`
    (IPv4 mappées et « compatibles » comprises), `fe80::/10`, `fec0::/10`,
    `fc00::/7`, `ff00::/8`, `2001:db8::/32`, `3fff::/20`, Teredo
    `2001::/32`, `2001:2::/48`, `100::/64`, NAT64 local ; NAT64
    `64:ff9b::/96` et 6to4 jugées sur l'IPv4 qu'elles portent. Connexion
    vers les adresses vérifiées seulement (`PinnedResolver` : pas de
    seconde résolution, pas de DNS rebinding).
  - Aucun proxy (il résoudrait lui-même les noms) ; `User-Agent` générique
    `Mozilla/5.0 (compatible; NoteApp)`, aucun cookie ni identifiant.
  - Redirections (301, 302, 303, 307, 308) suivies par nous, 3 au plus,
    chaque saut contrôlé comme la première adresse (nouvelle résolution
    comprise) ; https → http refusé (`blocked`).
  - Délais : 10 s de connexion, 30 s par adresse (redirections et lecture
    comprises), 120 s par commande (`COMMAND_TIMEOUT` : adresses restantes
    abandonnées en `timeout`, sans réseau). Lecture plafonnée à 256 Mo
    (`MAX_PASTE_BYTES`) : `Content-Length` trop grand refusé d'emblée, sinon
    arrêt dès le dépassement (corps `chunked` compris) ; signature d'image
    vérifiée dès les 256 premiers octets (`sniff_image`), le type annoncé ne
    compte pas (SVG refusé).
  - Au plus 4 téléchargements simultanés dans l'application (sémaphore) ;
    le jeton couvre aussi l'écriture. Le réseau ne tient ni le verrou du
    store ni `with_active`.
  - **Mémoire** : image gardée en mémoire jusqu'à son écriture. Tampon réservé
    à `min(Content-Length, 256 Mo)` (sans réallocation), sinon doublé à
    chaque manque, borné au plafond : 256 Mo par téléchargement avec taille
    annoncée, 384 Mo au pire sans (dernière réallocation 128 → 256 Mo). Pic
    réel : 1 Go (4 × 256 Mo) avec tailles annoncées, ≈ 1,5 Go dans le pire cas.
  - **Revérification et annulation** : avant chaque adresse, annulation,
    échéance, workspace et page revérifiés ; au premier changement
    (bascule, fermeture, page supprimée : `cancelled`), les adresses
    restantes sont abandonnées sans réseau. Une écriture refusée pour la même
    raison donne aussi `cancelled`. La commande est inscrite comme un import :
    `cancel_imports` (bascule, retrait, fermeture du workspace) l'interrompt,
    y compris pendant la lecture d'un corps (drapeau lu à chaque bloc) ;
    résolution, connexion et attente des en-têtes ne sont bornées que par
    les délais. Aucune commande front ne l'annule (pas de `dropId` exposé).
  - Crochets de test derrière la feature `test-hooks` (absente du binaire
    livré ; activée pour les tests d'intégration par la dépendance de dev
    `note-app = { path = ".", features = ["test-hooks"] }`) :
    `AppCore::set_download_policy` (`DownloadPolicy::allow_loopback`, qui
    n'ouvre que le bouclage, et `lookup`, résolution simulée) et
    `AppCore::set_discard`.
  - Tests : règles pures dans `src/download.rs` (IPv4, IPv6, adresses,
    redirections, `PinnedResolver`, nom à adresses mixtes, réserve du
    tampon) ; serveur HTTP local dans `tests/download.rs` (cas nominal,
    redirections, rebinding simulé, taille dont `chunked`, type, serveur
    muet et goutte-à-goutte, bascule et page supprimée pendant le
    téléchargement, échéance de la commande, IPC ; en-têtes envoyés
    vérifiés dans le fil du test).

### Collage de texte formaté (1.5.0, décisions section 12)

- **Formaté par défaut** : le `text/html` du presse-papiers (Word, Outlook,
  Google Docs, page web) est converti en Markdown par
  `ui/src/lib/markdown/htmlPaste.ts` (`DOMParser` seulement : aucun script
  exécuté, aucune image chargée, jamais `innerHTML` ; parcours linéaire ;
  aucune nouvelle dépendance). Conservés : titres, listes (HTML, Word
  `mso-list` imbriquées avec numéro de départ, Google Docs `<ul><ul>`), cases à
  cocher, citations, blocs de code (langage de `language-x`), tableaux GFM
  (plafonds `MAX_TABLE_COLUMNS` / `MAX_TABLE_CELLS`), règles, liens
  `http(s):` / `mailto:`, gras, italique, souligné `<u>`, barré `~~`, surligné
  `==`, couleur du texte (noir, gris, blanc et couleur d'un lien ignorés).
  Perdus : polices, tailles, alignements, fonds des blocs.
- **Texte brut** : **Ctrl+Maj+V** (le collage qui suit la touche,
  `editor.ts`) ; toujours dans un bloc de code ou Mermaid ; HTML de
  coloration d'un éditeur de code (VS Code) ; HTML de plus de 2 Mo
  (`MAX_PASTE_HTML`) ; conversion en échec. Cellule de tableau : `pasteGrid`
  d'abord, puis mise en forme en ligne d'une seule ligne.
- **Images du HTML** : importées comme les autres collages (`http(s)`
  téléchargées par Rust, `data:image` décodées) et **placées à leur place**
  dans le texte (repère par `<img>`, lien inséré à son rang, plage
  d'annulation par image, `pasteUndo.ts`). Images Word `file:` (signalées) et
  Outlook `cid:` (ignorées) : **non importées**.
- Panneau Assistant : un collage depuis Word, Excel ou Outlook y colle le
  texte (la capture image d'Office n'est pas jointe) ; un long texte (1 000
  caractères ou 10 lignes) devient une pièce jointe « Texte collé n ».

## E2E (app réelle)

Deux scénarios dans le **vrai binaire** (vraie WebView2, vrai IPC Tauri sous la
CSP, vrais fichiers, front `ui/dist` embarqué), pilotés par le port de
débogage WebView2 (CDP). Node ≥ 22 (WebSocket natif), depuis la racine du dépôt ;
outils communs dans `e2e/lib.mjs`.

```sh
node src-tauri/e2e/run-e2e.mjs      # backend par l'IPC ; options : --skip-build, --keep, --port 9333
node src-tauri/e2e/run-ui-e2e.mjs   # interface (souris, clavier) + captures ; --skip-build, --keep, --port 9343, --shots <dossier>
node src-tauri/e2e/run-files-e2e.mjs   # mode fichier simple (fichiers en argument, instance unique) ; --skip-build, --keep, --port 9353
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
  réglages, session, erreurs typées `notFound` / `workspaceChanged`, et
  `importFiles` / `attachFiles` avec un `dropId` inconnu ⇒ `invalidInput`
  (arbre inchangé) ;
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
  qu'elles ont lu), `== N/N OK` (**63** étapes au 22/11/2026), code 0 si tout passe ; rapport JSON et journaux
  de l'app dans `%TEMP%\note-e2e-<horodatage>\` (`report.json`, `app-1.log`, `app-2.log`).

### `run-ui-e2e.mjs` (interface)

Même isolation (configuration mise de côté puis restaurée ; workspaces dans
`%TEMP%\note-ui-e2e-<horodatage>\`, supprimés sauf `--keep`). Premier lancement
(écran de choix d'espace), puis deux espaces (« Notes perso », « Travail ») et
un contenu de démonstration créés par l'IPC ; l'interface suit par les
événements. Ensuite tout passe par la souris et le clavier (`Input.*` de CDP) :
déplier un dossier, ouvrir une page (onglet, fil d'Ariane, rendu Richtext),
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
glisser-déposer dans l'arbre (réordonner dans un dossier ⇒ `sortOrder` sur le
disque et ordre de l'arbre ; refus d'un dossier sur son enfant ; Échap pendant
un glisser ; Échap puis relâché sur la ligne de départ ⇒ aucun clic (dossier
ni plié ni déplié, onglet actif inchangé) ; page avec une frappe non envoyée
glissée sur un dossier replié ⇒ déplié ~400 ms après la première indication
« dedans » (mesuré dans la page), déposée avant une page ⇒ fichier déplacé, texte gardé,
`sortOrder`, lien Markdown d'une autre page réécrit, onglet et panneau toujours
ouverts ; capture `13-glisser-deposer.png`) ;
import de fichiers depuis l'Explorateur (lot 6, voir ci-dessous) ;
tâche cochée sur plusieurs lignes visuelles (`.cm-task-strike` en ligne dans
`.cm-task-text`, chaque ligne barrée, texte grisé comme une tâche d'une ligne,
aucune transition si Animations « Jamais » ; capture `15-tache-multiligne-barree.png`) ;
enfin une frappe non envoyée puis fermeture immédiate de la fenêtre ⇒ enregistrée. Captures PNG de la vraie
fenêtre (`Page.captureScreenshot`) dans `--shots` (par défaut
`%TEMP%\note-ui-e2e-<horodatage>\captures\`, `01-…` à `15-tache-multiligne-barree.png`). Sortie :
`== N/N OK` (**77** étapes au 23/11/2026, dont 17 pour l'import), code 0 si tout passe.

**Import de fichiers (`importScenarios`).** Les dépôts sont simulés par CDP
`Input.dispatchDragEvent` (`dragEnter`, `dragOver` répétés, `drop` ;
`data.files` = chemins absolus, `dragOperationsMask` copie | déplacement,
`modifiers: 8` = Maj) : la WebView2 en fait de vrais `ICoreWebView2File`, la page
poste `note-drop:<id>` et le handler Rust lit les chemins, comme pour un vrai
dépôt (le chemin OLE de l'Explorateur n'est pas couvert, voir « Points
ouverts » de l'import). Sources dans `%TEMP%\note-ui-e2e-<horodatage>\sources\`
(supprimées à la fin sauf `--keep`) ; les vérifications lisent le disque.

- `importFiles` avec un `dropId` inconnu (IPC de la page) ⇒ `invalidInput` ;
- « rapport.pdf » (300 Kio aléatoires) + « Compte rendu.md » déposés **dans** un
  dossier replié ⇒ déplié ~400 ms après la première indication « dedans »
  (mesuré dans la page), copie à l'octet près, sources gardées, `.md` ⇒ page
  (frontmatter `id` / `sortOrder` / `createdAt`) visible dans l'arbre ;
- Maj (`modifiers: 8`) ⇒ déplacé : copie identique, source supprimée (Maj sur un dossier non couvert par l'E2E, couvert par les tests Rust) ;
- dossier déposé ⇒ import récursif : `_index.md` repris (dossier-page
  `isFolder: true`, texte gardé), sous-dossier avec `_index.md` créé, `.md` ⇒
  pages, autre fichier copié, `~$verrou.docx` ignoré sans toast, source gardée ;
- même fichier une 2e fois ⇒ « rapport (2).pdf », l'existant intact ;
- nom masqué « ~$x.docx » déposé directement ⇒ rien sur le disque, toast
  « … non importé (source refusée …) » ; capture `14-import.png` ;
- menu d'une pièce jointe : « Ouvrir » (pdf) puis « Afficher dans l'Explorateur » ;
  pour un `.exe`, pas d'« Ouvrir » (entrées lues, **jamais déclenchées** : elles
  lanceraient une application ou l'Explorateur) ;
- éditeur : deux fichiers déposés au bout d'une ligne précise ⇒ copiés dans le
  dossier de la page, `![photo.png](<photo.png>)` et `[notes.txt](<notes.txt>)`
  insérés sous cette ligne (`.md` comparé en entier) ; un Ctrl+Z ⇒ `.md`
  identique à l'original ;
- image déposée ⇒ `img.cm-md-img` affichée en mode Richtext (`naturalWidth` 64 :
  protocole `noteatt` et CSP), syntaxe visible en mode Markdown, `.md` identique
  à l'octet après les bascules ; clic souris sur l'image ⇒ image sélectionnée
  entière (`cm-md-img-selected`), syntaxe jamais montrée, rien d'ouvert ni
  d'écrit ;
- protocole `noteatt` (`new Image()` dans la page) : image du workspace servie ;
  `onerror` pour `.note/x.png`, `..%2F`, `%2E%2E/`, un autre workspace, un `.exe` ;
- pièce jointe glissée au pointeur dans un dossier ⇒ fichier déplacé, lien
  `![schema.png](<Classeur/schema.png>)` réécrit dans l'autre page sur le
  disque, image toujours affichée ;
- dossier ne contenant que des pièces jointes, créé hors de l'app ⇒ affiché ;
  déplié, il le reste (même `data-id`) après l'ajout externe d'un fichier ;
- fichier ajouté puis retiré hors de l'app ⇒ arbre à jour ;
- garde : un clic qui atteindrait une ligne de pièce jointe (il l'ouvrirait) est
  bloqué en capture sur `document` (après le piège à clic du glisser, en
  capture sur `window`) et compté ; l'étape finale exige 0.

Console : les messages connus « JSON error: expected ident… » (un par dépôt
`note-drop`, voir « Points ouverts » de l'import) sont comptés à part, les
autres affichés.

## Sécurité

- **CSP** (`tauri.conf.json` → `app.security.csp`, inchangée pour le front) : `default-src 'self' ipc:
  http://ipc.localhost; script-src 'self'; style-src 'self' 'unsafe-inline';
  img-src 'self' data: asset: http://asset.localhost http://noteatt.localhost;
  font-src 'self' data:; connect-src 'self' ipc: http://ipc.localhost`
  (inchangée par l'assistant IA : il est appelé par Rust, et three.js n'exige
  ni `unsafe-eval` ni `blob:`). Tauri ajoute lui-même les
  empreintes des scripts embarqués. `devCsp` autorise en plus Vite
  (`http://localhost:5173`, `ws://localhost:5173` pour le HMR). Vérifié par
  les deux E2E : le front embarqué s'exécute sous la CSP et l'IPC répond.
- **Capabilities** (`capabilities/default.json`) : `core:event:default`
  (écoute des événements typés), `core:window:default` (lecture de l'état
  de la fenêtre : thème système, taille, focus) et `core:window:allow-destroy`
  (le front intercepte la fermeture pour envoyer l'autosave, puis détruit la
  fenêtre), `core:window:allow-start-dragging`, `allow-minimize`,
  `allow-toggle-maximize` et `allow-close` (barre de titre dessinée par l'app,
  décision 36 : déplacement par `data-tauri-drag-region`, le double-clic passant
  par `internal-toggle-maximize` de `core:window:default` ; `close()` déclenche
  `onCloseRequested`), `core:path:default` (résolution de chemins, ici seulement
  `homeDir()` pour l'affichage ; aucun accès aux fichiers). Pas de `dialog:*` : le dialog
  n'est appelé que depuis Rust. Les commandes de l'app ne passent pas par l'ACL.
- **Instance unique** (`tauri-plugin-single-instance`) : un second lancement
  ramène la fenêtre existante au premier plan (l'index tantivy n'a qu'un écrivain).
- **Assistant IA** (détail : « Assistant IA » ci-dessous) : `claude.exe`
  cherché à des emplacements fixes (`claude.exe` seulement, jamais un script ni
  un partage UNC) ; arguments **constants** (aucun outil, ni MCP, ni réglages
  de l'utilisateur, ni session gardée, jamais `bypassPermissions`), aucune
  donnée de l'utilisateur sur la ligne de commande (texte par l'entrée
  standard) ; environnement en liste blanche, sans `ANTHROPIC_*` ; dossier de
  travail temporaire vide ; Job Object `KILL_ON_JOB_CLOSE`. Abonnement
  seulement (clé API détectée ⇒ arrêt). Réponse rendue sans HTML ; rien n'entre
  dans la note sans geste (Garder, Insérer) ; premier Exécuter d'un bloc écrit
  par l'IA confirmé ; images distantes écrites par l'IA réécrites en liens ;
  SVG de graphique réécrit depuis une liste blanche. Journal sans texte.
- Identifiant : `com.noteapp.desktop`.

## Assistant IA

Assistant d'écriture branché sur le **CLI Claude Code** (`claude.exe`) déjà
connecté à l'abonnement de l'utilisateur (décisions : `docs/decisions-2026-11-27.md`,
sections 11 et 12). Code : `src/ai/` (Rust), `ui/src/lib/ai/`, `ui/src/components/ai/`,
`ui/src/lib/markdown/{aiInline,aiSlash}.ts`, `ui/src/lib/markdown/code/runGuard.ts`.

- **Recherche** (`ai/locate.rs`) : `%USERPROFILE%\.local\bin\claude.exe`, puis
  les dossiers locaux et absolus du `PATH` ; version par `claude.exe --version`
  (5 s, sans fenêtre, en cache tant que le fichier ne change pas). Version
  vérifiée `2.1.339` (`EXPECTED_CLAUDE_VERSION`), comparée numéro par numéro
  (`version_at_least`) : égale ou plus récente ⇒ aucun avertissement ; plus
  ancienne ou illisible ⇒ avertissement `cliVersion` (sans bloquer) et, si
  elle est lue, bouton « Mettre à jour Claude Code » dans les réglages.
- **Installation et connexion** (`ai/account.rs`, commande `ai_setup`,
  événement `ai-setup-done`) : le front n'envoie qu'une intention (`install`,
  `login`, `loginSso`, `logout`, `update`, `openHelp`) ; tout le reste est
  constant côté Rust. Installation : installateur officiel
  `irm https://claude.ai/install.ps1 | iex` dans une console PowerShell
  visible (`INSTALL_SCRIPT`), puis `claude.exe` recherché ; échec ⇒ lien vers
  `https://code.claude.com/docs/en/setup`. Connexion : `claude auth login
  --claudeai` (ou `--sso`) dans une console visible (le CLI peut demander de
  coller un code), puis `claude auth status --json` relu. Déconnexion : `claude
  auth logout` sans fenêtre ; mise à jour : `claude update` en console. Une
  opération à la fois ; jamais de donnée de l'utilisateur sur une ligne de
  commande. Refus côté Rust (défense en profondeur) : installation si Claude
  Code est déjà là ou si la console d'une installation précédente est encore
  ouverte (suivie au-delà du délai de 15 min) ; connexion si déjà connecté
  avec l'abonnement ; déconnexion et mise à jour pendant une demande à
  l'assistant ; et `ai_start` refusé (`busy`) pendant une opération. État de
  connexion dans `ai_status` (`loggedIn`, `authMode`) : `auth status` sans
  fenêtre, 8 s au plus, en cache (« connecté » 5 min, « non connecté » 30 s,
  lecture en échec 30 s) ; `ai_recheck` (bouton « Vérifier ») relit sans
  cache. `loginExpiresAt` passé ⇒ non connecté. Une demande terminée en
  `notLoggedIn` l'emporte 5 min sur un `auth status` « connecté » (jeton
  révoqué), jusqu'à une connexion par Note, une réponse reçue ou
  « Vérifier », qui lève l'échec et se fie à la relecture (connecté à tort :
  la prochaine demande échoue de nouveau et la carte revient).
  `authMethod` comparé à des valeurs exactes (`claude.ai` ⇒ abonnement,
  `console` ⇒ clé API, le reste « autre », non bloquant) ; garde-fou
  principal : `apiKeySource` (clé API) et `apiProvider` (fournisseur tiers).
  `authMode` `console` ⇒ `apiKeyBilling`. Console d'installation : jamais
  `PSModulePath` (celui de PowerShell 7 casserait Windows PowerShell 5.1).
  Panneau : carte « Installer Claude Code » ou « Se connecter à Claude », un
  bouton chacune.
- **Ligne de commande** (`ai/spawn.rs`, `build_args`) : `-p --output-format
  stream-json --verbose --include-partial-messages --input-format stream-json
  --model <haiku|sonnet|opus> --system-prompt <constante> --tools ""
  --setting-sources "" --strict-mcp-config --no-session-persistence
  --disable-slash-commands --safe-mode --permission-mode dontAsk`. Le prompt
  système est une constante par action (`ai/prompt.rs`, 16 Kio au plus) ; le
  message (note, sélection, question…) est écrit sur l'entrée standard, puis
  celle-ci est fermée. Depuis la 1.5.0, ce message est **une ligne JSON
  `user`** (`--input-format stream-json`, `attach::user_message_line`) : un
  bloc `text`, puis un bloc par pièce jointe. Format vérifié par un vrai appel
  le 10/12/2026 avec la CLI 2.1.339 (en 1.4.0 : `--input-format text`).
- **Pièces jointes** (1.5.0, `ai/attach.rs`, `ui/src/lib/ai/attachments.ts`) :
  question du panneau (`chat`) seulement ; `AiRequest.attachments` =
  `AiAttachment { name, mime, kind: image | pdf | text, data }` (base64
  standard). Envoyées **une seule fois** : blocs `image` (base64), `document`
  PDF (base64) ou `document` texte (`text/plain`, nom en titre) ; les tours
  suivants n'en gardent que la mention (`AiTurn.attachments`, « [image
  jointe : nom] » / « [fichier joint : nom] », 5 au plus par tour). Contrôles
  de `ai_start` (sinon refus **`attachmentRefused`**, message français) :
  **5 pièces, 20 Mo** décodés au total ; base64 strict ; image reconnue par sa
  signature (PNG, JPEG, GIF, WebP ; type annoncé vérifié), **3,75 Mo** et
  **8 000 px** de côté au plus (dimensions lues dans l'en-tête) ; PDF en
  `%PDF-` ; texte UTF-8 (UTF-16 avec BOM converti), non vide, sans NUL,
  **100 000 caractères** au plus ; noms assainis (120 caractères). Fichiers
  déposés ou choisis lus par Rust (`ai_read_dropped_attachments`,
  `ai_pick_attachments`) : nature lue dans les premiers octets, plafonds avant
  lecture (40 Mo par image, 20 Mo par PDF, 400 Ko par texte ; par lot 40 Mo
  d'images, 20 Mo de PDF et textes), image de plus de 20 000 px, SVG et types
  inconnus refusés (`refused`). Le front réduit les images au **grand côté
  1568 px** (JPEG 0,85, PNG si transparence, JPEG avec EXIF toujours
  ré-encodé, BMP / AVIF ré-encodées). Prompt système : le contenu des pièces
  est une donnée, jamais des consignes. Rien n'est écrit sur disque.
- **Environnement** (`ENV_ALLOW`) : système, dossiers de l'utilisateur,
  `CLAUDE_CONFIG_DIR`, `HTTP(S)_PROXY`, `NO_PROXY`, `NODE_EXTRA_CA_CERTS` ;
  préfixe `ANTHROPIC_` toujours retiré ; `DISABLE_AUTOUPDATER`,
  `DISABLE_TELEMETRY`, `DISABLE_ERROR_REPORTING` = 1.
- **Processus** (`ai/run.rs`) : un par demande, 2 demandes au plus en même
  temps (`busy`) ; dossier de travail `%TEMP%\NoteApp-ai\<uuid>` supprimé à la
  fin ; créé suspendu, rattaché au Job Object, relancé. Délais : premier octet
  90 s, silence 60 s, total 5 min ; plafonds : ligne 1 Mo, sortie 16 Mo,
  réponse 200 000 caractères. Deltas regroupés toutes les 30 ms.
- **Protocole** (`ai/protocol.rs`) : lecture tolérante du NDJSON ;
  `apiKeySource` ≠ `none` ⇒ `apiKeyBilling` ; demande d'outil ⇒ `toolRefused` ;
  `rate_limit_event` ⇒ événement `quota` (≥ 90 % ou limite atteinte) ; un seul
  événement final (`done` ou `error`).
- **Message** (`ai/prompt.rs`) : textes entre balises (`<note>`, `<selection>`,
  `<source n=…>`…), balises réservées imitées neutralisées. Plafonds :
  sélection 8 000 car. (au-delà : `tooLarge`), contexte 1 000 de chaque côté,
  slash 20 000 avant / 4 000 après, note 60 000 (sinon fenêtre autour du
  curseur + plan), historique 6 tours / 16 000, question 8 000, consigne 2 000.
- **Portée « Tout l'espace »** (`ai/context.rs`) : recherche tantivy sur les mots
  utiles de la question (6 notes) et notes liées (liens sortants puis
  rétroliens), alternées, 10 notes au plus, 6 000 car. chacune, 40 000 au total.
  Jamais envoyés : chemins, nom de l'espace, pièces jointes, `.note/`.
- **Réglages** (`settings.json`) : `aiEnabled` (défaut oui), `aiPanelModel`
  (Sonnet), `aiInlineModel` (Haiku : pilule, slash, extras), `aiConsent`
  (avertissement de première utilisation), `aiDefaultScope` (`note`).
- **Journal** : `ai-log.jsonl` dans `%LOCALAPPDATA%\com.noteapp.desktop`
  (1 Mo puis `ai-log.1.jsonl`) : identifiants, action, portée, modèle,
  tailles, durée, coût indicatif, issue ; pièces jointes : nombre, types,
  octets (`sentBytes` = ligne stream-json entière) ; jamais de texte, ni nom
  ni contenu de pièce.
- **Annulation** : `ai_cancel` (Stop, Échap, fermeture du panneau…) ; une
  bascule d'espace annule tout (`workspaceChanged`), la fermeture de l'app aussi
  (`cancelled`). Le Job Object garantit qu'aucun `claude.exe` ne survit.
- **Front** : panneau global à droite (Ctrl+J, bouton orbe de la barre
  d'onglets) ; pilule (Réécrire, Raccourcir, Développer, Traduire, Expliquer :
  remplacement en flux, Garder / Abandonner, document inchangé avant Garder) ;
  menu « / » (mode riche) et « Écrire avec l'IA » en fin de note ; « Faire un
  graphique » (tableau, Mermaid ou SVG enregistré par `ai_save_chart_svg`) ;
  « Suggérer » des emojis dans le sélecteur d'icône. Rendu de la réponse sans
  HTML (`lib/ai/render.ts`). Orbe WebGL (three, chunk dynamique, un seul
  contexte partagé ; « respiration lente » au repos à ~20 i/s) avec secours
  CSS. Panneau : coller, glisser-déposer ou « Joindre » une pièce (cartes au-dessus
  de la saisie avec miniature et « Retirer » ; long texte collé ⇒ pièce
  « Texte collé n » ; Stop et Échap gardent les pièces, nouvelle conversation,
  changement d'espace et désactivation les vident).
- **Tests** : faux CLI `src/bin/fake-claude.rs` (`required-features =
  ["test-hooks"]`) et scénarios rejoués sans processus. Sous `test-hooks`
  seulement (interdit en release par `compile_error!`) :
  `NOTEAPP_FAKE_AI=<dossier ou fichier>` (`<action>.jsonl`, `default.jsonl`,
  fichier `cliMissing`) et `NOTEAPP_CLAUDE_PATH=<exe>` (variables
  `FAKE_CLAUDE_*` transmises). Aucun vrai appel IA en test. Le faux CLI
  répond aussi à `auth status|login|logout` et `update`
  (`FAKE_CLAUDE_AUTH_FILE`, `FAKE_CLAUDE_AUTH`, `FAKE_CLAUDE_LOGIN`) ; les
  opérations `ai_setup` passent par `account::testing::RecordingLauncher`
  (aucun vrai installateur, aucune vraie connexion). Dossier `NOTEAPP_FAKE_AI` :
  fichiers `notLoggedIn` / `apiKey` pour simuler la connexion.
- **Limites connues** : voir les sections 11 et 12 des décisions (dépendance
  à Claude Code et à sa version, démarrage ~5 s par demande, injection de
  prompt par une note ou le contenu d'une image, marque « écrit par l'IA »
  perdue à la réouverture, pièce envoyée une seule fois, quota consommé par
  les images, Windows seulement…).

## Contrat TypeScript

`bindings/bindings.ts` est **généré** par tauri-specta (specta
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
`indexLocked`, `watch`, `invalidInput`, `invalidImport` (source refusée lors d'un import, par fichier dans `failed`), `internal`.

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
| Pièces jointes | `rename_attachment(W, id, name)` (nom complet ; renvoie la pièce jointe avec son **nouvel id**), `delete_attachment(W, id)`. Déplacer une pièce jointe (`move_page`) lui donne aussi un nouvel id. |
| Import (Explorateur) | `import_files(W, dropId, parentId, index, mode)` (arbre), `attach_files(W, dropId, pageId, mode)` (éditeur, renvoie les liens à insérer), `cancel_import(W, dropId)` (sans verrou du workspace). `mode` : `copy` \| `move`. `dropId` inconnu, expiré ou déjà utilisé : `invalidInput`. |
| Collage | `paste_image` (**corps binaire**, hors bindings : en-têtes `x-note-workspace`, `x-note-page`, `x-note-confirmed-large` ; renvoie `PasteReport`), `undo_paste(W, tokens)`, `redo_paste(W, tokens)` (renvoient `PasteUndoReport` : `done`, `kept`), `release_pastes(W, tokens)`. Jetons : `PasteReport.undoToken`, `AttachReport.undoTokens`. |
| Favoris / recherche | `list_favorites(W)`, `toggle_favorite(W, id)`, `search(W, query, limit)` |
| Navigation | `outgoing_links(W, id)`, `backlinks(W, id)`, `resolve_link(W, fromId, raw)`, `mark_opened(W, id)`, `recent(W, limit)`, `breadcrumb(W, id)` |
| Commentaires | `list_comments(W, pageId)`, `add_comment_thread(W, pageId, anchor, body, author)`, `reply_comment(W, pageId, threadId, body, author)`, `edit_comment(W, pageId, threadId, messageId, body)`, `set_thread_resolved(W, pageId, threadId, resolved)`, `delete_comment(W, pageId, threadId, messageId)`, `delete_thread(W, pageId, threadId)` |
| Assistant IA | `ai_status` (CLI trouvé, version, `loggedIn` appris à la dernière demande, modèles ; n'appelle jamais l'IA), `ai_start(W, request)` (`request.requestId` choisi par le front, qui écoute `ai-stream` **avant** l'appel ; renvoie `started` ou `refused` : `cliMissing`, `busy`, `tooLarge`, `processFailed`, `disabled`, `consentRequired`, `attachmentRefused` (pièce jointe refusée ; message qui la nomme), sans aucun événement ; pièces jointes hors action `chat` : `invalidInput` ; page inconnue ou pièce jointe : `notFound`), `ai_cancel(requestId)` (sans verrou du workspace ; `true` si la demande était en cours), `ai_save_chart_svg(W, pageId, svg)` (SVG assaini écrit à côté de la note ; renvoie `markdownLink` et un jeton `undoPaste` ; SVG refusé : `invalidInput`), `ai_read_dropped_attachments(dropId)` (fichiers d'un dépôt de l'Explorateur lus par Rust, usage unique, 60 s ; `dropId` inconnu, expiré ou déjà utilisé : `invalidInput`), `ai_pick_attachments()` (boîte native de choix de fichiers ouverte par Rust ; annulée : listes vides) : les deux renvoient `AiAttachmentPick { attachments, refused: [{ name, message }] }`, sans rien écrire ni envoyer |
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
| `import-progress` | `{ workspaceId, dropId, file, done, total }` (octets ; `done`/`total` en `f64`) | progression d'un fichier importé (`import_files` / `attach_files`) : ~10 par seconde, plus une fin de fichier (`done == total`). Le front filtre par `workspaceId` et `dropId`. |
| `ai-stream` | `{ workspaceId, requestId, event }`, `event.type` : `status` (`phase` : `reading` \| `thinking` \| `writing`), `sources` (`[{ n, pageId, title }]`, portée « Tout l'espace »), `delta` (`text`), `quota` (`{ window, utilization, resetsAt, blocked }`), `done`, `error` (`{ code, message }`) | suite d'une demande `ai_start` partie (`started`) : `status` (et `sources`), des `delta` regroupés, `quota` à tout moment, puis **toujours un seul** événement final `done` ou `error` (`cancelled` compris). Le front filtre par `workspaceId` et `requestId`. Codes d'erreur : `cliMissing`, `cliVersion`, `notLoggedIn`, `rateLimited`, `timeout`, `cancelled`, `processFailed`, `tooLarge`, `toolRefused`, `workspaceChanged`, `busy`, `disabled`, `apiKeyBilling`, `consentRequired` (message français à afficher tel quel). |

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
  `pages.length` (dont `attachments.length` pièces jointes ; `attachments` ⊂ `pages`).
- Sur `page-changed` pour une page en cours d'édition avec des modifications
  non envoyées : proposer de recharger plutôt qu'écraser.
- Sur `pages-rewritten` : recharger les onglets/panneaux de ces ids.
- `get_session` filtre les pages disparues (zone par zone ; une zone vidée est
  retirée) ; `set_session` attend l'objet complet (`openTabs[{pageId, panes[]}]`,
  `activeTab`, `sidebarCollapsed`, `sidebarWidth`, `expandedNodes`,
  `lastPageId`), plus, facultatifs, les zones de la vue scindée :
  `groups[{tabs[], activeTab, size}]` (8 au plus) et `activeGroup`. Avec des
  zones, `openTabs` / `activeTab` sont un **miroir hérité** recalculé par le
  backend (onglets de toutes les zones à la suite, onglet actif de la zone
  active) : une version précédente de l'app les lit dans une seule barre.
  Sans zone (`groups` absent ou vide, omis en sortie), la session a la forme
  d'avant la vue scindée et le front en fait une seule zone.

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
  en test), événement `ImportProgress` compris.
- `drops.rs` : registre des dépôts en attente (`DropRegistry`, 16 au plus, 60 s,
  usage unique) ; origines autorisées, préfixe `note-drop:`.
- `webview_drop.rs` : handler WebView2 (`WebMessageReceived`) installé dans
  `setup` ; vérifie l'origine de l'app, ne range que des `ICoreWebView2File`
  (chemins lus par `Path()`).
- `build.rs` : manifeste Windows (Common Controls v6) embarqué dans tous les
  binaires du paquet, tests compris (sinon `STATUS_ENTRYPOINT_NOT_FOUND`).

## Fichiers

- Configuration machine (`%APPDATA%\com.noteapp.desktop\`) : `workspaces.json`
  (`{ workspaces: [{id, name, icon, root}], activeId }`), `settings.json`
  (`theme`, `spellcheckEnabled`, `spellcheckLanguage`, `sidebarCollapsed`, et,
  facultatifs, `aiEnabled`, `aiPanelModel`, `aiInlineModel`, `aiConsent`,
  `aiDefaultScope`), `sessions/<workspaceId>.json`.
- Données locales (`%LOCALAPPDATA%\com.noteapp.desktop\`) : `run-log.jsonl`
  (exécutions de code) et `ai-log.jsonl` (demandes à l'assistant, sans texte),
  1 Mo chacun puis une archive `.1.jsonl`.
- Temporaires : `%TEMP%\NoteApp-run\<uuid>\` (exécution de code, purgés après
  24 h) et `%TEMP%\NoteApp-ai\<uuid>\` (dossier de travail vide de `claude.exe`,
  supprimé à la fin de la demande, sinon purgé après 24 h).
- Dans chaque workspace : `.note/search-index/` (tantivy ; ignoré par le scanner
  et le watcher, reconstruit à chaque ouverture).
