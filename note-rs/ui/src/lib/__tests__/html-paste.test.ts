// @vitest-environment jsdom
// Collage de texte formaté (1.5.0) : conversion HTML ⇒ Markdown
// (`markdown/htmlPaste.ts`) sur des échantillons réalistes, et branchement
// dans l'éditeur (Ctrl+V formaté, Ctrl+Maj+V brut, bloc de code, cellule de
// tableau, images à leur place, une seule annulation).
import { redo, undo } from "@codemirror/commands";
import { ensureSyntaxTree } from "@codemirror/language";
import { afterEach, describe, expect, it, vi } from "vitest";
vi.mock("../markdown/mermaid/render", async (orig) => {
  const real = await orig<typeof import("../markdown/mermaid/render")>();
  return { ...real, renderMermaid: vi.fn(async () => ({ ok: true, svg: "<svg></svg>" }) as const) };
});

import { type PastePlan, analyzePaste } from "../editorPaste";
import { type EditorMode, type EditorOptions, MarkdownEditor, type TrackedPos } from "../markdown/editor";
import { MAX_PASTE_HTML, htmlToMarkdown, pasteColor } from "../markdown/htmlPaste";
import { GDOCS, OUTLOOK, VSCODE, WEB, WORD } from "./html-paste-samples";

const RangeProto = Range.prototype as Partial<Range>;
RangeProto.getClientRects ??= () => Object.assign([], { item: () => null }) as unknown as DOMRectList;
RangeProto.getBoundingClientRect ??= () => ({ x: 0, y: 0, width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0, toJSON: () => ({}) }) as DOMRect;

const md = (html: string) => htmlToMarkdown(html)?.markdown ?? null;
const frag = (body: string) => `<html><body><!--StartFragment-->${body}<!--EndFragment--></body></html>`;

describe("htmlToMarkdown : échantillons", () => {
  it("Word : titre (MsoTitle, h2), marques, couleur, surligné, listes Word imbriquées et numérotées, lien sans le bleu automatique", () => {
    const r = htmlToMarkdown(WORD)!;
    expect(r.markdown).toBe(
      [
        "# Compte rendu",
        "",
        "## Points abordés",
        "",
        'Texte **important**, *nuancé*, <u>souligné</u>, ~~barré~~, <span style="color:#c00000">en rouge</span>, ==surligné== et noir.',
        "",
        "- Premier point",
        "  - Sous-point **gras**",
        "- Second point",
        "",
        "1. Étape un",
        "2. Étape deux",
        "",
        "Voir [le document](https://exemple.com/doc).",
      ].join("\n"),
    );
    expect(r.rich).toBe(true);
    expect(r.startsBlock).toBe(true);
    expect(r.endsBlock).toBe(false);
  });

  it("Google Docs : `<b style=font-weight:normal>` n'est pas du gras, styles en ligne, liste `<ul><ul>`", () => {
    expect(md(GDOCS)).toBe(
      [
        "# Titre du doc",
        "",
        'Normal **gras** *italique* <span style="color:#ff0000">rouge</span> ==jaune== <u>souligné</u>',
        "",
        "- Puce A",
        "  - Puce A.1",
        "- Puce B",
        "",
        "[un lien](https://www.exemple.org/page)",
      ].join("\n"),
    );
  });

  it("page web (Chrome) : styles calculés neutres ignorés, code, liste mixte, bloc de code, citation, tableau, règle, image repérée", () => {
    const r = htmlToMarkdown(WEB)!;
    expect(r.markdown).toBe(
      [
        "## Installation",
        "",
        "Lancez `npm install` puis lisez [le guide](https://exemple.com/guide). Prix : 5 \\* 3 = 15.",
        "",
        "1. Cloner",
        "2. Construire",
        "   - en **local**",
        "",
        "```bash",
        "npm run build",
        "npm test",
        "```",
        "",
        "> Une citation.",
        "",
        "Après l'image.",
        "",
        "| Nom | Valeur |",
        "| --- | --- |",
        "| **a\\|b** | 1 |",
        "| fusion | |",
        "",
        "---",
        "",
        "Fin.",
      ].join("\n"),
    );
    // Image seule entre la citation et « Après l'image » : repère entre ces deux blocs.
    expect(r.imgCount).toBe(1);
    expect(r.images).toEqual([{ ord: 0, offset: r.markdown.indexOf("> Une citation.") + "> Une citation.".length }]);
  });

  it("Outlook : couleur gardée autour du gras, lien mailto sans bleu, image cid repérée (ignorée à l'import)", () => {
    const r = htmlToMarkdown(OUTLOOK)!;
    expect(r.markdown).toBe(
      "Bonjour,\n\nMerci de valider <span style=\"color:#2f5496\">**avant vendredi**</span>.\n\nContact : [equipe@exemple.com](mailto:equipe@exemple.com)",
    );
    expect(r.images).toEqual([{ ord: 0, offset: r.markdown.length }]);
    const plan = analyzePaste({ types: ["text/plain", "text/html"], files: [], text: "Bonjour", html: OUTLOOK });
    expect(plan.htmlOrder).toEqual([]);
    expect(plan.htmlImgCount).toBe(1);
  });

  it("VS Code (coloration d'un éditeur de code) : brut", () => {
    expect(htmlToMarkdown(VSCODE)).toBeNull();
    expect(htmlToMarkdown(frag(`<pre style="font-family:Consolas"><span style="color:#00f">int</span> x;</pre>`))).toBeNull();
  });

  it("HTML de plus de 2 Mo : brut", () => {
    const big = frag(`<p><b>x</b></p>${"<p>y</p>".repeat(Math.ceil(MAX_PASTE_HTML / 8))}`);
    expect(big.length).toBeGreaterThan(MAX_PASTE_HTML);
    expect(htmlToMarkdown(big)).toBeNull();
  });

  it("texte sans mise en forme : `rich` faux (le collage ordinaire suffit)", () => {
    const r = htmlToMarkdown(frag(`<p style="color: rgb(33, 33, 33)">Bonjour</p><p>à tous</p>`))!;
    expect(r.markdown).toBe("Bonjour\n\nà tous");
    expect(r.rich).toBe(false);
  });
});

