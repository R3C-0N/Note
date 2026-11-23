import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import { EditorState, type TransactionSpec } from "@codemirror/state";
import { GFM, parser as base } from "@lezer/markdown";
import { describe, expect, it } from "vitest";
import { isWrapped, toggleInline, toggleLine, toggleTaskAt } from "../markdown/format";
import { Highlight, WikiLink, parseWiki } from "../markdown/syntax";

const parser = base.configure([GFM, WikiLink, Highlight]);
const names = (text: string) => {
  const out: string[] = [];
  parser.parse(text).iterate({ enter: (n) => void out.push(`${n.name}:${text.slice(n.from, n.to)}`) });
  return out;
};

const sel = (doc: string, from: number, to = from) => EditorState.create({ doc, selection: { anchor: from, head: to } });
// Analyse complète : sous charge (tests en parallèle), l'analyse initiale bornée
// dans le temps peut s'arrêter avant la fin du document (blockAt… instables).
const parsed = (s: EditorState) => (ensureSyntaxTree(s, s.doc.length, 10_000) ? s.update({}).state : s);
const apply = (s: EditorState, spec: TransactionSpec) => parsed(s.update(spec).state);

describe("syntaxe : liens wiki et surlignage", () => {
  it("reconnaît [[Titre]] et [[Titre|alias]]", () => {
    const n = names("voir [[Note App]] et [[Q3 Planning|le plan]].");
    expect(n).toContain("WikiLink:[[Note App]]");
    expect(n).toContain("WikiLink:[[Q3 Planning|le plan]]");
    expect(n.filter((x) => x.startsWith("WikiLinkMark"))).toHaveLength(4);
    expect(parseWiki("[[Q3 Planning#Objectifs|le plan]]")).toEqual({ target: "Q3 Planning#Objectifs", label: "le plan" });
    expect(parseWiki("[[Note App]]")).toEqual({ target: "Note App", label: "Note App" });
  });
  it("reconnaît ==surligné== mais pas === ni a == b", () => {
    expect(names("un ==important== mot")).toContain("Highlight:==important==");
    expect(names("a == b").some((x) => x.startsWith("Highlight:"))).toBe(false);
    expect(names("===").some((x) => x.startsWith("Highlight:"))).toBe(false);
  });
});

describe("mise en forme : Markdown pur, sélection seulement", () => {
  it("gras : ajoute puis retire les marqueurs", () => {
    let s = sel("ship, then widen.", 0, 4);
    s = apply(s, toggleInline(s, "bold"));
    expect(s.doc.toString()).toBe("**ship**, then widen.");
    expect(isWrapped(s, "bold")).toBe(true);
    expect(isWrapped(s, "italic")).toBe(false);
    s = apply(s, toggleInline(s, "bold"));
    expect(s.doc.toString()).toBe("ship, then widen.");
  });
  it("italique dans du gras, surlignage, code, lien wiki, barré", () => {
    const s = sel("**mot**", 2, 5);
    expect(apply(s, toggleInline(s, "italic")).doc.toString()).toBe("***mot***");
    for (const [fmt, out] of [
      ["highlight", "==x=="],
      ["code", "`x`"],
      ["wikilink", "[[x]]"],
      ["strike", "~~x~~"],
    ] as const) {
      const t = sel("x", 0, 1);
      expect(apply(t, toggleInline(t, fmt)).doc.toString()).toBe(out);
    }
  });
  it("préfixes de ligne : titre, liste, tâche, citation, bascule", () => {
    let s = sel("Objectifs\nautre", 2);
    s = apply(s, toggleLine(s, "h2"));
    expect(s.doc.toString()).toBe("## Objectifs\nautre");
    s = apply(s, toggleLine(s, "h1"));
    expect(s.doc.toString()).toBe("# Objectifs\nautre");
    s = apply(s, toggleLine(s, "h1"));
    expect(s.doc.toString()).toBe("Objectifs\nautre");
    let l = sel("a\nb\nc", 0, 3);
    l = apply(l, toggleLine(l, "task"));
    expect(l.doc.toString()).toBe("- [ ] a\n- [ ] b\nc");
    l = apply(l, toggleLine(l, "bullet"));
    expect(l.doc.toString()).toBe("- a\n- b\nc");
    l = apply(l, toggleLine(l, "quote"));
    expect(l.doc.toString()).toBe("> a\n> b\nc");
  });
  it("case à cocher : un seul caractère change", () => {
    let s = sel("- [ ] Export PDF\n- [x] Recherche\nfin", 0);
    s = apply(s, toggleTaskAt(s, 3)!);
    expect(s.doc.toString()).toBe("- [x] Export PDF\n- [x] Recherche\nfin");
    s = apply(s, toggleTaskAt(s, 20)!);
    expect(s.doc.toString()).toBe("- [x] Export PDF\n- [ ] Recherche\nfin");
    expect(toggleTaskAt(s, s.doc.length - 1)).toBeNull();
  });
});

