// Pièces jointes de l'arbre : renommage (décision 28 : présélection, extension,
// noms refusés), message de suppression d'un dossier (décision 13). Fonctions
// pures, testées à part.

/** Nom sans ses points et espaces finaux (Windows les ignore ; même règle que `extensionOf` et le backend). */
const trimTail = (name: string) => name.replace(/[. ]+$/, "");

/**
 * Fin de la présélection du champ « Renommer » : le nom **sans** son extension
 * (« rapport.final.pdf » → « rapport.final », « a.pdf. » → « a »). Sans
 * extension, ou nom qui commence par son seul point (« .env ») : tout le nom.
 */
export function stemEnd(name: string): number {
  const dot = trimTail(name).lastIndexOf(".");
  return dot > 0 ? dot : name.length;
}

/** Extension d'un nom (sans le point, casse conservée, points et espaces finaux ignorés), `""` s'il n'en a pas (même règle que `stemEnd`). */
export function extOf(name: string): string {
  const n = trimTail(name);
  const dot = n.lastIndexOf(".");
  return dot > 0 ? n.slice(dot + 1) : "";
}

/**
 * Changement d'extension entre deux noms (comparaison sans casse : « .PNG » →
 * « .png » n'en est pas un ; « a.pdf » → « a.pdf. » non plus). `null` si
 * l'extension est la même ; sinon l'ancienne et la nouvelle (`""` = pas d'extension).
 */
export function extensionChange(oldName: string, newName: string): { from: string; to: string } | null {
  const from = extOf(oldName);
  const to = extOf(newName.trim());
  return from.toLowerCase() === to.toLowerCase() ? null : { from, to };
}

/**
 * Nom refusé pour une pièce jointe (le backend le refuse aussi) : vide une fois
 * les points et espaces finaux retirés, ou en `.md` (sans casse ; `_index.md`
 * compris), réservé aux pages. Renvoie le message à afficher, `null` si accepté.
 */
export function attachmentNameError(name: string): string | null {
  const n = trimTail(name.trim());
  if (!n) return "Le nom du fichier ne peut pas être vide.";
  if (n.toLowerCase().endsWith(".md")) return "Une pièce jointe ne peut pas porter l'extension « .md » : elle est réservée aux pages. Choisissez une autre extension.";
  return null;
}

/** Texte de l'avertissement « changement d'extension » (dialogue de confirmation). */
export function extensionWarning(c: { from: string; to: string }): string {
  const what = !c.to ? `retirer l'extension « .${c.from} »` : !c.from ? `ajouter l'extension « .${c.to} »` : `remplacer l'extension « .${c.from} » par « .${c.to} »`;
  return `Vous allez ${what}. Le fichier risque de ne plus s'ouvrir avec la bonne application.`;
}

const plural = (n: number, one: string, many: string) => `${n} ${n > 1 ? many : one}`;

/** « 3 pages et 2 pièces jointes », « 1 page », « 1 page et 1 pièce jointe »… (parties nulles omises). */
export function countLabel(pages: number, attachments: number): string {
  const parts: string[] = [];
  if (pages > 0 || attachments === 0) parts.push(plural(pages, "page", "pages"));
  if (attachments > 0) parts.push(plural(attachments, "pièce jointe", "pièces jointes"));
  return parts.join(" et ");
}

/**
 * Lignes de détail de la confirmation de suppression, d'après `deletePreview` :
 * `pages` = tous les nœuds supprimés (la page ou le dossier et ses descendants,
 * pages et pièces jointes) ; `attachments` = parmi eux, les pièces jointes ;
 * `otherFiles` = fichiers non affichés dans l'arbre qui partiraient aussi.
 */
export function deleteDetails(p: { pages: string[]; attachments: string[]; otherFiles: number }, isFolder: boolean): string[] {
  const { otherFiles } = p;
  const lines: string[] = [];
  if (isFolder) {
    const att = p.attachments.length;
    lines.push(`${countLabel(p.pages.length - att, att)} (le dossier et son contenu)`);
  }
  if (otherFiles > 0) {
    lines.push(`${plural(otherFiles, "autre fichier", "autres fichiers")} du dossier, non ${otherFiles > 1 ? "affichés" : "affiché"} dans l'arbre (fichiers cachés ou système…)`);
  }
  return lines;
}
