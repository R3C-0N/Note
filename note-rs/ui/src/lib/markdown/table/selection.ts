// Sélection et tableaux MODIFIABLES (lot 6) : pour les commandes de mise en
// forme (`format.ts`, `linkBubble.ts`) et les sélecteurs de type de bloc.
// - mise en forme en ligne : permise quand la sélection reste DANS une cellule
//   (sa zone, entre ses `|`) ; une sélection qui touche plusieurs cellules, ou
//   un tableau ET du texte sur la même ligne, n'est pas mise en forme côté
//   tableau ;
// - type de bloc (titre, citation, code, liste, séparateur, diagramme) : sans
//   effet dans un tableau ; lignes de tableau ignorées dans une sélection plus
//   large.
// Seulement en mode riche (`tableField` présent) : en mode Markdown, le tableau
// est du texte et rien ne change.
import { syntaxTreeAvailable } from "@codemirror/language";
import type { EditorState } from "@codemirror/state";
import type { Line, ParsedTable } from "./edit";
import { tableField } from "./extension";
import { nearLines, tablesNear, zoneAt } from "./guard";

/** Tableaux modifiables du mode riche (extension installée). */
const richTables = (state: EditorState) => state.field(tableField, false) !== undefined;

/** Tableaux modifiables (mode riche) qui touchent `[from, to]`. */
export function richTablesIn(state: EditorState, from: number, to: number): ParsedTable[] {
  if (!richTables(state)) return [];
  return tablesNear(state, from, to).filter((t) => t.from <= to && t.to >= from);
}

/** Position de la sélection par rapport aux tableaux modifiables. */
export type TableSelection =
  /** Aucun tableau touché. */
  | { kind: "none" }
  /** Dans la zone d'une seule cellule (`line`, cellule `k`). */
  | { kind: "cell"; table: ParsedTable; line: Line; k: number }
  /**
   * Tout dans un même tableau, mais pas dans une seule cellule (plusieurs
   * cellules, `|`, délimitation). `table` : `null` quand l'arbre n'est pas
   * encore analysé jusque-là et que la sélection, sur une ligne, contient un
   * `|` non échappé (prudence : elle pourrait toucher deux cellules).
   */
  | { kind: "table"; table: ParsedTable | null }
  /** Un ou plusieurs tableaux et du texte autour. */
  | { kind: "mixed" };

export function tableSelection(state: EditorState, from: number, to: number): TableSelection {
  const ts = richTablesIn(state, from, to);
  if (!ts.length) return unparsedPipe(state, from, to) ? { kind: "table", table: null } : { kind: "none" };
  const t = ts[0];
  if (ts.length > 1 || from < t.from || to > t.to) return { kind: "mixed" };
  const z = zoneAt(t, from, to);
  return z ? { kind: "cell", table: t, line: z.line, k: z.k } : { kind: "table", table: t };
}

/**
 * Repli quand aucun tableau n'est trouvé : arbre pas encore analysé jusqu'à la
 * sélection (mode riche), sélection sur une seule ligne qui contient un `|`
 * non échappé. Une marque posée autour pourrait chevaucher deux cellules.
 */
function unparsedPipe(state: EditorState, from: number, to: number): boolean {
  if (from === to || !richTables(state)) return false;
  const line = state.doc.lineAt(from);
  // Arbre complet jusqu'à `hi` (marge comprise, comme `tablesNearOrBusy`) :
  // aucun tableau trouvé veut vraiment dire aucun tableau.
  if (to > line.to || syntaxTreeAvailable(state, nearLines(state, from, to).hi)) return false;
  const text = state.doc.sliceString(from, to);
  for (let i = 0, esc = false; i < text.length; i++) {
    if (text[i] === "|" && !esc) return true;
    esc = !esc && text[i] === "\\";
  }
  return false;
}

/** La sélection (ou `[from, to]`) est entièrement dans un tableau modifiable. */
export function inTable(state: EditorState, from = state.selection.main.from, to = state.selection.main.to): boolean {
  const k = tableSelection(state, from, to).kind;
  return k === "cell" || k === "table";
}

/**
 * Numéros des lignes (1…) des tableaux modifiables qui touchent `[from, to]`,
 * avec la ligne vide qui suit chacun (elle le sépare de la suite : un préfixe
 * de bloc posé dessus le collerait au tableau).
 */
export function tableLines(state: EditorState, from: number, to: number): Set<number> {
  const doc = state.doc;
  const out = new Set<number>();
  for (const t of richTablesIn(state, from, to)) {
    const last = doc.lineAt(t.to).number;
    for (let n = doc.lineAt(t.from).number; n <= last; n++) out.add(n);
    if (last < doc.lines && doc.line(last + 1).text.trim() === "") out.add(last + 1);
  }
  return out;
}

/** Nombre de `\` consécutifs juste avant `pos`. */
function backslashesBefore(state: EditorState, pos: number): number {
  const line = state.doc.lineAt(pos);
  const text = state.doc.sliceString(line.from, pos);
  let n = 0;
  for (let i = text.length - 1; i >= 0 && text[i] === "\\"; i--) n++;
  return n;
}

/**
 * Plage de mise en forme dans une cellule : `[from, to]` sans les espaces de
 * bord (`** a **` ne serait pas du gras), bords jamais au milieu d'un
 * échappement (`\|`, `\*`…) : un bord juste après une barre oblique qui
 * échappe le caractère suivant est élargi d'un caractère (au début : la barre
 * oblique comprise ; à la fin : le caractère échappé compris). Sinon une
 * marque s'intercalerait (`\**|`) et le `|` couperait la cellule. `null` si
 * elle ne contient rien.
 */
export function trimInCell(state: EditorState, from: number, to: number): [number, number] | null {
  const s = state.doc.sliceString(from, to);
  let a = from + (s.length - s.trimStart().length);
  let b = to - (s.length - s.trimEnd().length);
  if (b <= a) return null;
  if (backslashesBefore(state, a) % 2 === 1) a--;
  if (backslashesBefore(state, b) % 2 === 1 && b < state.doc.lineAt(b).to) b++;
  return [a, b];
}