// ------------------------------------------- API de la barre d'outils (lot 2)
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { activeMarks, blockAt, cursorState, htmlMarkWork, insertRule, listAt, setBlock, setColor } from "../markdown/format";
import { inlineElements } from "../markdown/inline";
import { pendingField, pendingAt } from "../markdown/richEdit";

const md = (doc: string, from: number, to = from, rich = true) =>
  parsed(EditorState.create({
    doc,
    selection: { anchor: from, head: to },
    extensions: [markdown({ base: markdownLanguage, extensions: [WikiLink, Highlight] }), ...(rich ? [pendingField] : [])],
  }));

describe("blocs : blockAt, listAt, setBlock", () => {
  const DOC = "# Un\n## Deux\n#### Quatre\n> cite\ntexte\n- puce\n1. num\n- [ ] tâche\n```\ncode\n```";
  it("blockAt / listAt rapportent le bloc et la liste de la ligne", () => {
    const at = (s: string) => md(DOC, DOC.indexOf(s) + 1);
    expect(blockAt(at("Un"))).toBe("h1");
    expect(blockAt(at("Deux"))).toBe("h2");
    expect(blockAt(at("Quatre"))).toBe("h3");
    expect(blockAt(at("cite"))).toBe("quote");
    expect(blockAt(at("texte"))).toBe("paragraph");
    expect(blockAt(at("code"))).toBe("code");
    expect(listAt(at("puce"))).toBe("bullet");
    expect(listAt(at("num"))).toBe("ordered");
    expect(listAt(at("tâche"))).toBe("task");
    expect(listAt(at("texte"))).toBeNull();
  });
  it("setBlock remplace le préfixe (titres, citation, paragraphe) sur toutes les lignes sélectionnées", () => {
    let s = md("Objectifs\nautre", 2);
    s = apply(s, setBlock(s, "h3"));
    expect(s.doc.toString()).toBe("### Objectifs\nautre");
    s = apply(s, setBlock(s, "h1"));
    expect(s.doc.toString()).toBe("# Objectifs\nautre");
    s = apply(s, setBlock(s, "h1")); // déjà un titre 1 : rien
    expect(s.doc.toString()).toBe("# Objectifs\nautre");
    s = apply(s, setBlock(s, "paragraph"));
    expect(s.doc.toString()).toBe("Objectifs\nautre");
    let l = md("- a\n\n1. b", 0, 7);
    l = apply(l, setBlock(l, "quote"));
    expect(l.doc.toString()).toBe("> a\n\n> b");
  });
  it("setBlock code : entoure de ``` ; un autre type retire les clôtures", () => {
    let s = md("avant\n# a\nb\napres", 7, 11);
    s = apply(s, setBlock(s, "code"));
    expect(s.doc.toString()).toBe("avant\n```\na\nb\n```\napres");
    expect(blockAt(s, s.doc.toString().indexOf("b"))).toBe("code");
    expect(setBlock(s, "code")).toEqual({});
    s = md(s.doc.toString(), s.doc.toString().indexOf("a\n"));
    s = apply(s, setBlock(s, "paragraph"));
    expect(s.doc.toString()).toBe("avant\na\nb\napres");
  });
  it("listes : numérotée (bascule) et h3 par toggleLine", () => {
    let l = md("a\nb\nc", 0, 3);
    l = apply(l, toggleLine(l, "ordered"));
    expect(l.doc.toString()).toBe("1. a\n2. b\nc");
    l = apply(l, toggleLine(l, "ordered"));
    expect(l.doc.toString()).toBe("a\nb\nc");
    l = apply(l, toggleLine(l, "bullet"));
    l = apply(l, toggleLine(l, "ordered"));
    expect(l.doc.toString()).toBe("1. a\n2. b\nc");
    const h = md("t", 0);
    expect(apply(h, toggleLine(h, "h3")).doc.toString()).toBe("### t");
  });
  it("séparateur : ligne vide avant sous un paragraphe, curseur sur une ligne vide après", () => {
    let s = md("abc\ndef", 1);
    s = apply(s, insertRule(s));
    expect(s.doc.toString()).toBe("abc\n\n---\n\ndef");
    expect(s.selection.main.head).toBe("abc\n\n---\n".length);
    let e = md("abc\n\nfin", 4);
    e = apply(e, insertRule(e));
    expect(e.doc.toString()).toBe("abc\n\n---\n\nfin");
    let z = md("", 0);
    z = apply(z, insertRule(z));
    expect(z.doc.toString()).toBe("---\n");
  });
});