describe("htmlToMarkdown : détails", () => {
  it("couleurs : noir, gris, blanc et transparent ignorés, rgb() en hexadécimal, rien d'injectable", () => {
    expect(pasteColor("#000000")).toBeNull();
    expect(pasteColor("rgb(36, 41, 47)")).toBeNull();
    expect(pasteColor("windowtext")).toBeNull();
    expect(pasteColor("white")).toBeNull();
    expect(pasteColor("rgba(255, 0, 0, 0)")).toBeNull();
    expect(pasteColor("rgb(255, 0, 0)")).toBe("#ff0000");
    expect(pasteColor("#C00")).toBe("#cc0000");
    expect(pasteColor("red")).toBe("red");
    expect(pasteColor('red" onclick="x')).toBeNull();
    expect(md(frag(`<p><font color="#0070c0">bleu</font> <span style="color:#333">gris</span></p>`))).toBe('<span style="color:#0070c0">bleu</span> gris');
  });

  it("marques adjacentes regroupées (runs de Word) et imbrication sans `****`", () => {
    expect(md(frag(`<p><b>Bon</b><b>jour</b> <b>a<i>b</i></b></p>`))).toBe("**Bonjour** **a*b***");
  });

  it("échappement : texte qui formerait du Markdown", () => {
    expect(md(frag(`<p>1. pas une liste</p><p># pas un titre</p><p>a_b _c_ [[x]] <b>*</b> &lt;div&gt; ~~z~~</p>`))).toBe(
      "1\\. pas une liste\n\n\\# pas un titre\n\na_b \\_c\\_ \\[\\[x\\]] **\\*** \\<div> \\~\\~z\\~\\~",
    );
  });

  it("cases à cocher : input, role=checkbox, ☐ / ☒ en tête", () => {
    const html = frag(
      `<ul><li><input type="checkbox" checked> fait</li><li><input type="checkbox"> à faire</li></ul>` +
        `<ul><li role="checkbox" aria-checked="true">GDocs</li></ul><ul><li>☐ vide</li><li>☒ cochée</li></ul>`,
    );
    expect(md(html)).toBe("- [x] fait\n- [ ] à faire\n\n- [x] GDocs\n\n- [ ] vide\n- [x] cochée");
  });

  it("liste Word numérotée sur deux niveaux (a., i.) et retour au premier niveau", () => {
    const li = (lvl: number, mark: string, text: string) =>
      `<p class=MsoListParagraph style='mso-list:l0 level${lvl} lfo1'><![if !supportLists]><span style='mso-list:Ignore'>${mark}<span>&nbsp; </span></span><![endif]>${text}</p>`;
    expect(md(frag(li(1, "1.", "Un") + li(2, "a.", "Un-a") + li(2, "b.", "Un-b") + li(1, "2.", "Deux")))).toBe("1. Un\n   1. Un-a\n   2. Un-b\n2. Deux");
  });

  it("tableau : rowspan et colspan vidés, `<br>` dans une cellule, tableau de mise en page traversé", () => {
    expect(md(frag(`<table><tr><td rowspan="2">A</td><td>B<br>b</td></tr><tr><td>C</td></tr></table>`))).toBe("| A | B<br>b |\n| --- | --- |\n| | C |");
    expect(md(frag(`<table><tr><td><h2>Lettre</h2><p>Corps <b>gras</b></p></td></tr></table>`))).toBe("## Lettre\n\nCorps **gras**");
  });

  it("bloc de code contenant des accents graves : clôture plus longue ; règle et citation imbriquée", () => {
    expect(md(frag("<pre>a ``` b</pre><hr><blockquote><p>x</p><blockquote>y</blockquote></blockquote>"))).toBe("````\na ``` b\n````\n\n---\n\n> x\n>\n> > y");
  });

  it("lien relatif ou javascript: : texte seul ; image dans un lien : l'image sans lien", () => {
    const r = htmlToMarkdown(frag(`<p><a href="/rel">rel</a> <a href="javascript:alert(1)">js</a> <a href="https://x.fr"><img src="https://x.fr/i.png"></a></p>`))!;
    expect(r.markdown).toBe("rel js");
    expect(r.images).toEqual([{ ord: 0, offset: 6 }]);
  });

  it("commentaires conditionnels de Word, `o:p` et éléments masqués : retirés", () => {
    const html = frag(`<!--[if gte vml 1]><v:shape>VML</v:shape><![endif]--><p class=MsoNormal>Vu<o:p></o:p><span style='mso-hide:all'>caché</span><span style="display:none">aussi</span></p>`);
    expect(md(html)).toBe("Vu");
  });

  it("temps linéaire : 1 Mo de HTML Word converti rapidement", () => {
    const para = `<p class=MsoNormal><span lang=FR>Ligne <b>grasse</b> et <span style='color:#C00000'>rouge</span><o:p></o:p></span></p>`;
    const html = frag(para.repeat(Math.floor(1_000_000 / para.length)));
    const t0 = performance.now();
    const r = htmlToMarkdown(html)!;
    expect(performance.now() - t0).toBeLessThan(5000);
    expect(r.markdown.split("\n\n").length).toBe(Math.floor(1_000_000 / para.length));
  });

  it("mode en ligne (cellule) : une ligne mise en forme, sinon brut", () => {
    expect(htmlToMarkdown(frag("<p><b>x</b> y</p>"), { inline: true })?.markdown).toBe("**x** y");
    expect(htmlToMarkdown(frag("<p><b>x</b></p><p>y</p>"), { inline: true })).toBeNull();
    expect(htmlToMarkdown(frag("<ul><li><b>x</b></li></ul>"), { inline: true })).toBeNull();
  });
});

