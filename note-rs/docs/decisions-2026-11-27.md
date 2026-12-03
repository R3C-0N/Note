# Décisions — lot du 27/11/2026

Décisions prises avec l'utilisateur avant réalisation. Chaque point est suivi de sa conséquence pour le code.

## 1. Infobulle des noms tronqués (panneau latéral)
- **Infobulle maison**, affichée **seulement si le nom est réellement tronqué** (`scrollWidth > clientWidth`).
- Style de l'app (variables CSS du thème), délai court (~400 ms), placée à droite du nom (peut déborder du panneau), masquée pendant un glisser et au clic.
- S'applique aux pages et dossiers de l'arbre, aux épinglées, aux tuiles Récents et au nom de l'espace de travail. Remplace les `title` natifs existants dans le panneau (pas de double bulle).

## 2. Redimensionnement du panneau latéral
- Poignée sur le bord droit du panneau. Plage libre **200–480 px**. Relâcher **sous 160 px** bascule en mode réduit ; entre 160 et 200 px, la largeur revient à 200 px.
- Le mode réduit est **le « dos » de 52 px existant** (pas de nouveau mode). Le redéplier rend la dernière largeur.
- **Clic simple (sans glisser) sur la poignée = replier / déplier.** Pas de double-clic, pas de raccourci clavier nouveau.
- Largeur mémorisée **par espace de travail** (`sidebarWidth` de la session, déjà prévu). Pas de transition de largeur pendant le glisser.

## 3. Sélecteur de type de bloc dans la bulle de format
- Remplace les boutons H1/H2, **à la même place, dans le groupe « … »**.
- Contient les **6 types existants** : Paragraphe, Titre 1, Titre 2, Titre 3, Citation, Bloc de code (même liste que la barre d'outils fixe ; appel à `editor.block(kind)`). Le bouton « Citation » séparé de « … » disparaît (doublon).
- Le bouton affiche **le type courant** (« H2 ▾ », « ¶ »…).
- Se déplie **verticalement au survol**, animation dans l'esprit de « … » (max-height + cascade). Sens **vers l'extérieur** : vers le haut si la bulle est au-dessus de la sélection, vers le bas si elle est dessous.
- Pas d'extra : pas de raccourcis de titre, pas de refonte de la barre fixe.
- Une entrée « Diagramme » sera ajoutée ensuite (voir 4), dans ce sélecteur et dans celui de la barre fixe.

## 4. Diagrammes Mermaid
- Bloc ` ```mermaid ` en Markdown. **Mode riche** : toujours le diagramme rendu, avec un **bouton ✎ Éditer** qui ouvre une fenêtre **code | aperçu en direct** côte à côte. **Mode Markdown** : code seul, rien de rendu.
- Création : saisie de ` ```mermaid `, entrée **« Diagramme »** dans les sélecteurs de type de bloc, **galerie de modèles** (organigramme, séquence, Gantt, états, classes, camembert…).
- Inclus : **message d'erreur de syntaxe** dans le cadre, **thème clair/sombre suivi** (re-rendu au changement), **zoom / plein écran** (pan + zoom), **copier / exporter en SVG et PNG**.
- Mermaid chargé en import dynamique (chunk séparé). Ne pas assouplir la CSP (`unsafe-eval`, `blob:`) sans accord.

## 5. Réordonner les onglets par glisser
- Pendant le glisser, **les onglets s'écartent** pour faire la place (animation), l'onglet tenu suit la souris.
- L'onglet actif suit l'onglet déplacé ; l'ordre est persisté (déjà le cas via la session).

## 6. Vue scindée (onglets côte à côte)
- Modèle **« groupes » façon VS Code** : chaque zone a **sa propre barre d'onglets** ; on déplace des onglets d'une zone à l'autre. Les panneaux empilés existants restent à l'intérieur de chaque zone.
- **N colonnes côte à côte** (horizontal uniquement), créées en déposant un onglet sur le bord gauche/droit d'une zone ; centre d'une zone = ajouter l'onglet à cette zone. Retour visuel : **aperçu fantôme** de la future colonne.
- **Même note dans deux zones autorisée**, synchronisée (mécanisme `publishLive` existant).
- **Séparateurs redimensionnables** entre zones ; **barre d'outils de format dans chaque zone** ; **une zone vidée se ferme** automatiquement.
- **Curseur, défilement et historique d'annulation conservés par onglet** (aujourd'hui perdus au changement d'onglet).
- **Glisser une page depuis l'arbre** du panneau latéral vers une barre d'onglets ou un bord de zone l'ouvre à cet endroit (en plus du rangement existant dans l'arbre).