describe("souligné et couleur (HTML autorisé : <u>, <span style=\"color:…\">)", () => {
  it("souligné : bascule <u>…</u> sur la sélection", () => {
    let s = md("un mot", 3, 6);
    s = apply(s, toggleInline(s, "underline"));
    expect(s.doc.toString()).toBe("un <u>mot</u>");
    expect(isWrapped(s, "underline")).toBe(true);
    expect(inlineElements(s, 0, s.doc.length).map((e) => e.kind)).toEqual(["underline"]);
    s = apply(s, toggleInline(s, "underline"));
    expect(s.doc.toString()).toBe("un mot");
  });
  it("couleur : entoure, change, retire ; couleur invalide refusée", () => {
    let s = md("un mot", 3, 6);
    s = apply(s, setColor(s, "#c2413b"));
    expect(s.doc.toString()).toBe('un <span style="color:#c2413b">mot</span>');
    expect(s.sliceDoc(s.selection.main.from, s.selection.main.to)).toBe("mot");
    expect(activeMarks(s).color).toBe("#c2413b");
    s = apply(s, setColor(s, "var(--accent)"));
    expect(s.doc.toString()).toBe('un <span style="color:var(--accent)">mot</span>');
    s = apply(s, setColor(s, null));
    expect(s.doc.toString()).toBe("un mot");
    expect(setColor(md("x", 0, 1), 'red" onclick="x')).toEqual({});
  });
  it("une balise <span> à couleur invalide n'est pas reconnue (reste du HTML brut)", () => {
    const s = md('<span style="color:red;background:url(x)">a</span> <span style="color:red">b</span>', 0);
    expect(inlineElements(s, 0, s.doc.length).map((e) => `${e.kind}:${e.color}`)).toEqual(["color:red"]);
  });
  it("recolorer une plage qui contient des couleurs : les anciennes sont retirées", () => {
    const doc = 'a <span style="color:red">b</span> c';
    let s = md(doc, 0, doc.length);
    s = apply(s, setColor(s, "blue"));
    expect(s.doc.toString()).toBe('<span style="color:blue">a b c</span>');
  });
});

describe("formats en attente et état au curseur", () => {
  it("chaque commande en ligne marche avec une sélection vide (mise en attente)", () => {
    for (const fmt of ["bold", "italic", "underline", "strike", "highlight", "code", "wikilink"] as const) {
      const s = md("ab", 1);
      const n = apply(s, toggleInline(s, fmt));
      expect(n.doc.toString(), fmt).toBe("ab");
      expect(pendingAt(n).map((f) => f.kind), fmt).toEqual([fmt]);
      expect(cursorState(n).marks[fmt], fmt).toBe(true);
    }
    const c = md("ab", 1);
    const n = apply(c, setColor(c, "red"));
    expect(cursorState(n).color).toBe("red");
    expect(cursorState(apply(n, setColor(n, null))).color).toBeNull();
  });
  it("sans édition directe (mode Markdown) : sélection vide ⇒ marques écrites autour du curseur", () => {
    const s = md("ab", 1, 1, false);
    expect(apply(s, toggleInline(s, "bold")).doc.toString()).toBe("a****b");
  });
  it("cursorState : bloc, liste, formats et couleur au curseur", () => {
    const doc = '- [ ] **gras <u>sou</u>** [lien](x) <span style="color:red">r</span>';
    const st = (w: string) => cursorState(md(doc, doc.indexOf(w) + 1));
    expect(st("sou")).toMatchObject({ block: "paragraph", list: "task", empty: true, color: null });
    expect(st("sou").marks).toMatchObject({ bold: true, underline: true, italic: false, link: false });
    expect(st("ien").marks).toMatchObject({ bold: false, link: true });
    expect(st("r<").color).toBe("red");
    const sel = md(doc, doc.indexOf("gras"), doc.indexOf("gras") + 4);
    expect(cursorState(sel)).toMatchObject({ empty: false });
    expect(cursorState(sel).marks.bold).toBe(true);
  });
});

