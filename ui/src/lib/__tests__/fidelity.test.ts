// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { type EditorOptions, MarkdownEditor } from "../markdown/editor";

// jsdom n'a pas la géométrie des Range : CodeMirror mesure le texte dans un
// requestAnimationFrame qui peut tomber pendant (ou juste après) un test chargé
// (« textRange(...).getClientRects is not a function »). Rectangles vides.
const RangeProto = Range.prototype as Partial<Range>;
RangeProto.getClientRects ??= () => Object.assign([], { item: () => null }) as unknown as DOMRectList;
RangeProto.getBoundingClientRect ??= () => ({ x: 0, y: 0, width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0, toJSON: () => ({}) }) as DOMRect;

const SAMPLE = [
  "Trois paris pour le trimestre — **ship, then widen.**",
  "",
  "## Objectifs",
  "",
  "- [x] Recherche plein texte",
  "- [ ] Export PDF",
  "* puce   avec espaces  ",
  "",
  "> citation",
  "",
  "Voir [[Note App|l'app]], [doc](Docs/Spec.md) et ==important==.",
  "",
  "```rust",
  "fn main() {}",
  "```",
  "---",
  "<div>html conservé tel quel</div>",
  "fin sans retour à la ligne",
].join("\n");

function make(mode: "rich" | "markdown", changes: string[] = []) {
  const parent = document.createElement("div");
  document.body.appendChild(parent);
  const opts: EditorOptions = {
    doc: SAMPLE,
    mode,
    spellcheck: true,
    lang: "fr-FR",
    onChange: (t) => void changes.push(t),
    onOpenLink: () => {},
    onSelection: () => {},
    onCommentClick: () => {},
  };
  return { ed: new MarkdownEditor(parent, opts), opts };
}

describe("fins de ligne CRLF (C1)", () => {
  const CR = ["# Note .NET", "", "- [ ] tâche", "Fin [[Lien]]", ""].join("\r\n");
  const mk = (doc: string, changes: string[]) => {
    const parent = document.createElement("div");
    document.body.appendChild(parent);
    return new MarkdownEditor(parent, {
      doc, mode: "rich", spellcheck: true, lang: "fr-FR",
      onChange: (t) => void changes.push(t), onOpenLink: () => {}, onSelection: () => {}, onCommentClick: () => {},
    });
  };
  it("une note CRLF garde ses CRLF : une frappe ne change qu'un caractère", () => {
    const changes: string[] = [];
    const ed = mk(CR, changes);
    expect(ed.text).toBe(CR);
    ed.view.dispatch({ changes: { from: ed.lfText.indexOf("Fin"), insert: "X" } });
    expect(changes).toEqual([CR.replace("Fin", "XFin")]);
    ed.destroy();
  });
  it("recharger le même texte CRLF ne remplace pas le document", () => {
    const changes: string[] = [];
    const ed = mk(CR, changes);
    let tx = 0;
    const before = ed.view.state.doc;
    ed.setText(CR);
    if (ed.view.state.doc !== before) tx++;
    expect(tx).toBe(0);
    ed.setText(CR + "suite\r\n");
    expect(ed.text).toBe(CR + "suite\r\n");
    expect(changes).toEqual([]);
    ed.destroy();
  });
  it("note neuve (corps sans saut de ligne) : fin de ligne de la plateforme, pas de fichier mixte", async () => {
    const { detectEol } = await import("../markdown/editor");
    expect(detectEol("", "\r\n")).toBe("\r\n");
    expect(detectEol("une seule ligne", "\r\n")).toBe("\r\n");
    expect(detectEol("une seule ligne", "\n")).toBe("\n");
    expect(detectEol("a\nb", "\r\n")).toBe("\n"); // le texte existant prime
    const changes: string[] = [];
    const parent = document.createElement("div");
    document.body.appendChild(parent);
    const ed = new MarkdownEditor(parent, {
      doc: "", mode: "rich", spellcheck: true, lang: "fr-FR", defaultEol: "\r\n",
      onChange: (t) => void changes.push(t), onOpenLink: () => {}, onSelection: () => {}, onCommentClick: () => {},
    });
    ed.view.dispatch({ changes: { from: 0, insert: "- [ ] Pain\n- [ ] Café" } });
    expect(changes).toEqual(["- [ ] Pain\r\n- [ ] Café"]);
    ed.destroy();
  });
  it("une note LF reste en LF", () => {
    const changes: string[] = [];
    const ed = mk("a\nb\n", changes);
    ed.view.dispatch({ changes: { from: 0, insert: "X" } });
    expect(changes).toEqual(["Xa\nb\n"]);
    ed.destroy();
  });
});

