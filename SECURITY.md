# Politique de sécurité

## Versions prises en charge

Seule la **dernière version publiée** reçoit des correctifs de sécurité.
Note se met à jour d'elle-même (proposition au démarrage) : installez la
dernière version avant de signaler un problème.

## Signaler une vulnérabilité

**N'ouvrez pas d'issue publique** pour une faille de sécurité.

Utilisez le signalement privé de GitHub :
[Security → Report a vulnerability](https://github.com/R3C-0N/Note/security/advisories/new)
(GitHub Security Advisories). Le rapport n'est visible que du mainteneur.

Indiquez si possible :

- la version de Note et de Windows ;
- la description du problème et son impact (lecture ou écriture de fichiers
  hors de l'espace de travail, exécution de code, contournement de la CSP,
  fuite vers l'assistant IA, mise à jour falsifiée…) ;
- les étapes pour le reproduire, ou une preuve de concept minimale ;
- une piste de correction si vous en avez une.

## Ce qui suit

- accusé de réception sous 7 jours ;
- évaluation et, si la faille est confirmée, correctif publié dans une
  nouvelle version ;
- publication de l'avis de sécurité une fois le correctif disponible, avec
  mention de votre contribution si vous le souhaitez.

## Périmètre

Dans le périmètre : l'application (Rust et interface), ses installateurs,
le mécanisme de mise à jour et les workflows de publication de ce dépôt.

Hors périmètre : le CLI Claude Code lui-même, WebView2 et les failles des
dépendances déjà publiées (signalez-les à leur projet ; une mise à jour de la
dépendance dans Note reste bienvenue par PR).
