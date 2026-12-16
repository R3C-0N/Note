# Décisions — mode fichier simple (16/12/2026)

Décisions prises avec l'utilisateur avant réalisation. Chaque point est suivi de sa conséquence pour le code. Le code renvoie à ces sections par leur numéro (« fichier simple, § 5 »).

Objectif : clic droit sur un `.md` ou un `.txt` dans l'Explorateur, « Ouvrir avec » > Note. Le fichier s'ouvre vite, sans espace de travail et sans écrire d'entête, et se comporte comme dans un éditeur de texte, avec les outils de Note (éditeur Markdown, assistant).

## 1. Ouverture depuis l'Explorateur
- Note est proposé dans « Ouvrir avec » pour `.md`, `.markdown` et `.txt`, avec le rôle Editor, **sans devenir le programme par défaut**.
- Ce que génère `bundle.fileAssociations` de Tauri 2.12 (modèles lus dans le CLI 2.12.6) :
  - NSIS : la macro `APP_ASSOCIATE` écrit `Software\Classes\.md` (valeur par défaut) = classe de Note, après en avoir gardé l'ancienne valeur dans `<classe>_backup`. Note devient donc l'application par défaut des `.md` et `.txt` qui n'ont pas de choix explicite de l'utilisateur (`UserChoice`). `APP_UNASSOCIATE` remet la valeur gardée et supprime la classe à la désinstallation.
  - MSI (WiX) : `<ProgId Advertise="yes"><Extension Advertise="yes">` enregistre aussi l'extension vers la classe de Note (programme par défaut).
  - Le champ `role` n'est pas utilisé par ces modèles sous Windows.
- Conséquence : **`bundle.fileAssociations` n'est pas utilisé**. L'entrée « Ouvrir avec » est écrite à la main, sans toucher à la valeur par défaut des extensions :
  - classes `Note.md`, `Note.markdown` et `Note.txt` (`Software\Classes\Note.<ext>` : description, icône, `shell\open\command` = `"<exe>" "%1"`) ;
  - `Software\Classes\.<ext>\OpenWithProgids` : valeur `Note.<ext>` (liste « Ouvrir avec ») ;
  - `Software\Classes\Applications\<exe>` : `FriendlyAppName`, `SupportedTypes` (`.md`, `.markdown`, `.txt`) et commande d'ouverture.
  - NSIS : crochets `NSIS_HOOK_POSTINSTALL` et `NSIS_HOOK_POSTUNINSTALL` de `src-tauri/nsis-hooks.nsh` (contexte `SHCTX`, donc `HKCU` en installation par utilisateur), suivis d'un `SHChangeNotify`. À la désinstallation (hors mise à jour), seules ces clés et la valeur `OpenWithProgids\Note.<ext>` sont retirées.
  - MSI : fragment WiX `src-tauri/wix/open-with.wxs` (composant de valeurs de registre, retirées par Windows Installer à la désinstallation), référencé par `bundle.windows.wix.fragmentPaths` et `componentRefs`.
- Arguments : tout argument qui n'est pas une option (`-…`) et qui désigne un fichier existant est un fichier à ouvrir (chemin relatif résolu depuis le dossier de lancement).

## 2. Fenêtre « Fichiers » et instance unique
- Une seule fenêtre « Fichiers » (libellé `files`), un onglet par fichier.
- Note déjà lancé : `tauri-plugin-single-instance` reçoit les arguments ; chaque chemin est ouvert dans la fenêtre Fichiers (créée si besoin), qui passe au premier plan. Lancement sans chemin : la fenêtre principale revient au premier plan (créée si Note ne tournait qu'en mode fichier).
- Fichier déjà ouvert (même chemin, casse ignorée sous Windows) : son onglet est activé, rien n'est relu.
- Lancement à froid avec un chemin : seule la fenêtre Fichiers est créée. Aucun espace n'est ouvert (ni le dernier actif, ni l'index tantivy, ni le watcher).
- La fenêtre Fichiers charge le même front que la fenêtre principale ; un script d'initialisation pose `window.__NOTE_WINDOW__ = "files"` et `main.ts` monte alors `FilesApp` (`components/files/`, module chargé à la demande) au lieu d'`App`, dont le chargement ne change pas.
- Fermer la fenêtre Fichiers vide la liste des fichiers ouverts côté Rust. Fermer la dernière fenêtre quitte Note.
- Fermer le dernier onglet, ou l'envoyer dans un espace, ferme aussi la fenêtre Fichiers (Ctrl+O ou « Ouvrir… » ouvrent un autre fichier tant qu'elle est là).

