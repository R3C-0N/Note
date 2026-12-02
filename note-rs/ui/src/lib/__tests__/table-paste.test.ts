// @vitest-environment jsdom
// Collage d'un tableau dans une cellule (lot 10) : analyse du presse-papiers
// en grille (`table/pasteGrid.ts`) et remplissage dans un vrai EditorView
// (événement `paste` simulé).
import { redo, undo } from "@codemirror/commands";
import { ensureSyntaxTree } from "@codemirror/language";
import { afterEach, describe, expect, it, vi } from "vitest";
vi.mock("../markdown/mermaid/render", async (orig) => {
  const real = await orig<typeof import("../markdown/mermaid/render")>();
  return { ...real, renderMermaid: vi.fn(async () => ({ ok: true, svg: "<svg></svg>" }) as const) };
});

import type { PastePlan } from "../editorPaste";
import { type EditorMode, type EditorOptions, MarkdownEditor, type TrackedPos } from "../markdown/editor";
import { OVER_CAPS_NOTICE, clipboardGrid, gridFromHtml, gridFromMarkdown, gridFromText, parseTsv } from "../markdown/table/pasteGrid";

const RangeProto = Range.prototype as Partial<Range>;
RangeProto.getClientRects ??= () => Object.assign([], { item: () => null }) as unknown as DOMRectList;
RangeProto.getBoundingClientRect ??= () => ({ x: 0, y: 0, width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0, toJSON: () => ({}) }) as DOMRect;

/** Presse-papiers d'Excel : HTML Office (styles en classes), TSV terminé par CRLF. */
const EXCEL_HTML = `<html xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:x="urn:schemas-microsoft-com:office:excel">
<head><meta name=ProgId content=Excel.Sheet><meta name=Generator content="Microsoft Excel 15">
<style>td {mso-number-format:General;} .xl65 {font-weight:700;}</style></head>
<body link="#0563C1" vlink="#954F72">
<table border=0 cellpadding=0 cellspacing=0 width=128>
<!--StartFragment-->
 <tr height=20><td height=20 class=xl65 width=64>Nom</td><td class=xl65 width=64>Prix</td></tr>
 <tr height=20><td height=20>Pomme</td><td align=right>1,5</td></tr>
<!--EndFragment-->
 <![if !supportMisalignedColumns]>
 <tr height=0 style='display:none'><td width=64 style='width:48pt'></td><td width=64 style='width:48pt'></td></tr>
 <![endif]>
</table>
</body></html>`;
const EXCEL_TEXT = "Nom\tPrix\r\nPomme\t1,5\r\n";

