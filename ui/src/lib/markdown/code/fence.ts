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
  /** Premier mot de l'info s'il a la forme d'un langage, sinon `null` (pas d'info, attributs seuls). */
  langWord: { from: number; to: number } | null;
  lang: CodeLang | null;
  /** Contenu (sans clôtures) : début de la 1re ligne, fin de la dernière ; vide : `bodyFrom === bodyTo`. */
  bodyFrom: number;
  bodyTo: number;
}

/** Mot pris pour un langage : lettres, chiffres, `+ # - _ .` (`c++`, `c#`, `objective-c`). */
const LANG_WORD = /^[\p{L}\p{N}+#._-]+$/u;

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
    // Attributs seuls (`title="x"`, `{.numberLines}`) : pas un langage.
    if (LANG_WORD.test(word)) langWord = { from: start, to: start + word.length };
  }
  let lastLine = closeL ? doc.line(closeL.number - 1) : doc.lineAt(node.to);
  // Bloc non fermé qui finit au début d'une ligne (fin d'élément de liste) : cette ligne n'en est pas.
  if (!closeL && node.to === lastLine.from && lastLine.number > openLine.number) lastLine = doc.line(lastLine.number - 1);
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
    lang: langWord ? resolveLanguage(info) : null,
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
  // Colonnes (tabulation : jusqu'au multiple de 4 suivant, règle CommonMark).
  let width = 0;
  for (const c of prefix) width = c === "\t" ? width + 4 - (width % 4) : width + 1;
  const out: string[] = [];
  for (let n = doc.lineAt(f.bodyFrom).number, end = doc.lineAt(f.bodyTo).number; n <= end; n++) {
    const text = doc.line(n).text;
    let col = 0;
    let i = 0;
    let pad = "";
    while (col < width && i < text.length) {
      const c = text[i];
      if (c === "\t") {
        const next = col + 4 - (col % 4);
        // Tabulation à cheval sur la limite : le reste en espaces.
        if (next > width) pad = " ".repeat(next - width);
        col = next;
      } else if (c === " " || (quoted && c === ">")) col++;
      else break;
      i++;
    }
    out.push(pad + text.slice(i));
  }
  return out.join("\n");
}

/**
 * Écrit `id` (forme longue d'un langage) comme premier mot de l'info, ou le
 * retire (`null` : le mot seul, voir plus bas). `null` si rien ne change
 * (même langage, alias compris ; déjà sans langage).
 */
export function setFenceLanguage(state: EditorState, f: CodeFence, id: string | null): TransactionSpec | null {
  const doc = state.doc;
  let change: { from: number; to: number; insert: string };
  if (f.langWord) {
    if (id !== null && f.lang?.id === id) return null; // alias gardé (D4)
    if (id === null) {
      // Le mot seul : ```python title="x" → ``` title="x" (l'attribut ne
      // devient pas le langage). Espaces qui suivent retirés seulement si le
      // mot était déjà précédé d'une espace, ou en fin de ligne.
      const rest = doc.sliceString(f.langWord.to, f.openLine.to);
      const spaces = rest.length - rest.trimStart().length;
      const spaced = f.langWord.from > f.markerTo || rest.trim() === "";
      change = { from: f.langWord.from, to: f.langWord.to + (spaced ? spaces : 0), insert: "" };
    } else {
      change = { from: f.langWord.from, to: f.langWord.to, insert: id };
    }
  } else {
    if (id === null) return null;
    // Info sans langage (`{.numberLines}`) : le langage est inséré devant.
    const glued = f.info !== "" && !/\s/.test(doc.sliceString(f.markerTo, f.markerTo + 1));
    change = { from: f.markerTo, to: f.markerTo, insert: glued ? `${id} ` : id };
  }
  return { changes: change, userEvent: "input.codelang", annotations: isolateHistory.of("full") };
}
