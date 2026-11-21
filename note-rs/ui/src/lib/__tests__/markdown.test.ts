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
const apply = (s: EditorState, spec: TransactionSpec) => s.update(spec).state;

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