// ------------------------------------------------------------------ éditeur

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

const cursor = (ed: MarkdownEditor, anchor: number) => ed.view.dispatch({ selection: { anchor } });

const SIMPLE = frag(`<p>Un <b>gras</b> et <i>italique</i></p>`);
const LIST = frag(`<ul><li>a</li><li><b>b</b></li></ul>`);

describe.each<EditorMode>(["rich", "markdown"])("MarkdownEditor : collage formaté (mode %s)", (mode) => {
  it("Ctrl+V : HTML converti ; un paragraphe se colle au texte autour ; une seule annulation", () => {
    const { ed, calls } = make("[] fin", mode);
    cursor(ed, 1);
    const ev = paste(ed, clipboard({ text: "Un gras et italique", html: SIMPLE }));
    expect(ev.defaultPrevented).toBe(true);
    expect(ed.lfText).toBe("[Un **gras** et *italique*] fin");
    expect(calls).toEqual([]);
    expect(undo(ed.view)).toBe(true);
    expect(ed.lfText).toBe("[] fin");
  });

  it("une liste collée au milieu d'une ligne commence et finit sur sa propre ligne", () => {
    const { ed } = make("avant après", mode);
    cursor(ed, 6);
    paste(ed, clipboard({ text: "a\nb", html: LIST }));
    expect(ed.lfText).toBe("avant \n\n- a\n- **b**\n\naprès");
  });

  it("Ctrl+Maj+V : texte brut", () => {
    const { ed } = make("", mode);
    ed.view.contentDOM.dispatchEvent(new KeyboardEvent("keydown", { key: "V", code: "KeyV", ctrlKey: true, shiftKey: true, bubbles: true }));
    paste(ed, clipboard({ text: "Un gras et italique", html: SIMPLE }));
    expect(ed.lfText).toBe("Un gras et italique");
    // Le Ctrl+V suivant est de nouveau formaté.
    paste(ed, clipboard({ text: "x", html: frag("<p><b>x</b></p>") }));
    expect(ed.lfText).toBe("Un gras et italique**x**");
  });

  it("dans un bloc de code (et un bloc Mermaid) : toujours brut", () => {
    const doc = "```js\nlet a;\n```\n\n```mermaid\ngraph TD\n```\n";
    const { ed } = make(doc, "markdown");
    cursor(ed, doc.indexOf("let a;") + 6);
    paste(ed, clipboard({ text: "Un gras", html: SIMPLE }));
    expect(ed.lfText).toContain("let a;Un gras\n");
    cursor(ed, ed.lfText.indexOf("graph TD") + 8);
    paste(ed, clipboard({ text: " B", html: frag("<p><b>B</b></p>") }));
    expect(ed.lfText).toContain("graph TD B\n");
  });

  it("HTML sans mise en forme : collage ordinaire de `text/plain` (sauts de ligne gardés)", () => {
    const { ed } = make("", mode);
    paste(ed, clipboard({ text: "ligne 1\n  ligne 2", html: frag("<div>ligne 1</div><div>  ligne 2</div>") }));
    expect(ed.lfText).toBe("ligne 1\n  ligne 2");
  });

  it("VS Code : texte brut tel quel", () => {
    const { ed } = make("", mode);
    paste(ed, clipboard({ text: "const x = 1;\nlog(x);", html: VSCODE }));
    expect(ed.lfText).toBe("const x = 1;\nlog(x);");
  });
});

