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

/** Entrée du type `kind` (défaut : Paragraphe). */
export function blockEntry(kind: BlockKind | null | undefined): BlockEntry {
  return BLOCKS.find((b) => b.v === kind) ?? BLOCKS[0];
}
