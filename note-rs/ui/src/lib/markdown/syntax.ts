// Extensions du parseur Markdown (lezer) : liens wiki `[[Titre]]`, `[[Titre|alias]]`
// et surlignage `==texte==` (syntaxe utilisée par les notes existantes).
import type { MarkdownConfig, InlineContext } from "@lezer/markdown";
import { tags } from "@lezer/highlight";

const WIKI_RE = /^\[\[([^[\]\n]+?)\]\]/;

export const WikiLink: MarkdownConfig = {
  defineNodes: [
    { name: "WikiLink", style: tags.link },
    { name: "WikiLinkMark", style: tags.processingInstruction },
  ],
  parseInline: [
    {
      name: "WikiLink",
      before: "Link",
      parse(cx: InlineContext, next: number, pos: number) {
        if (next !== 91 /* [ */ || cx.char(pos + 1) !== 91) return -1;
        const m = WIKI_RE.exec(cx.slice(pos, cx.end));
        if (!m) return -1;
        const end = pos + m[0].length;
        return cx.addElement(
          cx.elt("WikiLink", pos, end, [cx.elt("WikiLinkMark", pos, pos + 2), cx.elt("WikiLinkMark", end - 2, end)]),
        );
      },
    },
  ],
};

const HighlightDelim = { resolve: "Highlight", mark: "HighlightMark" };
const punct = /[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~\s]/;

export const Highlight: MarkdownConfig = {
  defineNodes: [
    { name: "Highlight", style: tags.special(tags.content) },
    { name: "HighlightMark", style: tags.processingInstruction },
  ],
  parseInline: [
    {
      name: "Highlight",
      after: "Emphasis",
      parse(cx: InlineContext, next: number, pos: number) {
        if (next !== 61 /* = */ || cx.char(pos + 1) !== 61 || cx.char(pos + 2) === 61) return -1;
        const before = cx.slice(pos - 1, pos);
        const after = cx.slice(pos + 2, pos + 3);
        const sBefore = /\s|^$/.test(before);
        const sAfter = /\s|^$/.test(after);
        const pBefore = punct.test(before);
        const pAfter = punct.test(after);
        return cx.addDelimiter(
          HighlightDelim,
          pos,
          pos + 2,
          !sAfter && (!pAfter || sBefore || pBefore),
          !sBefore && (!pBefore || sAfter || pAfter),
        );
      },
    },
  ],
};

/**
 * Séparateur d'alias d'un lien wiki brut (`[[Cible|alias]]`) : position du
 * premier `|` (-1 : aucun) et fin de la cible. Dans une cellule de tableau, le
 * `|` est échappé (`[[Cible\|alias]]`, sinon il couperait la cellule) : la
 * barre oblique qui l'échappe ne fait pas partie de la cible.
 */
export function wikiBar(raw: string): { bar: number; targetEnd: number } {
  const bar = raw.indexOf("|");
  let n = 0;
  for (let i = bar - 1; i >= 0 && raw[i] === "\\"; i--) n++;
  return { bar, targetEnd: bar >= 0 && n % 2 === 1 ? bar - 1 : bar };
}

/** Lien wiki brut sans l'échappement de son `|` (forme écrite dans une cellule) : `[[Cible\|alias]]` → `[[Cible|alias]]`. */
export const unescapeWiki = (raw: string) => raw.replace(/\\\|/g, "|");

/** Cible d'un lien wiki brut : `[[Titre#ancre|alias]]` → { target: "Titre", label: "alias" } (`\|` de cellule compris). */
export function parseWiki(raw: string): { target: string; label: string } {
  const inner = unescapeWiki(raw).replace(/^\[\[/, "").replace(/\]\]$/, "");
  const bar = inner.indexOf("|");
  const target = (bar >= 0 ? inner.slice(0, bar) : inner).trim();
  const label = bar >= 0 ? inner.slice(bar + 1).trim() : target.replace(/#.*$/, "");
  return { target, label: label || target };
}