## 3. Interface épurée
- Barre de titre : nom du fichier et chemin complet du dossier (zone de déplacement de la fenêtre), boutons de fenêtre.
- Barre d'onglets (Ctrl+Tab, Ctrl+W, clic du milieu), un bouton « Ajouter à un espace », le bouton de l'assistant si le CLI est accessible (§ 10), et pour un `.md` la bascule Riche / Markdown.
- Pas de barre latérale, de favoris, de rétroliens, de commentaires, de recherche, ni de liens entre pages (un lien `[[…]]` ou relatif ne s'ouvre pas ; un message le dit).
- Démarrage : ni index, ni orbe WebGL au lancement. Le texte s'affiche dès la réponse de `file_session` ; le panneau de l'assistant (et son orbe) n'est chargé qu'à son ouverture.

## 4. `.md` et `.txt`
- `.md` (et `.markdown`) : l'éditeur Markdown habituel (`MarkdownEditor`), modes Riche et Markdown.
- `.txt` : CodeMirror sans langage, sans décorations ni mise en forme (`lib/files/plainEditor.ts`) : historique, retour à la ligne, caractères spéciaux visibles.
- Autre extension : refusée (message).

## 5. Enregistrement
- Automatique environ 1 s après la dernière frappe ; Ctrl+S écrit tout de suite.
- Le tampon est vidé à la fermeture de l'onglet et de la fenêtre (`onCloseRequested`), avant la passerelle (§ 11) et avant un rechargement demandé.
- Rien n'est écrit tant qu'il n'y a pas eu d'édition : le front n'appelle `file_save` que si le texte diffère du dernier texte enregistré, et Rust ne réécrit pas un texte identique au texte connu (`unchanged`).

## 6. Fidélité et encodage
- Encodage gardé : UTF-8 sans BOM ou avec BOM (le BOM est retiré du texte affiché et remis à l'écriture).
- Fins de ligne détectées à l'ouverture (majoritaires : CRLF ou LF ; aucune : CRLF, comme le Bloc-notes) ; le front reçoit du LF, Rust remet la fin de ligne du fichier à l'écriture. Un fichier aux fins de ligne mélangées est réécrit avec la fin de ligne majoritaire, seulement après une édition.
- Fichier qui n'est pas en UTF-8 valide (UTF-16 compris) : ouvert en **lecture seule** avec un message ; `file_save` le refuse toujours (`unsafeWrite`).
- Fichier marqué en lecture seule sur le disque : ouvert en lecture seule, avec un message.
- Au-delà de 32 Mio, l'ouverture est refusée.
- Écriture atomique : fichier temporaire `.~note-<uuid>.tmp` dans le même dossier, puis `rename` (`note_core::fsutil::replace_file`, même mécanisme que le store, avec ses nouvelles tentatives) ; le dossier n'est jamais recréé.

## 7. Modifications externes
- Rust garde l'empreinte du fichier (taille, date, empreinte du contenu) et relit l'état du disque toutes les 700 ms pour chaque fichier ouvert (fil `files-poll`). Une écriture de Note met l'empreinte à jour sous le même verrou : elle n'est jamais prise pour une modification externe.
- Contenu changé : événement `file-changed` (`modified`). Sans modification locale en attente, le front recharge ; avec une modification en attente, bandeau de conflit « Recharger » / « Garder ma version » (écriture forcée).
- Avant d'écrire, Rust revérifie le disque : contenu changé depuis la dernière lecture ⇒ `conflict` sans rien écrire (sauf écriture forcée).
- Suppression ou renommage : événement `file-changed` (`removed`) ; bandeau « Le fichier a été supprimé ou déplacé », le texte reste en mémoire ; l'enregistrement automatique s'arrête, « Enregistrer ici » recrée le fichier au même chemin (écriture forcée). Fichier revenu : traité comme une modification.

## 8. Sécurité
- Le contenu ouvert n'est pas fiable : aucun bloc de code ne s'exécute (bouton Exécuter absent : pas de `onRunCode`), la CSP ne change pas.
- Rust tient la liste des fichiers ouverts (`files::FileSessions`). Les commandes du mode fichier ne prennent qu'un **identifiant** de fichier ouvert, jamais un chemin. Un chemin n'entre que par l'argument de lancement, l'instance unique ou la boîte de dialogue native « Ouvrir… » (commande `file_open_dialog`, ouverte par Rust).
- Aperçu des images d'un `.md` : protocole `noteatt` existant, avec l'id du fichier à la place de l'id de l'espace ; racine = dossier du fichier, mêmes contrôles (images seulement, rien hors de la racine, noms masqués refusés).
- Assistant : mêmes garde-fous que dans un espace (rendu sans HTML, consentement, CLI en liste blanche).

## 9. Images collées dans un `.md`
- Image collée sans chemin (capture, « Copier l'image ») : enregistrée dans `<nom>.assets/` à côté du fichier, nom « Image collée AAAA-MM-JJ HH-MM-SS.<ext> » (doublon : « (2) »), lien relatif `![…](<nom.assets/…>)` inséré au curseur. Le dossier n'est créé qu'au premier collage.
- Commande binaire `file_paste_image` (hors specta, comme `paste_image`), en-tête `x-note-file` ; format lu dans la signature des octets ; plafonds de `paste_image` (confirmation au-delà de 50 Mo, refus au-delà de 256 Mo).
- Fichiers copiés depuis l'Explorateur, images distantes : non pris en charge dans ce mode (message).
- `.txt` : le collage d'image ne fait rien (le texte éventuel est collé normalement).
- Ctrl+Z retire le lien, pas le fichier.

## 10. Assistant IA
- Au démarrage de la fenêtre, après l'affichage du texte, `ai_status` dit si le CLI est accessible : sinon, ni bouton ni panneau. « Accessible » : CLI trouvé (état `ok`, ou `notLoggedIn`, que le panneau explique) et assistant activé dans les réglages.
- Panneau de l'assistant (Ctrl+J ou bouton) avec le texte du fichier comme contexte ; portée « Cette note » seulement (le choix « Tout l'espace » est masqué, et Rust ramène toute demande à la portée de la note).
- Commande `file_ai_start` : la demande porte l'id du fichier (`pageId`), le titre est le nom du fichier ; les événements `ai-stream` portent l'id fixe `FILES_AI_WORKSPACE`, que la fenêtre principale ignore.
- La pilule et le menu « / » ne sont pas branchés dans ce mode.
- Réglages (thème, orthographe, assistant, consentement) : ceux de l'app, lus au démarrage de la fenêtre ; le consentement donné ici est enregistré dans `settings.json`.

## 11. Passerelle « Ajouter à un espace »
- Bouton « Ajouter à un espace » : choix de l'espace parmi ceux enregistrés, puis « Copier » ou « Déplacer ». Tampon vidé avant.
- `.md` : importé à la racine de l'espace par `FsPageStore::import` (comme un dépôt depuis l'Explorateur) : entête complété (clés inconnues gardées, id repris s'il est libre), encodage gardé, nom unique (« (2) »).
  - Copier : l'original reste intact ; l'entête n'est écrit que dans la copie.
  - Déplacer : copie vérifiée puis suppression de l'original (même contrôle que l'import en Maj : source inchangée, sinon gardée avec un avertissement).
- `.txt` : devient une page `<nom>.md` au même texte ; Déplacer supprime ensuite le `.txt` s'il n'a pas changé.
- Images `<nom>.assets/` : si le dossier existe, il suit la page (copié ou déplacé) sous `<nom final>.assets/` ; si le nom final change (collision), les liens `<ancien>.assets/` de la page sont réécrits. Le dossier devient un dossier sans `_index.md` de l'espace et ses images des pièces jointes.
- Espace actif : import par son store (cache et arbre à jour) ; autre espace : store ouvert le temps de l'import (sous `open_lock`, jamais deux stores sur le même dossier).
- Ensuite : l'onglet se ferme, la fenêtre principale passe au premier plan (créée si besoin, avec l'espace choisi comme espace actif) et ouvre la page. Rust garde la demande (`take_open_request`) ; l'événement `open-page-requested` prévient une fenêtre déjà ouverte, qui bascule d'espace si besoin.