describe("coût de inlineElements dans un très long paragraphe (balises HTML)", () => {
  const lines = Array.from({ length: 5000 }, (_, i) => `ligne **${i}**`);
  const plain = lines.join("\n");
  const tagged = ["<u>debut", ...lines, "fin</u>"].join("\n");
  /**
   * Appel sur un état neuf (le cache est par état), en relevant les plages
   * parcourues dans l'arbre (`Tree.iterate`) : mesure structurelle, insensible
   * à la charge de la machine.
   */
  function scan(doc: string) {
    const pos = doc.indexOf("ligne **2500**") + 3;
    const s = apply(md(doc, 0), { changes: { from: pos, insert: "x" } });
    const spans: number[] = [];
    const tree = syntaxTree(s);
    const proto = Object.getPrototypeOf(tree) as { iterate: (spec: { from?: number; to?: number }, ...a: unknown[]) => unknown };
    const orig = proto.iterate;
    proto.iterate = function (this: unknown, spec: { from?: number; to?: number }, ...rest: unknown[]) {
      spans.push((spec.to ?? s.doc.length) - (spec.from ?? 0));
      return orig.call(this, spec, ...rest);
    };
    let els: ReturnType<typeof inlineElements> = [];
    try {
      els = inlineElements(s, pos, pos);
    } finally {
      proto.iterate = orig;
    }
    // Analyse bornée : 40 lignes de part et d'autre du point (MAX_LINES, inline.ts).
    const line = s.doc.lineAt(pos).number;
    const bound = s.doc.line(Math.min(s.doc.lines, line + 40)).to - s.doc.line(Math.max(1, line - 40)).from;
    return { els, spans, bound };
  }

  it("balises appariées sans analyser tout le bloc : éléments et parcours de l'arbre bornés", () => {
    const t = scan(tagged);
    expect(t.els.some((e) => e.kind === "underline" && e.from === 0)).toBe(true);
    expect(t.els.filter((e) => e.kind === "bold").length).toBeLessThanOrEqual(81);
    expect(t.spans.length).toBeGreaterThan(0);
    expect(Math.max(...t.spans)).toBeLessThanOrEqual(t.bound);
    const p = scan(plain);
    expect(p.els.some((e) => e.kind === "underline")).toBe(false);
    expect(Math.max(...p.spans)).toBeLessThanOrEqual(p.bound);
  });
});

describe("coût de htmlMark (souligné / couleur) dans un grand paragraphe", () => {
  /** Travail (atomes, pas de boucle) d'un souligné et d'une couleur sur tout un paragraphe de `n` lignes. */
  function work(n: number) {
    const lines = Array.from({ length: n }, (_, i) => (i % 3 ? `ligne **${i}** fin` : `<u>ligne ${i}</u> et <span style="color:red">x</span>`));
    const doc = lines.join("\n");
    const s = md(doc, 0, doc.length);
    htmlMarkWork.steps = 0;
    const u = s.update(toggleInline(s, "underline")).state;
    const steps = htmlMarkWork.steps;
    setColor(s, "blue");
    return { u: steps, c: htmlMarkWork.steps - steps, text: u.doc.toString() };
  }

  it("linéaire : deux fois plus de lignes ⇒ au plus ~deux fois plus de travail (mesure structurelle, sans durée)", () => {
    const a = work(500);
    const b = work(1000);
    expect(a.text.startsWith("<u>ligne 0")).toBe(true);
    expect(a.u).toBeGreaterThan(0);
    expect(b.u / a.u).toBeLessThan(2.3);
    expect(b.c / a.c).toBeLessThan(2.3);
    // Et borné par la taille du texte (pas de facteur « nombre de lignes »).
    expect(b.u).toBeLessThan(b.text.length * 12);
  });
});