const TABLE_DOC = "Avant\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\nAprès\n";

describe("MarkdownEditor : collage formaté dans une cellule de tableau", () => {
  it("une ligne : mise en forme en ligne seulement, dans la cellule", () => {
    const { ed } = make(TABLE_DOC);
    cursor(ed, TABLE_DOC.indexOf("| 1 |") + 3);
    paste(ed, clipboard({ text: "x y", html: frag("<h1><b>x</b> <i>y</i></h1>") }));
    expect(ed.lfText).toContain("| 1**x** *y* |");
  });

  it("plusieurs paragraphes : brut, la garde du tableau garde la cellule", () => {
    const { ed } = make(TABLE_DOC);
    cursor(ed, TABLE_DOC.indexOf("| 1 |") + 3);
    paste(ed, clipboard({ text: "p\nq", html: frag("<p><b>p</b></p><p>q</p>") }));
    expect(ed.lfText).not.toContain("**p**");
    expect(ed.lfText).toContain("Après");
  });

  it("tableau HTML : la grille (pasteGrid) reste prioritaire", () => {
    const { ed } = make(TABLE_DOC);
    cursor(ed, TABLE_DOC.indexOf("| 1 |") + 3);
    paste(ed, clipboard({ text: "x\ty", html: frag("<table><tr><td><b>x</b></td><td>y</td></tr></table>") }));
    expect(ed.lfText).toContain("| **x** | y |");
  });
});

const IMG_PAGE = frag(`<h2>Titre</h2><p>Avant</p><p><img src="https://exemple.com/a.png" width="300"></p><p>Après <b>gras</b></p>`);
const LINK = "![Image collée](<Image collée.png>)";