describe("pasteGrid : analyse", () => {
  it("TSV : tabulations et sauts de ligne, saut de ligne final ignoré, CRLF", () => {
    expect(parseTsv("a\tb\r\nc\td\r\n")).toEqual([
      ["a", "b"],
      ["c", "d"],
    ]);
    expect(gridFromText("a\tb")).toEqual([["a", "b"]]);
  });

  it("TSV : champs cités sur plusieurs lignes, guillemets doublés ; guillemet isolé lu tel quel", () => {
    expect(parseTsv('"x\ny"\t"dit ""oui"""\nz\ta"b')).toEqual([
      ["x\ny", 'dit "oui"'],
      ["z", 'a"b'],
    ]);
    expect(parseTsv('"ouvert\tb')).toEqual([['"ouvert', "b"]]);
  });

  it("TSV : rangées de longueurs différentes NON complétées (cases absentes) ; vides présents gardés ; rangées vides finales retirées", () => {
    expect(parseTsv("a\tb\tc\nd")).toEqual([["a", "b", "c"], ["d"]]);
    expect(parseTsv("a\t\tc\n\t\n\n")).toEqual([["a", "", "c"]]);
  });

  it("plusieurs lignes sans tabulation : pas une grille (décision : <br> dans la cellule) ; code indenté par tabulations : pas une grille", () => {
    expect(gridFromText("un\ndeux\n")).toBeNull();
    expect(gridFromText("un\ndeux", true)).toBeNull();
    expect(gridFromText("seul")).toBeNull();
    expect(gridFromText("\tif (x) {\n\t\ty();\n\t}")).toBeNull();
    // Avec un tableau HTML (non retenu), les mêmes lignes restent du TSV.
    expect(gridFromText("\ta\n\tb", true)).toEqual([
      ["", "a"],
      ["", "b"],
    ]);
  });

  it("tableau Markdown GFM : délimitation retirée, texte gardé (déjà échappé)", () => {
    const md = "| a | b \\| c |\n|:--|--:|\n| **1** | 2 |\n";
    expect(gridFromMarkdown(md)).toEqual([
      ["a", "b \\| c"],
      ["**1**", "2"],
    ]);
    // Rangées copiées d'un tableau de la note (sans en-tête).
    expect(gridFromText("| 1 | 2 |\n| 3 | 4 |", true)).toEqual([
      ["1", "2"],
      ["3", "4"],
    ]);
    // Titre Setext : pas un tableau (colonne de lignes).
    expect(gridFromMarkdown("Titre\n---")).toBeNull();
  });

  it("HTML Excel : une valeur par cellule, texte brut (mise en forme en classes) ; rangée masquée ignorée", () => {
    expect(gridFromHtml(EXCEL_HTML)).toEqual([
      ["Nom", "Prix"],
      ["Pomme", "1,5"],
    ]);
  });

  it("HTML : rangées et cellules masquées (display:none, hidden, height=0) ignorées ; rangées vides finales retirées", () => {
    const html = `<table><tr><td>a</td><td style="display: none">x</td><td>b</td></tr><tr hidden><td>h</td></tr>
      <tr height="0"><td>z</td></tr><tr><td>c</td><td>d</td></tr><tr><td></td><td></td></tr></table>`;
    expect(gridFromHtml(html)).toEqual([
      ["a", "b"],
      ["c", "d"],
    ]);
  });

  it("HTML : tableau de mise en page traversé ; tableau dans une cellule de données : cellules séparées", () => {
    const layout = `<table><tr><td><table><tr><td>a</td><td>b</td></tr></table></td></tr></table>`;
    expect(gridFromHtml(layout)).toEqual([["a", "b"]]);
    const nested = `<table><tr><td>x</td><td><table><tr><td>p</td><td>q</td></tr></table></td></tr></table>`;
    expect(gridFromHtml(nested)).toEqual([["x", "p\nq"]]);
  });

  it("plafonds : lecture arrêtée tôt (colspan / rowspan en masse, 150 000 lignes) : hors plafond, sans RangeError, en temps borné", () => {
    const spans = `<table><tr>${'<td colspan="100">x</td>'.repeat(10000)}</tr></table>`;
    let t0 = performance.now();
    const a = gridFromHtml(spans);
    expect(a && "over" in a && a.over).toBe(true);
    expect(performance.now() - t0).toBeLessThan(5000);
    const tall = `<table>${'<tr><td rowspan="1000000" colspan="50">x</td></tr>'.repeat(50)}</table>`;
    t0 = performance.now();
    const b = gridFromHtml(tall);
    expect(b && "over" in b && b.over).toBe(true);
    expect(performance.now() - t0).toBeLessThan(5000);
    const lines = Array.from({ length: 150000 }, (_, i) => `r${i}\tx`).join("\n");
    t0 = performance.now();
    const c = clipboardGrid({ html: "", text: lines });
    expect(c && "over" in c && c.text).toBe(lines);
    const d = clipboardGrid({ html: "", text: Array.from({ length: 150000 }, (_, i) => `| ${i} |`).join("\n") });
    expect(d && "over" in d && d.over).toBe(true);
    expect(performance.now() - t0).toBeLessThan(5000);
    // HTML seul hors plafond : texte propre, une ligne par rangée, sans saut de ligne dans les cellules.
    const wide = `<table><tr>${Array.from({ length: 101 }, (_, i) => `<td>c${i}<br>bis</td>`).join("")}</tr></table>`;
    const e = clipboardGrid({ html: wide, text: "" });
    expect(e && "over" in e && e.text).toBe(Array.from({ length: 101 }, (_, i) => `c${i} bis`).join("\t"));
    // Délai du test élargi : chaque lecture est bornée ci-dessus (5 s), la suite complète charge la machine.
  }, 30000);

  it("HTML : gras, italique, liens, code, <br> ; le <b> « normal » de Google Docs n'est pas du gras", () => {
    const html = `<meta charset="utf-8"><b style="font-weight:normal;" id="docs-internal-guid-1"><table><tbody>
      <tr><th>Titre</th><td><strong>fort</strong> et <em>penché</em></td></tr>
      <tr><td><a href="https://ex.com/a">lien</a></td><td>ligne 1<br>ligne 2</td></tr>
      <tr><td><span style="font-weight:700">gras</span></td><td><code>x|y</code> <a href="javascript:alert(1)">pas un lien</a></td></tr>
      <tr><td style="font-style:italic">cellule</td><td><img src="https://ex.com/i.png">texte</td></tr>
    </tbody></table></b>`;
    expect(gridFromHtml(html)).toEqual([
      ["Titre", "**fort** et *penché*"],
      ["[lien](https://ex.com/a)", "ligne 1\nligne 2"],
      ["**gras**", "`x|y` pas un lien"],
      ["*cellule*", "texte"],
    ]);
  });

  it("HTML : colspan et rowspan donnent des cellules vides", () => {
    const html = `<table><tr><td colspan="2">A</td><td rowspan="2">B</td></tr><tr><td>C</td><td>D</td></tr></table>`;
    expect(gridFromHtml(html)).toEqual([
      ["A", "", "B"],
      ["C", "D", ""],
    ]);
  });

  it("HTML avec du texte autour du tableau, ou deux tableaux : text/plain décide", () => {
    expect(gridFromHtml("<p>Intro</p><table><tr><td>a</td><td>b</td></tr></table>")).toBeNull();
    expect(gridFromHtml("<table><tr><td>a</td></tr></table><table><tr><td>b</td></tr></table>")).toBeNull();
    // Texte de la sélection (Chrome) : TSV, l'introduction en est une rangée.
    expect(clipboardGrid({ html: "<p>Intro</p><table><tr><td>a</td><td>b</td></tr></table>", text: "Intro\na\tb" })).toEqual([["Intro"], ["a", "b"]]);
  });

  it("une seule valeur : pas une grille", () => {
    expect(clipboardGrid({ html: "", text: "abc" })).toBeNull();
    expect(clipboardGrid({ html: "<table><tr><td>A1</td></tr></table>", text: "A1\r\n" })).toBeNull();
    expect(clipboardGrid({ html: "", text: "" })).toBeNull();
  });
});