describe("rechargement externe et lecture seule", () => {
  const mk = (doc: string, readOnly = false) => {
    const parent = document.createElement("div");
    document.body.appendChild(parent);
    const changes: string[] = [];
    const ed = new MarkdownEditor(parent, {
      doc, mode: "rich", spellcheck: true, lang: "fr-FR", readOnly,
      onChange: (t) => void changes.push(t), onOpenLink: () => {}, onSelection: () => {}, onCommentClick: () => {},
    });
    return { ed, changes };
  };
  it("Ctrl+Z n'annule pas un rechargement externe (hors historique)", async () => {
    const { undo } = await import("@codemirror/commands");
    const { ed } = mk("local");
    ed.view.dispatch({ changes: { from: 5, insert: "!" } }); // frappe
    ed.setText("version externe");
    undo(ed.view);
    expect(ed.text).toBe("version externe");
    ed.destroy();
  });
  it("C3 : lecture seule ⇒ contenteditable=false, puis réactivable", () => {
    const { ed } = mk("texte", true);
    expect(ed.view.contentDOM.getAttribute("contenteditable")).toBe("false");
    expect(ed.view.state.readOnly).toBe(true);
    ed.setOptions({
      doc: "", mode: "rich", spellcheck: true, lang: "fr-FR", readOnly: false,
      onChange: () => {}, onOpenLink: () => {}, onSelection: () => {}, onCommentClick: () => {},
    });
    expect(ed.view.contentDOM.getAttribute("contenteditable")).toBe("true");
    ed.destroy();
  });
  it("lien dont le titre est à la ligne : le mode riche ne plante pas", () => {
    const doc = 'Voir [la spec](Docs/Spec.md\n"Titre de la spec") et [[Note]].\n';
    const { ed } = mk(doc);
    expect(ed.text).toBe(doc);
    expect(ed.view.dom.querySelector(".cm-link")).not.toBeNull();
    ed.destroy();
  });
});

describe("fidélité du Markdown (éditeur réel, jsdom)", () => {
  it("le texte n'est pas modifié tant qu'on ne tape pas, quel que soit le mode", () => {
    const changes: string[] = [];
    const { ed, opts } = make("rich", changes);
    expect(ed.text).toBe(SAMPLE);
    ed.setOptions({ ...opts, mode: "markdown" });
    expect(ed.text).toBe(SAMPLE);
    ed.setOptions({ ...opts, mode: "rich", spellcheck: false });
    expect(ed.text).toBe(SAMPLE);
    expect(changes).toEqual([]);
    ed.destroy();
  });
  it("setText (rechargement disque) ne déclenche pas d'autosave", () => {
    const changes: string[] = [];
    const { ed } = make("rich", changes);
    ed.setText(SAMPLE + "\nexterne");
    expect(ed.text).toBe(SAMPLE + "\nexterne");
    expect(changes).toEqual([]);
    ed.destroy();
  });
  it("une mise en forme ne touche que la sélection et déclenche un autosave", () => {
    const changes: string[] = [];
    const { ed } = make("rich", changes);
    const at = SAMPLE.indexOf("Export PDF");
    ed.view.dispatch({ selection: { anchor: at, head: at + 6 } });
    ed.format("bold");
    expect(ed.text).toBe(SAMPLE.replace("Export PDF", "**Export** PDF"));
    expect(changes).toHaveLength(1);
    ed.destroy();
  });
});

describe("fidélité avec images (aperçu en mode Riche)", () => {
  const IMG = [
    "# Galerie",
    "",
    "![Schéma](<img/Mon schéma.png>)",
    "Texte ![inline](a%20b.jpg \"titre\") suite.",
    "![](<../hors.png>)",
    "![distante](https://exemple.fr/x.png)",
    "![ **gras** ](c.svg)",
    "",
    "fin\r\nCRLF mêlé",
  ].join("\r\n");

  it("un document avec images reste identique à l'octet (Riche ⇄ Markdown, résolveur réglé puis retiré)", async () => {
    const { attachmentUrl } = await import("../attachments");
    const parent = document.createElement("div");
    document.body.appendChild(parent);
    const changes: string[] = [];
    const opts: EditorOptions = {
      doc: IMG, mode: "rich", spellcheck: true, lang: "fr-FR",
      imageUrl: (d) => attachmentUrl("w1", "Notes/Page.md", d),
      onChange: (t) => void changes.push(t), onOpenLink: () => {}, onSelection: () => {}, onCommentClick: () => {},
    };
    const ed = new MarkdownEditor(parent, opts);
    expect(ed.view.dom.querySelectorAll("img.cm-md-img").length).toBeGreaterThan(0);
    expect(ed.text).toBe(IMG);
    ed.setOptions({ ...opts, mode: "markdown" });
    expect(ed.view.dom.querySelector("img.cm-md-img")).toBeNull();
    expect(ed.text).toBe(IMG);
    ed.setOptions({ ...opts, mode: "rich", imageUrl: null });
    expect(ed.text).toBe(IMG);
    ed.setOptions({ ...opts });
    ed.setText(IMG);
    expect(ed.text).toBe(IMG);
    expect(changes).toEqual([]);
    ed.destroy();
  });
});
