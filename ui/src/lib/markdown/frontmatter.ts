// Bloc d'entête `---` … `---` en tête d'un fichier ouvert hors espace (mode
// fichier simple, décisions du 16/12/2026 § 12) : montré tel quel, jamais
// interprété. Le parseur le reconnaît comme un seul bloc `FrontMatter` (style
// `meta`, aucune décoration du mode riche) au lieu d'une règle horizontale
// suivie d'un titre Setext.
//
// Le contexte de bloc de lezer ne permet pas de lire plus loin que la ligne
// suivante sans la consommer : le bloc s'arrête à la ligne `---` (ou `...`)
// qui le ferme, ou au plus tard après `MAX_LINES` lignes (entête non fermé :
// ces lignes restent du texte brut, sans mise en forme).
import type { BlockContext, Line, MarkdownConfig } from "@lezer/markdown";
import { tags } from "@lezer/highlight";

/** Lignes au plus dans un entête (ouverture et fermeture comprises). */
export const MAX_LINES = 200;

const OPEN = /^---[ \t]*$/;
const CLOSE = /^(?:---|\.\.\.)[ \t]*$/;

export const FrontMatter: MarkdownConfig = {
  defineNodes: [{ name: "FrontMatter", block: true, style: tags.meta }],
  parseBlock: [
    {
      name: "FrontMatter",
      before: "HorizontalRule",
      parse(cx: BlockContext, line: Line) {
        if (cx.lineStart !== 0 || !OPEN.test(line.text)) return false;
        let end = line.text.length;
        for (let n = 1; n < MAX_LINES; n++) {
          if (!cx.nextLine()) break;
          end = cx.lineStart + line.text.length;
          if (CLOSE.test(line.text)) {
            cx.nextLine();
            break;
          }
        }
        cx.addElement(cx.elt("FrontMatter", 0, end));
        return true;
      },
    },
  ],
};