## 12. Frontmatter déjà présent
- Dans un `.md`, un bloc `---` … `---` en tête est montré tel quel dans le texte, modifiable, jamais interprété : une extension du parseur Markdown (mode fichier seulement) le marque comme bloc d'entête, sans rendu (ni titre Setext, ni règle horizontale).

## 13. Hors périmètre
- Le fichier n'entre pas dans les espaces récents ; pas de liste « fichiers récents ».
- Un changement de réglage fait dans la fenêtre principale (thème…) n'est appliqué à la fenêtre Fichiers qu'à sa prochaine ouverture.
- Bascule d'espace dans la fenêtre principale : elle annule aussi une demande à l'assistant en cours dans la fenêtre Fichiers (`cancel_all` existant).

## 14. Tests
- Rust (`src-tauri/tests/files.rs`) : ouverture, enregistrement, fins de ligne, BOM, lecture seule non UTF-8, refus d'un id non ouvert, conflit et suppression externes, passerelle copier / déplacer (avec `<nom>.assets/`), collage d'image.
- vitest : store du mode fichier (enregistrement différé, Ctrl+S, conflit, rechargement), éditeur texte, extension d'entête.
- E2E : étape dans `src-tauri/e2e` écrite mais non lancée sans l'accord de l'utilisateur.

