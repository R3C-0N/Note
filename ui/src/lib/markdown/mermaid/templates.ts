// Galerie de modèles de diagrammes Mermaid (insérés au curseur).

export interface MermaidTemplate {
  id: string;
  /** Nom affiché dans la galerie. */
  name: string;
  /** Une ligne de description. */
  hint: string;
  code: string;
}

export const MERMAID_TEMPLATES: readonly MermaidTemplate[] = [
  {
    id: "flowchart",
    name: "Organigramme",
    hint: "Étapes, décisions et flux",
    code: `flowchart TD
    A[Début] --> B{Condition ?}
    B -- Oui --> C[Action]
    B -- Non --> D[Autre action]
    C --> E[Fin]
    D --> E`,
  },
  {
    id: "sequence",
    name: "Séquence",
    hint: "Échanges entre acteurs dans le temps",
    code: `sequenceDiagram
    participant U as Utilisateur
    participant A as Application
    participant S as Serveur
    U->>A: Ouvre la page
    A->>S: Requête
    S-->>A: Réponse
    A-->>U: Affiche le résultat`,
  },
  {
    id: "gantt",
    name: "Gantt",
    hint: "Planning de tâches",
    code: `gantt
    title Planning
    dateFormat YYYY-MM-DD
    section Conception
    Cahier des charges :a1, 2026-01-05, 7d
    Maquettes          :a2, after a1, 5d
    section Réalisation
    Développement      :b1, after a2, 14d
    Tests              :b2, after b1, 5d`,
  },
  {
    id: "state",
    name: "États",
    hint: "Machine à états",
    code: `stateDiagram-v2
    [*] --> Brouillon
    Brouillon --> Relecture : soumettre
    Relecture --> Brouillon : corriger
    Relecture --> Publié : valider
    Publié --> [*]`,
  },
  {
    id: "class",
    name: "Classes",
    hint: "Structure d'objets et relations",
    code: `classDiagram
    class Page {
      +String titre
      +String contenu
      +enregistrer()
    }
    class Dossier {
      +String nom
      +ajouter(Page p)
    }
    Dossier "1" o-- "*" Page : contient`,
  },
  {
    id: "pie",
    name: "Camembert",
    hint: "Répartition en parts",
    code: `pie title Répartition
    "Notes" : 45
    "Tâches" : 30
    "Archives" : 25`,
  },
  {
    id: "er",
    name: "Entités-relations",
    hint: "Modèle de données",
    code: `erDiagram
    ESPACE ||--o{ PAGE : contient
    PAGE ||--o{ COMMENTAIRE : porte
    PAGE {
      string id
      string titre
    }`,
  },
  {
    id: "mindmap",
    name: "Carte mentale",
    hint: "Idées autour d'un thème",
    code: `mindmap
  root((Projet))
    Objectifs
      Délais
      Budget
    Équipe
      Design
      Développement
    Risques`,
  },
  {
    id: "timeline",
    name: "Frise chronologique",
    hint: "Événements datés",
    code: `timeline
    title Historique
    2024 : Idée
    2025 : Prototype : Premiers tests
    2026 : Version 1`,
  },
  {
    id: "journey",
    name: "Parcours utilisateur",
    hint: "Étapes et satisfaction",
    code: `journey
    title Prise de notes
    section Matin
      Ouvrir l'app: 5: Moi
      Écrire une note: 4: Moi
    section Soir
      Relire: 3: Moi`,
  },
];