describe("MarkdownEditor : images du HTML à leur place", () => {
  it("le lien de l'image va entre les paragraphes, en UNE transaction annulable seule ; le texte reste", () => {
    const { ed, calls } = make("");
    paste(ed, clipboard({ text: "Titre\nAvant\nAprès gras", html: IMG_PAGE }));
    expect(ed.lfText).toBe("## Titre\n\nAvant\n\nAprès **gras**");
    expect(calls).toHaveLength(1);
    const { plan, at } = calls[0];
    expect(plan.letTextThrough).toBe(false);
    expect(plan.remoteImages.map((r) => r.url)).toEqual(["https://exemple.com/a.png"]);
    // Frappe pendant l'import : les positions suivent.
    ed.view.dispatch({ changes: { from: 0, insert: "X" }, userEvent: "input.type" });
    expect(ed.insertLinks(at, [LINK], ["tok-1"])).toBe(true);
    at.release();
    expect(ed.lfText).toBe(`X## Titre\n\nAvant\n\n${LINK}\n\nAprès **gras**`);
    expect(ed.pasteTokens()).toEqual(["tok-1"]);
    // Un Ctrl+Z retire l'image seule, le suivant la frappe, puis le texte collé.
    expect(undo(ed.view)).toBe(true);
    expect(ed.lfText).toBe("X## Titre\n\nAvant\n\nAprès **gras**");
    expect(redo(ed.view)).toBe(true);
    expect(ed.lfText).toBe(`X## Titre\n\nAvant\n\n${LINK}\n\nAprès **gras**`);
    // Fichier non remis au rétablissement : seul le lien part, pas le texte entre deux images.
    expect(ed.dropLinks(["tok-1"])).toBe(true);
    expect(ed.lfText).toBe("X## Titre\n\nAvant\n\nAprès **gras**");
  });

  it("deux images (data: et web) chacune à sa place", () => {
    const png = `data:image/png;base64,${btoa(String.fromCharCode(...Array.from({ length: 150 }, (_, i) => i)))}`;
    const html = frag(`<p>Un</p><img src="${png}"><p>Deux</p><p>Trois <img src="https://exemple.com/b.png"> fin</p><p>Quatre</p>`);
    const { ed, calls } = make("");
    paste(ed, clipboard({ text: "Un Deux Trois fin Quatre", html }));
    expect(ed.lfText).toBe("Un\n\nDeux\n\nTrois fin\n\nQuatre");
    const { plan, at } = calls[0];
    expect(plan.htmlOrder).toEqual(["data", "remote"]);
    expect(ed.insertLinks(at, ["![a](a.png)", "![b](b.png)"], ["t1", "t2"])).toBe(true);
    expect(ed.lfText).toBe("Un\n\n![a](a.png)\n\nDeux\n\nTrois fin\n\n![b](b.png)\n\nQuatre");
    expect(undo(ed.view)).toBe(true);
    expect(ed.lfText).toBe("Un\n\nDeux\n\nTrois fin\n\nQuatre");
  });

  it("une image non importée (moins de liens que d'images) : liens en fin de texte, comme avant", () => {
    const html = frag(`<p>Un</p><img src="https://exemple.com/a.png"><p>Deux <b>x</b></p><img src="https://exemple.com/b.png"><p>Trois</p>`);
    const { ed, calls } = make("");
    paste(ed, clipboard({ text: "Un Deux x Trois", html }));
    const { at } = calls[0];
    expect(ed.insertLinks(at, ["![b](b.png)"], ["t"])).toBe(true);
    expect(ed.lfText).toBe("Un\n\nDeux **x**\n\nTrois\n![b](b.png)");
  });

  it("images toutes après le texte, sans mise en forme : chemin d'avant (texte de CodeMirror, liens après)", () => {
    const { ed, calls } = make("");
    paste(ed, clipboard({ text: "XY", html: frag(`<p>XY</p><img src="https://exemple.com/a.png">`) }));
    expect(calls[0].plan.letTextThrough).toBe(true);
    expect(ed.lfText).toBe("XY");
  });

  it("refus ou annulation des confirmations (aucun lien) : positions relâchées, document intact", () => {
    const { ed, calls } = make("");
    paste(ed, clipboard({ text: "Titre Avant Après gras", html: IMG_PAGE }));
    const before = ed.lfText;
    calls[0].at.release();
    expect(calls[0].at.stale).toBe(true);
    expect(ed.lfText).toBe(before);
  });
});
