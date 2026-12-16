// Bloc d'entête `---` … `---` en tête d'un fichier ouvert hors espace (mode
// fichier simple, décisions du 16/12/2026 § 12) : montré tel quel, jamais
// interprété. Le parseur le reconnaît comme un seul bloc `FrontMatter` (style
// `meta`, aucune décoration du mode riche) au lieu d'une règle horizontale
// suivie d'un titre Setext.
//
// Le bloc n'existe que si une ligne `---` (ou `...`) le ferme dans les
// `MAX_LINES` premières lignes : un `---` d'ouverture seul reste une règle
// horizontale et le texte qui suit garde sa mise en forme. La fermeture est
// cherchée dans le texte du document (`input` du contexte, interne à lezer
// mais présent) ; s'il manque, le bloc n'est jamais activé.
import type { BlockContext, Line, MarkdownConfig } from "@lezer/markdown";
import { tags } from "@lezer/highlight";

/** Lignes au plus dans un entête (ouverture et fermeture comprises). */
export const MAX_LINES = 200;
/** Caractères lus au plus pour chercher la fermeture. */
const MAX_CHARS = 64 * 1024;

const OPEN = /^---[ \t]*$/;
const CLOSE = /^(?:---|\.\.\.)[ \t]*$/;

type RawInput = { length: number; read(from: number, to: number): string };

/** Numéro (à partir de 1) de la ligne qui ferme l'entête, ou `null`. */
export function closingLine(head: string): number | null {
  const lines = head.split("\n", MAX_LINES);
  for (let i = 1; i < lines.length; i++) if (CLOSE.test(lines[i].replace(/\r$/, ""))) return i;
  return null;
}

export const FrontMatter: MarkdownConfig = {
  defineNodes: [{ name: "FrontMatter", block: true, style: tags.meta }],
  parseBlock: [
    {
      name: "FrontMatter",
      before: "HorizontalRule",
      parse(cx: BlockContext, line: Line) {
        if (cx.lineStart !== 0 || !OPEN.test(line.text)) return false;
        const input = (cx as unknown as { input?: RawInput }).input;
        if (!input || typeof input.read !== "function") return false;
        const close = closingLine(input.read(0, Math.min(input.length, MAX_CHARS)));
        if (close === null) return false;
        let end = line.text.length;
        for (let n = 0; n < close; n++) {
          if (!cx.nextLine()) break;
          end = cx.lineStart + line.text.length;
        }
        cx.nextLine();
        cx.addElement(cx.elt("FrontMatter", 0, end));
        return true;
      },
    },
  ],
};
