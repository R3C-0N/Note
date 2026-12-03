// Opérations pures sur les blocs de code clôturés (1.3.0, lot 4, plan §3.6) :
// lire le bloc ``` (ou ~~~) sous une position, son contenu et son langage, et
// préparer la transaction qui change le langage écrit dans la clôture.
// - `fenceAt` ne rend que les `FencedCode` : jamais un bloc indenté, jamais
//   un bloc Mermaid (premier mot de l'info `mermaid`, rendu ou en édition).
// - `fenceCode` rend le contenu tel qu'il s'exécute ou se copie : sans les
//   clôtures, l'indentation de la clôture d'ouverture retirée de chaque ligne
//   (règle CommonMark : au plus autant d'espaces que la clôture), le préfixe
//   `>` retiré dans une citation, fins de ligne LF.
// - `setFenceLanguage` ne remplace QUE le premier mot de l'info (D4 : forme
//   longue `python`, `powershell`…) ; le marqueur, sa longueur et le reste de
//   l'info (`title="x"`) sont gardés. Une transaction `input.codelang`,
//   isolée dans l'historique : un Ctrl+Z l'annule, et rien qu'elle. Choisir
//   le langage déjà en place ne réécrit rien : un alias tapé à la main
//   (`py`) est conservé.
import { isolateHistory } from "@codemirror/commands";
import { syntaxTree } from "@codemirror/language";
import type { EditorState, TransactionSpec } from "@codemirror/state";
import type { SyntaxNode } from "@lezer/common";
import { isMermaidInfo } from "../mermaid/blocks";
import { type CodeLang, resolveLanguage } from "./languages";

export interface CodeFence {
  /** Bloc entier, clôtures comprises. */
  from: number;
  to: number;
  openLine: { from: number; to: number };
  /** `null` : bloc non fermé (court jusqu'à la fin du document). */
  closeLine: { from: number; to: number } | null;
  /** Colonne (caractères) du marqueur d'ouverture dans sa ligne. */
  indent: number;
  /** "```", "~~~~"… */
  marker: string;
  /** Fin du marqueur d'ouverture (insertion d'un langage absent). */
  markerTo: number;
  /** Texte après le marqueur, sans espaces autour. */
  info: string;
  /** Premier mot de l'info, ou `null` (pas d'info). */
  langWord: { from: number; to: number } | null;
  lang: CodeLang | null;
  /** Contenu (sans clôtures) : début de la 1re ligne, fin de la dernière ; vide : `bodyFrom === bodyTo`. */
  bodyFrom: number;
  bodyTo: number;
}

function fencedNode(state: EditorState, pos: number): SyntaxNode | null {
  const tree = syntaxTree(state);
  for (const side of [1, -1] as const) {
    for (let n: SyntaxNode | null = tree.resolve(pos, side); n; n = n.parent) {
      if (n.name === "FencedCode") return n;
    }
  }
  return null;
}

/** Bloc ``` qui contient `pos`, ou `null` (hors bloc, bloc indenté, bloc Mermaid). */
export function fenceAt(state: EditorState, pos: number): CodeFence | null {
  const node = fencedNode(state, pos);
  if (!node) return null;
  const doc = state.doc;
  const marks = node.getChildren("CodeMark");
  if (!marks.length) return null;
  const open = marks[0];
  const openLine = doc.lineAt(node.from);
  const last = marks.length >= 2 ? marks[marks.length - 1] : null;
  const closeL = last && doc.lineAt(last.from).number !== openLine.number ? doc.lineAt(last.from) : null;
  const infoNode = node.getChild("CodeInfo");
  const info = infoNode ? doc.sliceString(infoNode.from, infoNode.to).trim() : "";
  if (isMermaidInfo(info)) return null;
  let langWord: CodeFence["langWord"] = null;
  if (infoNode && info) {
    const raw = doc.sliceString(infoNode.from, infoNode.to);
    const start = infoNode.from + (raw.length - raw.trimStart().length);
    const word = info.split(/\s/, 1)[0];
    langWord = { from: start, to: start + word.length };
  }
  const lastLine = closeL ? doc.line(closeL.number - 1) : doc.lineAt(node.to);
  const hasBody = lastLine.number > openLine.number;
  return {
    from: node.from,
    to: node.to,
    openLine: { from: openLine.from, to: openLine.to },
    closeLine: closeL ? { from: closeL.from, to: closeL.to } : null,
    indent: open.from - openLine.from,
    marker: doc.sliceString(open.from, open.to),
    markerTo: open.to,
    info,
    langWord,
    lang: resolveLanguage(info),
    bodyFrom: hasBody ? openLine.to + 1 : openLine.to,
    bodyTo: hasBody ? lastLine.to : openLine.to,
  };
}

/**
 * Contenu du bloc : lignes entre les clôtures, chacune débarrassée d'au plus
 * `indent` caractères de préfixe (espaces ; `>` aussi si la clôture est dans
 * une citation). Joint par LF.
 */
export function fenceCode(state: EditorState, f: CodeFence): string {
  if (f.bodyFrom === f.openLine.to) return ""; // aucune ligne de contenu
  const doc = state.doc;
  const prefix = doc.sliceString(f.openLine.from, f.openLine.from + f.indent);
  const quoted = prefix.includes(">");
  const out: string[] = [];
  for (let n = doc.lineAt(f.bodyFrom).number, end = doc.lineAt(f.bodyTo).number; n <= end; n++) {
    const text = doc.line(n).text;
    let i = 0;
    while (i < f.indent && i < text.length && (text[i] === " " || text[i] === "\t" || (quoted && text[i] === ">"))) i++;
    out.push(text.slice(i));
  }
  return out.join("\n");
}

/**
 * Écrit `id` (forme longue d'un langage) comme premier mot de l'info, ou le
 * retire (`null`, avec les espaces qui le suivent). `null` si rien ne change
 * (même langage, alias compris ; déjà sans langage).
 */
export function setFenceLanguage(state: EditorState, f: CodeFence, id: string | null): TransactionSpec | null {
  const doc = state.doc;
  let change: { from: number; to: number; insert: string };
  if (f.langWord) {
    if (id !== null && f.lang?.id === id) return null; // alias gardé (D4)
    if (id === null) {
      const rest = doc.sliceString(f.langWord.to, f.openLine.to);
      const spaces = rest.length - rest.trimStart().length;
      change = { from: f.langWord.from, to: f.langWord.to + spaces, insert: "" };
    } else {
      change = { from: f.langWord.from, to: f.langWord.to, insert: id };
    }
  } else {
    if (id === null) return null;
    change = { from: f.markerTo, to: f.markerTo, insert: id };
  }
  return { changes: change, userEvent: "input.codelang", annotations: isolateHistory.of("full") };
}
