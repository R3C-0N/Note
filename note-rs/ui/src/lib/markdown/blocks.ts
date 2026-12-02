// Types de bloc proposés par les sélecteurs de style : menu de la barre d'outils
// fixe (FormatToolbar) et sélecteur de la pilule de sélection (FormatPill). Une
// entrée ajoutée ici apparaît dans les deux.
import type { BlockKind } from "./format";

export type BlockEntry = {
  v: BlockKind;
  /** Libellé complet (menus, aria-label). */
  label: string;
  /** Libellé court du bouton de la pilule (« H2 ▾ », « ¶ ▾ »). */
  short: string;
};

export const BLOCKS: readonly BlockEntry[] = [
  { v: "paragraph", label: "Paragraphe", short: "¶" },
  { v: "h1", label: "Titre 1", short: "H1" },
  { v: "h2", label: "Titre 2", short: "H2" },
  { v: "h3", label: "Titre 3", short: "H3" },
  { v: "quote", label: "Citation", short: "”" },
  { v: "code", label: "Bloc de code", short: "{ }" },
];

/**
 * Entrée « Diagramme » des sélecteurs, après les types de bloc : ouvre la
 * galerie de modèles Mermaid (`MarkdownEditor.diagramGallery`), le modèle choisi
 * est inséré au curseur. Ce n'est PAS un `BlockKind` (`setBlock` ne s'applique
 * pas) : jamais « type courant » d'un sélecteur.
 */
export type DiagramEntry = { v: "diagram"; label: string; short: string };

export const DIAGRAM: DiagramEntry = { v: "diagram", label: "Diagramme", short: "◇" };

export type MenuEntry = BlockEntry | DiagramEntry;

/** Entrées des sélecteurs : les types de bloc, puis « Diagramme ». */
export const BLOCK_MENU: readonly MenuEntry[] = [...BLOCKS, DIAGRAM];

/**
 * Type « Tableau » : rapporté par `cursorState` quand la sélection est dans un
 * tableau modifiable. Pas une entrée des menus (le type d'un tableau ne change
 * pas) : seulement le libellé des sélecteurs, alors désactivés.
 */
export const TABLE_BLOCK: BlockEntry = { v: "table", label: "Tableau", short: "▦" };

/** Entrée du type `kind` (défaut : Paragraphe). */
export function blockEntry(kind: BlockKind | null | undefined): BlockEntry {
  if (kind === "table") return TABLE_BLOCK;
  return BLOCKS.find((b) => b.v === kind) ?? BLOCKS[0];
}