## 15. Réalisé (16/12/2026)
- Rust : `src-tauri/src/files.rs` (sessions de fichiers, décodage, écriture, surveillance, collage, passerelle), commandes `file_*` et `take_open_request` (`commands.rs`), fenêtre `files` (`window_theme.rs`, `lib.rs`), capacité `default` étendue à la fenêtre `files`. Tests : `src-tauri/tests/files.rs`.
- Front : `components/files/FilesApp.svelte` et `FileEditor.svelte`, `lib/files/` (store, éditeur texte, transport du collage), extension `markdown/frontmatter.ts`, lanceur remplaçable du service IA (`AiService.setStarter`), panneau sans choix de portée (`AiPanel` `noteOnly`). La fenêtre principale ouvre la page envoyée par la passerelle (`app.consumeOpenRequest`). Tests : `lib/__tests__/files-mode.test.ts`.
- Installateurs : `src-tauri/nsis-hooks.nsh` et `src-tauri/wix/open-with.wxs`. Ni installateur produit ni registre modifié pendant la réalisation : l'entrée « Ouvrir avec » et son retrait restent à vérifier sur une machine de test.
- E2E : `src-tauri/e2e/run-files-e2e.mjs` (démarrage à froid, fidélité, instance unique, rechargement, lecture seule), écrit mais pas lancé.
- Écarts : confirmation des fermetures et des grosses images par `window.confirm` (pas de dialogue de l'app dans cette fenêtre) ; les liens collés depuis le web et les fichiers autres qu'images ne sont pas collés (message).