// ------------------------------------------------------------------ éditeur

const TABLE = "| a | b |\n|---|---|\n| 1 | 2 |";
const DOC = `Avant\n\n${TABLE}\n\nAprès\n`;
/** Position juste après « 1 » (cellule rangée 1, colonne 0). */
const IN_1 = DOC.indexOf("| 1 |") + 3;
/** Position juste après « 2 » (rangée 1, colonne 1). */
const IN_2 = DOC.indexOf(" 2 |") + 2;

function clipboard(p: { text?: string; html?: string; files?: File[] }): DataTransfer {
  const data = new Map<string, string>();
  if (p.text !== undefined) data.set("text/plain", p.text);
  if (p.html !== undefined) data.set("text/html", p.html);
  const files = p.files ?? [];
  const types = [...data.keys(), ...(files.length ? ["Files"] : [])];
  return {
    types,
    files: Object.assign([...files], { item: (i: number) => files[i] ?? null }),
    items: [],
    getData: (t: string) => data.get(t) ?? "",
  } as unknown as DataTransfer;
}

/** Événement `paste` (jsdom n'a pas `ClipboardEvent`) envoyé au contenu de l'éditeur. */
function paste(ed: MarkdownEditor, dt: DataTransfer): Event {
  const ev = new Event("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(ev, "clipboardData", { value: dt });
  ed.view.contentDOM.dispatchEvent(ev);
  return ev;
}

const editors: MarkdownEditor[] = [];
afterEach(() => {
  editors.splice(0).forEach((e) => e.destroy());
  document.body.innerHTML = "";
});

type Call = { plan: PastePlan; at: TrackedPos };

function make(doc: string, mode: EditorMode = "rich", extra: Partial<EditorOptions> = {}) {
  const parent = document.body.appendChild(document.createElement("div"));
  const calls: Call[] = [];
  const ed = new MarkdownEditor(parent, {
    doc,
    mode,
    spellcheck: true,
    lang: "fr-FR",
    defaultEol: "\n",
    onChange: () => {},
    onOpenLink: () => {},
    onSelection: () => {},
    onCommentClick: () => {},
    onPasteFiles: (plan, at) => void calls.push({ plan, at }),
    ...extra,
  });
  ensureSyntaxTree(ed.view.state, ed.view.state.doc.length, 5000);
  ed.view.dispatch({});
  editors.push(ed);
  return { ed, calls };
}

const at = (ed: MarkdownEditor, anchor: number, head = anchor) => ed.view.dispatch({ selection: { anchor, head } });
const head = (ed: MarkdownEditor) => ed.view.state.selection.main.head;
const tableText = (ed: MarkdownEditor) => {
  const text = ed.lfText;
  return text.slice(text.indexOf("| a"), text.indexOf("\n\nAprès"));
};

describe("MarkdownEditor : tableau collé dans une cellule", () => {
  it("TSV : cellules remplies à partir de la cellule courante, rangée ajoutée ; un Ctrl+Z ; curseur dans la dernière cellule", () => {
    const { ed, calls } = make(DOC);
    at(ed, IN_1);
    const ev = paste(ed, clipboard({ text: "x\ty\nz\tw" }));
    expect(ev.defaultPrevented).toBe(true);
    expect(tableText(ed)).toBe("| a | b |\n|---|---|\n| x | y |\n| z | w |");
    expect(calls).toHaveLength(0);
    const end = ed.lfText.indexOf(" w |") + 2;
    expect(head(ed)).toBe(end);
    expect(undo(ed.view)).toBe(true);
    expect(ed.lfText).toBe(DOC);
    expect(redo(ed.view)).toBe(true);
    expect(tableText(ed)).toBe("| a | b |\n|---|---|\n| x | y |\n| z | w |");
  });

  it("grille qui déborde à droite et en bas : en-tête et délimitation élargis, rangée ajoutée", () => {
    const { ed } = make(DOC);
    at(ed, IN_2);
    paste(ed, clipboard({ text: "p\tq\nr\ts" }));
    expect(tableText(ed)).toBe("| a | b |  |\n|---|---| --- |\n| 1 | p | q |\n|  | r | s |");
  });

  it("HTML Excel avec son image de rendu : la grille l'emporte, l'image reste écartée", () => {
    const { ed, calls } = make(DOC);
    at(ed, IN_1);
    const render = new File([new Uint8Array(4)], "image.png", { type: "image/png" });
    paste(ed, clipboard({ text: EXCEL_TEXT, html: EXCEL_HTML, files: [render] }));
    expect(tableText(ed)).toBe("| a | b |\n|---|---|\n| Nom | Prix |\n| Pomme | 1,5 |");
    // `officeRender` n'est pas signalé : rien pour l'app.
    expect(calls).toHaveLength(0);
  });

  it("HTML Excel (rangée masquée avant </table>) : la rangée sous la zone collée reste intacte", () => {
    const doc = "| a | b |\n|---|---|\n| 1 | 2 |\n| 3 | 4 |\n| 5 | 6 |\n";
    const { ed } = make(doc);
    at(ed, doc.indexOf("1 |") + 1);
    const render = new File([new Uint8Array(4)], "image.png", { type: "image/png" });
    paste(ed, clipboard({ text: EXCEL_TEXT, html: EXCEL_HTML, files: [render] }));
    expect(ed.lfText).toBe("| a | b |\n|---|---|\n| Nom | Prix |\n| Pomme | 1,5 |\n| 5 | 6 |\n");
    expect(head(ed)).toBe(ed.lfText.indexOf("1,5") + 3);
  });

  it("TSV irrégulier : les cases absentes ne touchent pas les cellules existantes ; un vide présent vide la cellule", () => {
    const doc = "| a | b | c |\n|---|---|---|\n| 1 | 2 | 3 |\n| 4 | 5 | 6 |\n";
    const { ed } = make(doc);
    at(ed, doc.indexOf("1 |") + 1);
    paste(ed, clipboard({ text: "x\ty\tz\nw" }));
    expect(ed.lfText).toBe("| a | b | c |\n|---|---|---|\n| x | y | z |\n| w | 5 | 6 |\n");
    // Markdown irrégulier : idem ; vide présent (`\t\t`) : vidé.
    at(ed, ed.lfText.indexOf("x |") + 1);
    paste(ed, clipboard({ text: "p\t\tq\nr" }));
    expect(ed.lfText).toBe("| a | b | c |\n|---|---|---|\n| p |  | q |\n| r | 5 | 6 |\n");
  });

  it("tableau Markdown collé : valeurs reprises telles quelles", () => {
    const { ed } = make(DOC);
    at(ed, IN_1);
    paste(ed, clipboard({ text: "| h1 | h2 |\n|---|---|\n| `x` | y \\| z |" }));
    expect(tableText(ed)).toBe("| a | b |\n|---|---|\n| h1 | h2 |\n| `x` | y \\| z |");
  });

  it("| et sauts de ligne dans les valeurs : \\| et <br> ; barre oblique finale protégée", () => {
    const { ed } = make("| a | b |\n|---|---|\n|1|2|\n");
    at(ed, ed.lfText.indexOf("|1|") + 1);
    paste(ed, clipboard({ text: '"l1\nl2"\ta|b\nfin\\\tz' }));
    expect(ed.lfText).toBe("| a | b |\n|---|---|\n|l1<br>l2|a\\|b|\n| fin\\ | z |\n");
    // Tableau compact : la barre oblique finale est séparée du `|` qui suit.
    at(ed, ed.lfText.indexOf("|l1") + 1);
    paste(ed, clipboard({ text: "x\\\ty" }));
    expect(ed.lfText).toBe("| a | b |\n|---|---|\n|x\\ |y|\n| fin\\ | z |\n");
  });

  it("sélection sur plusieurs cellules : remplissage à partir de la première", () => {
    const { ed } = make(DOC);
    at(ed, DOC.indexOf("| a |") + 2, IN_2);
    paste(ed, clipboard({ text: "x\ty" }));
    expect(ed.lfText).toBe("Avant\n\n| x | y |\n|---|---|\n| 1 | 2 |\n\nAprès\n");
    expect(head(ed)).toBe("Avant\n\n| x | y".length);
  });

  it("au-delà des plafonds : tableau intact, texte collé sous le tableau, un Ctrl+Z", () => {
    const { ed } = make(DOC);
    at(ed, IN_1);
    const wide = Array.from({ length: 101 }, (_, i) => `c${i}`).join("\t");
    paste(ed, clipboard({ text: wide }));
    expect(ed.lfText).toBe(`Avant\n\n${TABLE}\n\n${wide}\n\nAprès\n`);
    expect(head(ed)).toBe(`Avant\n\n${TABLE}\n\n${wide}`.length);
    undo(ed.view);
    expect(ed.lfText).toBe(DOC);
  });

  it("au-delà des plafonds en fin de document : texte séparé par une ligne vide", () => {
    const { ed } = make(TABLE);
    at(ed, TABLE.indexOf("1") + 1);
    const tall = Array.from({ length: 1001 }, (_, i) => `r${i}\tx`).join("\n");
    paste(ed, clipboard({ text: tall }));
    expect(ed.lfText).toBe(`${TABLE}\n\n${tall}`);
  });

  it("au-delà des plafonds, bloc juste dessous : ligne vide avant et après le texte ; `onPasteNotice` prévenu", () => {
    const notices: string[] = [];
    const { ed } = make(`${TABLE}\n# Titre\n`, "rich", { onPasteNotice: (m) => void notices.push(m) });
    at(ed, TABLE.indexOf("1") + 1);
    const wide = Array.from({ length: 101 }, (_, i) => `c${i}`).join("\t");
    // Dernière ligne « --- » : sans ligne vide après, la suite en ferait un titre Setext.
    paste(ed, clipboard({ text: `${wide}\n---\n\n` }));
    expect(ed.lfText).toBe(`${TABLE}\n\n${wide}\n---\n\n# Titre\n`);
    expect(notices).toEqual([OVER_CAPS_NOTICE]);
  });

  it("au-delà des plafonds avec une image jointe : liens sur leur ligne, après le texte collé", () => {
    const { ed, calls } = make(DOC);
    at(ed, IN_1);
    const wide = Array.from({ length: 101 }, (_, i) => `c${i}`).join("\t");
    paste(ed, clipboard({ text: wide, html: `<p>${wide}</p><img src="https://ex.com/i.png">` }));
    expect(calls).toHaveLength(1);
    expect(calls[0].at.pos).toBe(`Avant\n\n${TABLE}\n\n${wide}`.length);
    expect(ed.insertLinks(calls[0].at, ["![i](i.png)"])).toBe(true);
    expect(ed.lfText).toBe(`Avant\n\n${TABLE}\n\n${wide}\n![i](i.png)\n\nAprès\n`);
  });

  it("une seule valeur : collage ordinaire dans la cellule", () => {
    const { ed } = make(DOC);
    at(ed, IN_1);
    paste(ed, clipboard({ text: "X" }));
    expect(tableText(ed)).toBe("| a | b |\n|---|---|\n| 1X | 2 |");
  });

  it("paragraphes d'une page (HTML sans tableau) : sauts de ligne en <br> comme avant", () => {
    const { ed } = make(DOC);
    at(ed, IN_1);
    paste(ed, clipboard({ text: "un\ndeux", html: "<p>un</p><p>deux</p>" }));
    expect(tableText(ed)).toBe("| a | b |\n|---|---|\n| 1un<br>deux | 2 |");
  });

  it("texte de plusieurs lignes sans tabulation (sans HTML) : reste dans la cellule, <br> (décision)", () => {
    const { ed } = make(DOC);
    at(ed, IN_1);
    paste(ed, clipboard({ text: "un\ndeux\n" }));
    expect(tableText(ed)).toBe("| a | b |\n|---|---|\n| 1un<br>deux<br> | 2 |");
  });

  it("image ou fichier collé dans une cellule : chemin habituel (`onPasteFiles`), rien de collé", () => {
    const { ed, calls } = make(DOC);
    at(ed, IN_1);
    const img = new File([new Uint8Array(4)], "image.png", { type: "image/png" });
    const ev = paste(ed, clipboard({ files: [img] }));
    expect(ev.defaultPrevented).toBe(true);
    expect(ed.lfText).toBe(DOC);
    expect(calls).toHaveLength(1);
    expect(calls[0].at.pos).toBe(IN_1);
    expect(ed.insertLinks(calls[0].at, ["![a](a.png)", "[b](b.pdf)"])).toBe(true);
    expect(tableText(ed)).toBe("| a | b |\n|---|---|\n| 1![a](a.png) [b](b.pdf) | 2 |");
  });

  it("tableau web avec une image : cellules remplies, puis l'image suit son chemin à la fin de la dernière cellule", () => {
    const { ed, calls } = make(DOC);
    at(ed, IN_1);
    const html = `<table><tr><td>x</td><td>y<img src="https://ex.com/i.png"></td></tr></table>`;
    paste(ed, clipboard({ text: "x\ty", html }));
    expect(tableText(ed)).toBe("| a | b |\n|---|---|\n| x | y |");
    expect(calls).toHaveLength(1);
    expect(calls[0].plan.letTextThrough).toBe(false);
    expect(calls[0].plan.remoteImages).toEqual([{ url: "https://ex.com/i.png", host: "ex.com" }]);
    expect(calls[0].at.pos).toBe(head(ed));
    expect(ed.insertLinks(calls[0].at, ["![i](i.png)"])).toBe(true);
    expect(tableText(ed)).toBe("| a | b |\n|---|---|\n| x | y![i](i.png) |");
  });

  it("sans `onPasteFiles` : la grille est quand même collée", () => {
    const { ed } = make(DOC, "rich", { onPasteFiles: undefined });
    at(ed, IN_1);
    paste(ed, clipboard({ text: "x\ty" }));
    expect(tableText(ed)).toBe("| a | b |\n|---|---|\n| x | y |");
  });

  it("hors tableau : un tableau collé reste du texte collé tel quel", () => {
    const { ed } = make(DOC);
    at(ed, 2);
    paste(ed, clipboard({ text: "x\ty\nz\tw" }));
    expect(ed.lfText).toBe(`Avx\ty\nz\twant\n\n${TABLE}\n\nAprès\n`);
  });

  it("mode Markdown : inchangé (texte collé dans la ligne)", () => {
    const { ed } = make(DOC, "markdown");
    at(ed, IN_1);
    paste(ed, clipboard({ text: "x\ty" }));
    expect(ed.lfText).toBe(DOC.slice(0, IN_1) + "x\ty" + DOC.slice(IN_1));
  });

  it("lecture seule : rien ne change", () => {
    const { ed } = make(DOC, "rich", { readOnly: true });
    at(ed, IN_1);
    paste(ed, clipboard({ text: "x\ty" }));
    expect(ed.lfText).toBe(DOC);
  });
});
