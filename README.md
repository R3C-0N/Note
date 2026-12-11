# Note

Application de prise de notes pour Windows. Chaque page est un **fichier
Markdown** dans un dossier que vous choisissez : vos notes restent lisibles,
modifiables et synchronisables avec n'importe quel autre outil. Note n'est
qu'une loupe sur ce dossier, rien n'est enfermé dans une base de données.

![Vue principale de Note](docs/images/vue-principale.png)

## Fonctionnalités

- **Pages en Markdown** dans un dossier (« espace de travail ») ; une page
  dossier est un vrai sous-dossier. Renommer une page renomme le fichier.
- **Éditeur riche ou Markdown brut** (CodeMirror 6) : titres, listes, tâches,
  citations, tableaux, liens entre pages, images et pièces jointes.
- **Recherche plein texte** (tantivy) dans tout l'espace, avec `Ctrl K`.
- **Panneaux côte à côte** : ouvrir un lien empile la page à côté au lieu de
  la remplacer ; onglets, favoris, pages récentes.
- **Commentaires** sur un passage, stockés à côté des notes.
- **Blocs de code** colorés, exécutables pour les langages installés.
- **Import** de fichiers depuis l'Explorateur, collage d'images et de texte
  formaté.
- **Plusieurs espaces de travail**, surveillance des fichiers modifiés hors
  de l'application.
- **Assistant d'écriture (facultatif)** : s'appuie sur le CLI
  [Claude Code](https://claude.com/claude-code) déjà installé et connecté à
  votre abonnement ; il ne lit que la note ou l'espace que vous lui confiez
  et n'écrit rien sans votre accord.
- Thèmes clair et sombre.

| Recherche | Assistant | Thème sombre |
| --- | --- | --- |
| ![Recherche plein texte](docs/images/recherche.png) | ![Assistant d'écriture](docs/images/assistant.png) | ![Blocs de code en thème sombre](docs/images/blocs-de-code-sombre.png) |

## Installation

1. Ouvrez la [dernière release](https://github.com/R3C-0N/Note/releases/latest).
2. Téléchargez `Note_X.Y.Z_x64-setup.exe` (recommandé : installation pour
   l'utilisateur courant, sans droits administrateur) ou
   `Note_X.Y.Z_x64_fr-FR.msi`.
3. Lancez l'installateur, puis choisissez le dossier de vos notes au premier
   démarrage.

Windows 10 ou 11 (x64). WebView2 est installé automatiquement s'il manque.

Note vérifie au démarrage si une nouvelle version est disponible et propose
de l'installer (désactivable dans les Réglages). Les mises à jour sont signées
et vérifiées avant installation.

### Avertissement SmartScreen

Les installateurs sont signés avec un **certificat auto-signé** (sujet
« CN=Note (R3C-0N), O=R3C-0N »). Windows ne le reconnaît pas : SmartScreen
affiche « Windows a protégé votre ordinateur » et l'éditeur apparaît comme
**« Éditeur inconnu »**. Le nom affiché ne prouve donc rien ; vérifiez plutôt
le fichier lui-même avant de l'exécuter :

1. **Empreinte du fichier** (recommandé). Chaque release contient
   `SHA256SUMS.txt`. Dans PowerShell, depuis le dossier de téléchargement :

   ```powershell
   (Get-FileHash .\Note_X.Y.Z_x64-setup.exe -Algorithm SHA256).Hash
   ```

   Le résultat doit être identique (sans tenir compte des majuscules) à la
   ligne correspondante de `SHA256SUMS.txt`.
2. **Certificat de signature** (en complément) : clic droit sur l'installateur
   → Propriétés → Signatures numériques → Détails → Afficher le certificat →
   Détails. L'« Empreinte numérique » (SHA-1) doit être
   `106698C43C8A3D554B7D8567D3986FBF915BD909`. Ou dans PowerShell :
   `(Get-AuthenticodeSignature .\Note_X.Y.Z_x64-setup.exe).SignerCertificate.Thumbprint`.

Si les deux correspondent, cliquez sur **Informations complémentaires** puis
**Exécuter quand même**. Sinon, n'exécutez pas le fichier et signalez-le
(voir [SECURITY.md](SECURITY.md)).

L'avertissement disparaîtra quand les installateurs seront signés par un
certificat reconnu (par exemple Azure Trusted Signing).

## Données

- Vos notes : le dossier choisi (fichiers `.md`, sous-dossiers, pièces
  jointes) et un dossier `.note/` (favoris, index de recherche, commentaires).
- Réglages de l'application : `%APPDATA%\com.noteapp.desktop\`.
- Journaux : `%LOCALAPPDATA%\com.noteapp.desktop\`.

Désinstaller Note ne supprime jamais vos notes.

## Contribuer

Les contributions sont les bienvenues : voir [CONTRIBUTING.md](CONTRIBUTING.md)
pour compiler, tester et proposer une modification, et
[CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md). Pour signaler une faille de
sécurité, suivez [SECURITY.md](SECURITY.md) (jamais dans une issue publique).

Documentation technique : [src-tauri/README.md](src-tauri/README.md) et
[docs/](docs/).

## Licence

[MIT](LICENSE) © 2026 Mathis MEDARD
