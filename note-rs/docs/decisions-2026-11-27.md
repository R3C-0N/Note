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

## Organisation
- Tous les sujets lancés en parallèle ; la vue scindée (et le réordonnancement, qui partage ses fichiers) passent d'abord par un plan validé par l'utilisateur.
- Un commit par lot terminé et relu, sur `develop`, sans push.