### Compléments tranchés après le plan (vue scindée)
- **Page déjà ouverte ailleurs** (clic dans l'arbre) : on active l'onglet existant (zone active d'abord, sinon l'autre zone, qui devient active). Un doublon ne se crée que par glisser ou « nouvelle colonne ».
- **Zone active** : dernière zone focalisée/cliquée, signalée par un léger contour ; Ctrl+W, Ctrl+Tab, Ctrl+N, « + », l'arbre et la recherche agissent sur elle.
- **Fenêtre étroite** : largeur minimale ~320 px par zone ; si les zones ne tiennent pas, le panneau latéral se replie d'abord, puis la rangée de zones défile horizontalement. Aucune zone n'est fermée d'office.
- **Repli automatique du panneau latéral** conservé : il se replie dès qu'une zone a des panneaux empilés ; cliquer le dos ferme les panneaux empilés de la zone active.
- **Barre de titre** : chaque barre d'onglets est déplaçable par son espace vide ; les boutons de fenêtre restent dans la barre de la zone la plus à droite.
- **Commentaires** : panneau à droite de la zone où il a été ouvert ; il suit la page ; masqué si aucune zone ne l'affiche.
- **Raccourcis ajoutés** : Ctrl+\ (scinder à droite), Ctrl+1…8 (aller à la zone N), Ctrl+Maj+PgPréc/PgSuiv (déplacer l'onglet actif), entrée « Ouvrir dans une nouvelle colonne » dans les menus contextuels de l'arbre et des onglets.
- **Scinder à droite au clavier** : **Ctrl+Alt+→** (accessible en AZERTY) ; Ctrl+\ reste reconnu seulement par la touche physique QWERTY et **jamais** avec AltGr (AltGr+8 doit toujours taper « \ »).
- **Fenêtre étroite** : quand je rouvre le panneau latéral (clic sur le dos, Ctrl+K), **ma demande gagne** : le panneau se rouvre et les zones défilent ; le repli automatique ne revient que si je le referme ou le redimensionne.
- **Boutons de fenêtre** (réduire/agrandir/fermer) **toujours visibles** en haut à droite de la fenêtre, même quand les zones défilent.
- **Glisser dans l'arbre** : déposer dans l'arbre range ; déposer sur une barre d'onglets ou une zone ouvre. Pas de touche de modification.
- **Plan validé** en 7 lots : id d'onglet → réordonner → mémoire curseur/défilement/annulation → modèle de zones + session rétrocompatible → N colonnes → glisser entre zones → glisser depuis l'arbre.

## 7. Sélecteur d'emoji de l'arbre
- Le sélecteur d'emoji ouvert depuis une page/un dossier de l'arbre s'affiche en entier par-dessus l'interface (plus rogné par le panneau latéral), ancré à l'icône, toujours dans la fenêtre.

## 8. Coller un fichier ou une image (Ctrl+V)
- Le fichier collé est **copié dans le dossier de la note ouverte** (même règle que le glisser-déposer : dossier du `.md`, ou le dossier lui-même pour une page-dossier) et le **lien est inséré au curseur** (`![…](<…>)` pour une image, `[…](<…>)` sinon ; doublon → suffixe « (2) »).
- Capture d'écran sans nom : **nom horodaté** « Image collée AAAA-MM-JJ HH-MM-SS.png ».
- **Ctrl+Z retire le lien ET supprime le fichier** créé par ce collage ; Ctrl+Y (rétablir) le recrée.
- Presse-papiers avec **texte + images** (Word, navigateur) : on colle **le texte ET on importe les images**, liens ajoutés après le texte.
- Taille : **avertissement (confirmation) au-delà de ~50 Mo** pour un contenu collé sans chemin ; pas de limite pour un fichier copié depuis l'Explorateur.
- Toujours une copie ; même comportement en mode riche et Markdown ; refus en lecture seule et sur une page pièce jointe.
- **Origine des images** (déduite des formats du presse-papiers) :
  - images dont on a les pixels (capture, Paint, « Copier l'image » d'un navigateur, `<img src="data:…">`) → **importées** ;
  - images qui ne sont qu'une adresse (`<img src="https://…">` d'une sélection web) → **téléchargées en local après confirmation** (« Télécharger N images depuis exemple.com ? ») ; le téléchargement passe par Rust (pas d'élargissement de la CSP), avec délai et taille maximale ; refus ou échec → le lien n'est pas inséré, toast récapitulatif ;
  - Ctrl+Z ne supprime pas : il **met le fichier de côté** (`.note/paste-undo/`) seulement s'il est inchangé (chemin, taille, date, empreinte) et qu'aucune autre page n'y pointe, sinon seul le lien est retiré avec un avertissement ; Ctrl+Y le remet. Les fichiers de côté sont **purgés dans la corbeille Windows** à la fermeture / au changement d'espace de travail.
  - **Même règle pour le glisser-déposer en copie** ; pour un déplacement (Maj), Ctrl+Z ne retire que le lien.
  - **image de rendu Office** (Word/Excel/Outlook ajoutent une capture de la sélection) → **ignorée** : seul le texte (et les vraies images incluses) est collé.

## 9. Tableaux Markdown (décidé le 02/12/2026)
- **Étape 1** : en mode riche, un tableau GFM (`| a | b |` + `|---|---|`) s'affiche comme un **vrai tableau, non modifiable** (en-tête, alignements `:---:`, mise en forme en ligne des cellules). Le texte reste modifiable en mode Markdown ; en mode riche le tableau se comporte comme un bloc atomique (comme une image ou un diagramme Mermaid : Retour arrière / Suppr le sélectionnent puis le suppriment). Mode Markdown inchangé.
- Puis **installeur**.
- Ensuite, rendre le tableau **modifiable en mode riche**, dans l'ordre : A (style), B (aide à la saisie : insertion, Tab/Maj+Tab, alignement), C (rendu ↔ texte au curseur), D (édition cellule par cellule, ajout/suppression de lignes et colonnes).
- **Choix du 02/12/2026 (formulaire)** :
  - **A — style** : lignes horizontales seules (séparateur sous l'en-tête plus marqué, fins séparateurs entre rangées, pas de traits de colonnes).
  - **B — insertion** : entrée « Tableau… » dans les sélecteurs de type de bloc (bulle + barre fixe) qui ouvre une **grille de taille** à survoler (lignes × colonnes).
  - **B — touches** : **Tab / Maj+Tab** = cellule suivante / précédente (Tab dans la dernière cellule ajoute une ligne) ; **Entrée** = cellule du dessous (Entrée en dernière ligne ajoute une ligne ; Maj+Entrée = saut de ligne) ; **alignement automatique** des colonnes du Markdown (espaces) en quittant le tableau.
  - **C sautée** : **édition directe dans les cellules du tableau rendu (D)** dès le départ ; le mode Markdown reste le secours.
  - **D — structure** : **poignées « + » au survol** des bords (insérer ligne / colonne) **et barre d'outils au-dessus du tableau** quand il est actif (+ ligne, + colonne, alignement de colonne, supprimer ligne / colonne / tableau).
- **Plan validé (02/12/2026, formulaire f3)** :
  - **Approche (b)** : le tableau reste du texte Markdown dans le document ; décorations (`|` masqués et atomiques, rangées en grille, ligne `|---|` = trait sous l'en-tête) ; curseur, historique, bulle, collage, IME et restauration d'onglet natifs.
  - **Maj+Entrée** dans une cellule insère `<br>`, affiché comme un saut de ligne.
  - **Alignement automatique** du Markdown : en mode riche seulement, en quittant le tableau, **hors historique** d'annulation.
  - **Entrée sur une dernière rangée vide** : la retire et place le curseur sous le tableau.
  - **Tableaux larges** : toujours modifiables ; les colonnes se resserrent et le texte revient à la ligne dans les cellules (le rendu en lecture seule ne reste que pour les tableaux hors plafonds : > 100 colonnes ou > 2 000 cellules).
  - **Pas de raccourci** de barre pour commencer.
  - **Alt+↑/↓** déplace la rangée dans le corps du tableau (jamais l'en-tête).
  - **Coller un tableau (Excel, web, TSV) dans une cellule** : **remplit les cellules à partir de la cellule courante**, comme un tableur, en ajoutant rangées et colonnes au besoin.
    - Seul un **vrai tableau** (HTML `<table>`, TSV avec tabulations, tableau Markdown) remplit plusieurs cellules ; un **texte de plusieurs lignes sans tabulation** reste dans la cellule courante avec des `<br>` (décision orchestrateur, 02/12/2026). Les rangées / cellules masquées d'Excel sont ignorées ; au-delà des plafonds, le texte est collé sous le tableau.
  - **Tableau dans une liste ou une citation** : reste en texte brut.
  - **Supprimer la rangée d'en-tête** : interdit (« Supprimer le tableau » reste possible).
  - Lots : 1 style → 2 opérations pures → 3 rendu éditable → 4 garde de cellule → 5 touches → 6 mise en forme dans les cellules → 7 alignement automatique → 8 insertion « Tableau… » → 9 barre + poignées « + » → 10 collage d'un tableau dans une cellule → 11 E2E. Un commit par lot relu.

## 10. Version 1.3.0 — coloration syntaxique et exécution du code (décidé le 03/12/2026, formulaire f4)
- **Coloration légère** (mode riche) : les blocs ``` **sans langage** et le **`code en ligne`** reçoivent une coloration générique (mots-clés courants, chaînes, nombres, commentaires).
- **Coloration complète** des blocs avec langage (```python…), chargée **à la demande** : web (JavaScript, TypeScript, JSON, HTML, CSS), scripts (Python, PowerShell, Bash, SQL), compilés (C#, Rust, C/C++, Java, Go), configuration (YAML, TOML, XML, Markdown, Dockerfile).
- **Choix du langage** : **barre au-dessus du bloc actif**, à l'aspect de la pilule (comme la barre du tableau) : sélecteur de langage, copier, exécuter. Le langage reste stocké dans la clôture Markdown.
- **Exécution** dans un **terminal externe** (Windows Terminal, sinon la console), pour : **PowerShell, Python, Node.js (JS/TS), Bash (Git Bash, sinon WSL), C# (`dotnet run fichier.cs`)**. SQL non exécutable en 1.3.0 (pas de base cible). Interpréteur absent → message clair.
- **Aucune confirmation** avant exécution ; l'exécution est toujours un geste explicite (bouton), jamais automatique.
- **Dossier de travail** : le dossier de la note.
- **Extras** : bouton **copier** et **numéros de ligne** dans les blocs. Pas de bouton arrêter/relancer ni de raccourci d'exécution.
- **Choix du 03/12/2026 (formulaire f5)** :
  - Coloration complète aussi en mode Markdown ; pas de barre de bloc en mode Markdown ; « copier » seulement dans la barre.
  - Choisir un langage écrit le nom long dans la clôture (`python`, `powershell`, `csharp`) ; un alias tapé à la main est conservé.
  - Exécution dans un **nouvel onglet** de la fenêtre Windows Terminal existante ; PowerShell lancé **sans profil** ; TypeScript via Node 22.18+ natif, sans téléchargement automatique d'outils.
  - Code contenant des caractères bidirectionnels invisibles : exécution refusée, et ces caractères sont rendus visibles.
  - Avant d'exécuter, l'app enregistre la note et **Rust vérifie que le code figure dans un bloc de ce langage** du fichier enregistré.
  - **Journal local** des exécutions : date, note, langage, interpréteur, taille et empreinte du code (jamais le code), 1 Mo maximum.
  - Bouton « Exécuter » **grisé 2 s** après une modification du bloc venue d'ailleurs (synchronisation, autre colonne).
  - Le code est écrit dans un dossier temporaire (`%TEMP%\NoteApp-run\…`) et lu par un lanceur fixe ; aucune donnée de l'utilisateur sur la ligne de commande.
  - Plan validé en 10 lots : 1 coloration complète → 2 coloration générique → 3 numéros de ligne → 4 barre des blocs → 5-6 exécution côté Rust (en parallèle de 2 à 4) + relecture de sécurité → 7 bouton Exécuter → 8 E2E (lanceur factice) → 9 documentation → 10 version 1.3.0, puis installeur 1.3.0 et mise à jour de Note sur le poste de l'utilisateur.
- **Réalisé (1.3.0)** :
  - **Coloration complète** (riche et Markdown) : registre de 20 langages (`code/languages.ts` : id canonique, alias, exécutable ou non), premier mot de l'info de clôture, grammaires chargées par `import()` (repli en texte brut, nouvel essai après 30 s en cas d'échec). Seul le contenu des blocs ``` avec langage est coloré (pas le HTML du document) ; JSX pour `tsx` seulement ; couleurs en variables `--code-*`, clair et sombre, contraste ≥ 4,5:1. Mermaid et langage inconnu : sans coloration.
  - **Coloration générique** (mode riche) des blocs ``` sans langage, des blocs indentés et du code en ligne : chaînes, nombres, commentaires, mots-clés en mot entier ; prudente (`//` d'une URL, `src/**/*.ts`, `git checkout -- f` ne sont pas des commentaires) ; rien dans les tableaux ni Mermaid. Le code en ligne garde un fond continu.
  - **Numéros de ligne** dans les blocs ``` et indentés (mode riche), comptés depuis le début du bloc, calculés pour les lignes visibles seulement ; gouttière élargie à 100 et 1000 lignes ; jamais copiés ; rien sur Mermaid ni les tableaux.
  - **Entrée dans un bloc** : indentation et préfixe (`>`, espaces d'une liste) recopiés littéralement, quel que soit le langage ; sur la ligne d'ouverture d'un bloc de liste, le marqueur devient des espaces.
  - **Barre du bloc actif** (mode riche ; jamais sur un bloc indenté ni Mermaid) : sélecteur de langage (filtre sans casse ni accents, ↑/↓/Entrée/Échap, compatible IME ; une seule étape d'annulation), **copier** (coche 1,5 s, « Copié » annoncé), **Exécuter**. Lecture seule : sélecteur désactivé, copier permis, Exécuter caché. Choisir un langage ne remplace que le premier mot de l'info (`title="x"` conservé).
  - **Bouton Exécuter** : visible seulement pour PowerShell, Python, JavaScript, TypeScript, Bash et C#. **Caché** pour SQL, pour un langage non exécutable, et pour un bloc que Rust ne reconnaîtrait pas : **bloc dans une citation** ou **tabulation** dans le préfixe ou l'indentation (`code/runnable.ts`, parité avec Rust par `run-parity.json`, testée des deux côtés).
  - **Gardes du bouton** : geste réel exigé (`isTrusted`) ; clic ignoré **400 ms** après l'apparition ou le déplacement de la barre ; **1 s** anti double-clic après un lancement ; **grisé 2 s** après une modification externe du bloc (texte remplacé, collage, dépôt, collage de tableau) ; Entrée / Espace maintenus ne relancent pas. Envoi déjà en cours → toast d'information ; page en conflit → résoudre le conflit d'abord.
  - **Avant l'appel** : refus côté front si l'espace a changé, pièce jointe, bascule ou déplacement en cours ; la page est enregistrée, puis Rust (`run_code_block`) contrôle dans l'ordre : Windows seulement ; code ≤ 1 Mo, sans caractère nul ni **caractère invisible** (U+202A–202E, U+2066–2069, U+200E, U+200F, U+061C, U+200B, U+2060, U+FEFF hors début ; U+00AD, U+200C, U+200D admis) — les mêmes sont rendus visibles dans l'éditeur ; workspace attendu ; page existante et non pièce jointe ; **code présent dans un bloc de ce langage du fichier enregistré** (repérage CommonMark, ≤ 3 espaces, contexte de liste, clôtures d'un commentaire HTML ignorées) ; dossier de la note existant.
  - **Interpréteurs** détectés à chaque exécution : PowerShell `pwsh.exe` sinon `powershell.exe` (`-NoLogo -NoProfile -ExecutionPolicy Bypass -File`) ; Python `py -3 -X utf8` sinon `python.exe` dont `--version` réussit (le faux `python.exe` du Store est ignoré), `PYTHONUTF8=1` ; JavaScript `node.exe` ; TypeScript `node.exe` ≥ 22.18 (`--experimental-strip-types` de 22.6 à 22.17) ; Bash : Git Bash (registre puis `git.exe`, sans `--login`, jamais `System32\bash.exe`) sinon WSL avec une distribution installée ; C# : SDK .NET 10 (`dotnet --list-sdks`), **`dotnet run --no-launch-profile --file <snippet.cs>`** (un `.csproj` du dossier de la note n'est pas lancé à la place).
  - **Messages** (`Unavailable`, affichés tels quels en toast) : « Python est introuvable. Installez-le depuis python.org (ou `winget install Python.Python.3.13`), puis relancez NoteApp. » ; « Node.js est introuvable… » ; « TypeScript demande Node.js 22.18 ou plus récent (version trouvée : X). » ; « Bash est introuvable : installez Git for Windows ou WSL. » ; « Le SDK .NET 10 est requis (`dotnet run fichier.cs`)… » ; « L'exécution du code n'est prise en charge que sous Windows dans cette version. » ; « Le code à exécuter ne correspond à aucun bloc enregistré de cette page. Réessayez après l'enregistrement. » Succès : « Lancé dans Windows Terminal : <interpréteur> ».
  - **Lancement** : fichiers dans `%TEMP%\NoteApp-run\<UUID>\` (`snippet.<ext>`, BOM pour `.ps1`, LF pour `.sh` ; `job.json` ; gabarit constant `run.ps1` qui lit `job.json`, s'arrête net si la préparation échoue, convertit le chemin pour WSL par `wsl.exe` en chemin absolu). Hôte : Windows PowerShell 5.1 `-NoProfile -NoExit`. **Windows Terminal** (`wt.exe -w 0 new-tab`, titre « NoteApp · <Langage> ») ; si `wt` est absent, si le chemin contient `;` ou `"`, ou si son lancement échoue : **repli sur une nouvelle console** (`CreateProcessW`, sans redirection des sorties). Aucune donnée de l'utilisateur sur une ligne de commande.
  - **Purge** des dossiers temporaires de plus de **24 h**, au démarrage et à chaque exécution : seuls les sous-dossiers ordinaires **nommés par un UUID** sont supprimés ; racine lien ou jonction refusée ; erreurs ignorées (terminal encore ouvert).
  - **Journal** `run-log.jsonl` dans `%LOCALAPPDATA%\com.noteapp.desktop` : une ligne par tentative, **refus compris** (date, workspace, page, langage, interpréteur, terminal, taille et empreinte du code, succès, message d'erreur ; jamais le code). Au-delà de 1 Mo : renommé en `run-log.1.jsonl` (ancien écrasé) ; écriture et rotation sérialisées ; une erreur de journal n'empêche pas l'exécution.
  - **Tests** : unitaires front (vitest) et Rust (dont parité des alias `run-aliases.json` et des blocs `run-parity.json`) ; étape E2E (coloration, barre, exécution simulée par `NOTEAPP_FAKE_LAUNCH` / `NOTEAPP_FAKE_TOOLCHAIN`, sous `test-hooks` seulement).
- **Limites connues (1.3.0)** :
  - Une **note piégée s'exécute en un clic**, avec les droits de l'utilisateur et sans bac à sable : conséquence assumée de « aucune confirmation ». Les numéros de ligne et le refus des caractères invisibles limitent seulement le code dissimulé.
  - Une **faille XSS dans la webview** pourrait enregistrer une note puis l'exécuter (la vérification de Rust ne l'empêche pas) ; la vraie protection est la CSP (`script-src 'self'`) et l'absence d'IPC distante.
  - C# : un `global.json` (`sdk.paths`) du dossier de la note ou d'un parent peut choisir le SDK .NET utilisé.
  - PowerShell : `-ExecutionPolicy Bypass` contourne la politique de l'utilisateur, mais une GPO (`MachinePolicy`) peut quand même bloquer le script.
  - Le code peut accéder au réseau ; `dotnet run` peut télécharger des paquets (`#:package`).
  - Un échec de l'onglet Windows Terminal **après** son démarrage n'est pas détecté (pas de repli console dans ce cas).
  - Pas de contrôle de propriétaire ni d'ACL sur `%TEMP%\NoteApp-run` (risque seulement si `TMP` pointe vers un dossier partagé).
  - Journal : des refus en masse peuvent faire sortir d'anciennes lignes par rotation (une seule archive).
  - Pas d'exécution depuis une citation ni d'un bloc indenté par tabulation (bouton caché).
  - macOS et Linux non pris en charge (message clair). Pistes : Terminal.app (`open -a Terminal` + script) ; `x-terminal-emulator` ou `gnome-terminal --`.
  - TypeScript : suppression des types seulement (Node) ; pas d'`enum`, de `namespace` ni de syntaxe à transformer ; jamais `npx tsx`.
  - WSL : le dossier de la note est vu par `/mnt/…` ; une note sur un partage réseau (chemin UNC) peut ne pas servir de dossier de travail (WSL, `cmd`).

## Organisation
- Tous les sujets lancés en parallèle ; la vue scindée (et le réordonnancement, qui partage ses fichiers) passent d'abord par un plan validé par l'utilisateur.
- Un commit par lot terminé et relu, sur `develop`, sans push.
