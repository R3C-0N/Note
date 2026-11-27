// Blocs ```mermaid : logique pure (arbre syntaxique, texte), sans Mermaid ni DOM.
//
// Un bloc Mermaid est un `FencedCode` au premier niveau du document (pas dans
// une liste ni une citation : leurs préfixes de ligne feraient partie du code)
// dont le premier mot de l'info est `mermaid`, et qui est FERMÉ : un ```mermaid
// sans clôture court jusqu'à la fin du document (CommonMark) ; le remplacer par
// un diagramme masquerait toute la suite de la page.
import { syntaxTree } from "@codemirror/language";
import type { EditorState, Line, Text, TransactionSpec } from "@codemirror/state";

export interface MermaidBlock {
  /** Début de la ligne d'ouverture. */
  from: number;
  /** Fin de la ligne de clôture. */
  to: number;
  openLine: { from: number; to: number; text: string };
  closeLine: { from: number; to: number; text: string };
  /** Code du diagramme (lignes entre les clôtures, sans le dernier saut de ligne). */
  code: string;
}

const FENCE_RE = /^( {0,3})(`{3,}|~{3,})\s*(\S*)/;

/** Le premier mot de l'info d'une ligne d'ouverture est `mermaid`. */
export function isMermaidFenceLine(text: string): boolean {
  const m = FENCE_RE.exec(text);
  return !!m && m[3] === "mermaid";
}

const lineInfo = (l: Line) => ({ from: l.from, to: l.to, text: l.text });

/** Code entre les lignes d'ouverture et de clôture. */
function bodyOf(doc: Text, open: Line, close: Line): string {
  if (close.number <= open.number + 1) return "";
  return doc.sliceString(open.to + 1, close.from - 1);
}

/**
 * Blocs Mermaid fermés du document, dans l'ordre. Ne descend que dans le
 * document (rien sous les paragraphes, titres, listes…) : coût proportionnel
 * au nombre de blocs de premier niveau.
 */
export function findMermaidBlocks(state: EditorState): MermaidBlock[] {
  const out: MermaidBlock[] = [];
  const doc = state.doc;
  syntaxTree(state).iterate({
    enter: (node) => {
      if (node.name === "Document") return;
      if (node.name === "FencedCode") {
        const b = blockFromNode(doc, node.from, node.node.getChildren("CodeMark"));
        if (b) out.push(b);
      }
      return false;
    },
  });
  return out;
}

function blockFromNode(doc: Text, from: number, marks: { from: number; to: number }[]): MermaidBlock | null {
  const open = doc.lineAt(from);
  if (!isMermaidFenceLine(open.text)) return null;
  if (marks.length < 2) return null;
  const last = marks[marks.length - 1];
  const close = doc.lineAt(last.from);
  if (close.number === open.number) return null;
  return { from: open.from, to: close.to, openLine: lineInfo(open), closeLine: lineInfo(close), code: bodyOf(doc, open, close) };
}

/** Bloc Mermaid fermé qui contient `pos` (bornes comprises), ou `null`. */
export function mermaidBlockAt(state: EditorState, pos: number): MermaidBlock | null {
  return findMermaidBlocks(state).find((b) => pos >= b.from && pos <= b.to) ?? null;
}

/**
 * Le bloc est affiché comme diagramme (mode riche) : toujours, sauf quand le
 * curseur est À L'INTÉRIEUR (strictement) — ce qui n'arrive qu'à la saisie
 * (ex. on tape ```mermaid au-dessus d'une clôture existante) : le bloc rendu est
 * atomique, on ne peut pas y entrer autrement.
 */
export function isRendered(state: EditorState, b: MermaidBlock): boolean {
  const head = state.selection.main.head;
  return !(head > b.from && head < b.to);
}

/** Blocs affichés comme diagrammes (voir `isRendered`). */
export function renderedMermaidBlocks(state: EditorState): MermaidBlock[] {
  return findMermaidBlocks(state).filter((b) => isRendered(state, b));
}

/** Plus longue suite de `ch` en tête d'une ligne de `code` (après ≤ 3 espaces). */
function longestFenceRun(code: string, ch: string): number {
  let max = 0;
  const re = ch === "`" ? /^ {0,3}(`+)/ : /^ {0,3}(~+)/;
  for (const l of code.split("\n")) {
    const m = re.exec(l);
    if (m) max = Math.max(max, m[1].length);
  }
  return max;
}

/** Texte complet d'un bloc ```mermaid (sans saut de ligne final). */
export function mermaidBlockText(code: string): string {
  const body = code.replace(/\n+$/, "");
  const fence = "`".repeat(Math.max(3, longestFenceRun(body, "`") + 1));
  return body ? `${fence}mermaid\n${body}\n${fence}` : `${fence}mermaid\n${fence}`;
}

/**
 * Nouveau texte du bloc `b` avec le code `code` : lignes de clôture d'origine
 * gardées à l'octet, sauf si le code contient une ligne qui les fermerait
 * (```…) : clôtures allongées.
 */
export function rewriteBlockText(b: MermaidBlock, code: string): string {
  const body = code.replace(/\n+$/, "");
  const m = FENCE_RE.exec(b.openLine.text);
  const indent = m?.[1] ?? "";
  const ch = m?.[2][0] ?? "`";
  const len = m?.[2].length ?? 3;
  const need = longestFenceRun(body, ch) + 1;
  let open = b.openLine.text;
  let close = b.closeLine.text;
  if (need > len) {
    const fence = ch.repeat(need);
    open = indent + fence + b.openLine.text.slice(indent.length + len);
    close = fence;
  }
  return body ? `${open}\n${body}\n${close}` : `${open}\n${close}`;
}

/** Modification qui remplace le code du bloc `b` (`null` : rien ne change). */
export function replaceBlockCode(state: EditorState, b: MermaidBlock, code: string): TransactionSpec | null {
  const text = rewriteBlockText(b, code);
  if (state.doc.sliceString(b.from, b.to) === text) return null;
  return { changes: { from: b.from, to: b.to, insert: text } };
}

/**
 * Retrouve le bloc édité dans une fenêtre après des modifications du document :
 * celui dont le code est `code` (dernier code connu), le plus proche de `near`.
 */
export function locateBlock(blocks: readonly MermaidBlock[], near: number, code: string): MermaidBlock | null {
  let best: MermaidBlock | null = null;
  for (const b of blocks) {
    if (b.code.replace(/\n+$/, "") !== code.replace(/\n+$/, "")) continue;
    if (!best || Math.abs(b.from - near) < Math.abs(best.from - near)) best = b;
  }
  return best;
}

/**
 * Insertion d'un bloc Mermaid au curseur : sur la ligne courante si elle est
 * vide, sinon sous elle. Le bloc est toujours suivi d'une ligne (ajoutée en fin
 * de document) où le curseur est placé : on peut continuer à écrire sous le
 * diagramme. Renvoie aussi le début du bloc inséré.
 */
export function insertBlockSpec(state: EditorState, code: string): { spec: TransactionSpec; blockFrom: number } {
  const doc = state.doc;
  const line = doc.lineAt(state.selection.main.head);
  const block = mermaidBlockText(code);
  const empty = line.text.trim() === "";
  const at = empty ? line.from : line.to;
  const before = empty ? "" : "\n";
  const replaceTo = line.to;
  const atEnd = replaceTo === doc.length;
  const after = atEnd ? "\n" : "";
  const insert = before + block + after;
  const blockFrom = at + before.length;
  const blockTo = blockFrom + block.length;
  return {
    spec: {
      changes: { from: at, to: replaceTo, insert },
      selection: { anchor: blockTo + 1 },
      scrollIntoView: true,
      userEvent: "input.mermaid",
    },
    blockFrom,
  };
}

/**
 * Résultat de `guardEdit` : modification acceptée ; acceptée avec un saut de
 * ligne en plus (`newline` : avant ou après le texte inséré) ; refusée avec le
 * bloc sélectionné (`select`) ; refusée sans rien d'autre (`reject`).
 */
export type GuardResult =
  | { kind: "ok" }
  | { kind: "insert"; from: number; to: number; insert: string; cursor: number; newline: "before" | "after" }
  | { kind: "select"; block: MermaidBlock }
  | { kind: "reject"; block: MermaidBlock };

/**
 * Une modification de l'utilisateur ne doit pas casser un bloc affiché comme
 * diagramme (ses lignes de clôture sont invisibles) :
 * - texte tapé juste avant (`from`) ou juste après (`to`) le bloc : il irait
 *   sur la ligne d'ouverture ou de clôture ⇒ saut de ligne ajouté ;
 * - modification qui entame le bloc, ou qui colle du texte contre ses lignes
 *   de clôture (Retour arrière en tête de la ligne suivante, Suppr en fin de la
 *   ligne précédente) ⇒ le bloc entier est sélectionné (une seconde frappe le
 *   supprime, comme une image). Supprimer une ligne ENTIÈRE voisine (triple-clic
 *   puis Suppr, « supprimer la ligne ») ne colle rien : acceptée ;
 * - remplacement qui couvre tout le bloc : accepté, sauf une frappe (`typed`) :
 *   un caractère tapé sur le diagramme sélectionné ne le détruit pas (`reject`).
 */
export function guardEdit(blocks: readonly MermaidBlock[], fromA: number, toA: number, insert: string, doc: Text, typed = false): GuardResult {
  const len = doc.length;
  for (const b of blocks) {
    if (fromA <= b.from && toA >= b.to && toA > fromA) {
      if (typed && insert) return { kind: "reject", block: b };
      continue;
    }
    if (fromA === toA) {
      const pos = fromA;
      if (pos === b.from && insert && !insert.endsWith("\n")) {
        return { kind: "insert", from: pos, to: pos, insert: insert + "\n", cursor: pos + insert.length, newline: "after" };
      }
      if (pos === b.to && insert && !insert.startsWith("\n")) {
        return { kind: "insert", from: pos, to: pos, insert: "\n" + insert, cursor: pos + 1 + insert.length, newline: "before" };
      }
      if (pos > b.from && pos < b.to) return { kind: "select", block: b };
      continue;
    }
    // Plage non vide qui ne couvre pas tout le bloc.
    const overlaps = fromA < b.to && toA > b.from;
    // Caractère qui précédera / suivra le bloc après la modification.
    const before = toA === b.from && b.from > 0 && (insert ? insert.slice(-1) : fromA > 0 ? doc.sliceString(fromA - 1, fromA) : "\n");
    const after = fromA === b.to && b.to < len && (insert ? insert[0] : toA < len ? doc.sliceString(toA, toA + 1) : "\n");
    const gluesBefore = before !== false && before !== "\n";
    const gluesAfter = after !== false && after !== "\n";
    if (overlaps || gluesBefore || gluesAfter) return { kind: "select", block: b };
  }
  return { kind: "ok" };
}

/**
 * Entrée à la fin d'une ligne ```mermaid (ouverture) : `{ close }` s'il faut
 * ajouter la clôture (bloc non fermé), `{ existing }` si le bloc est déjà
 * fermé, `null` sinon (Entrée ordinaire).
 */
export function enterOnFence(state: EditorState): { insertAt: number; insert: string; blockFrom: number; cursor: number } | { existing: MermaidBlock } | null {
  const sel = state.selection.main;
  if (!sel.empty) return null;
  const line = state.doc.lineAt(sel.head);
  if (sel.head !== line.to || !isMermaidFenceLine(line.text)) return null;
  // Ligne d'ouverture d'un bloc de code (pas une clôture ni du texte dans un bloc).
  let opening = false;
  syntaxTree(state).iterate({
    from: line.from,
    to: line.from,
    enter: (n) => {
      if (n.name === "FencedCode" && n.from === line.from) opening = true;
    },
  });
  if (!opening) return null;
  const existing = findMermaidBlocks(state).find((b) => b.from === line.from);
  if (existing) return { existing };
  const m = FENCE_RE.exec(line.text)!;
  const fence = m[1] + m[2];
  const atEnd = line.to === state.doc.length;
  const insert = "\n\n" + fence + (atEnd ? "\n" : "");
  // Curseur sous le bloc : début de la ligne qui suit la clôture.
  const closeTo = line.to + 2 + fence.length;
  return { insertAt: line.to, insert, blockFrom: line.from, cursor: closeTo + 1 };
}
