import { describe, expect, it } from "vitest";
import type { TreeNode } from "$bindings";
import { locateAnchor, makeAnchor } from "../anchors";
import { folderOf, segments } from "../search";
import { ancestors, indexTree, moveTargets } from "../tree";

describe("ancrage des commentaires", () => {
  it("retrouve la bonne occurrence grâce au contexte, même après édition", () => {
    const text = "le chat dort. Ici le chat mange. Là le chat joue.";
    const from = text.indexOf("chat", 20);
    const a = makeAnchor(text, from, from + 4);
    expect(a.quote).toBe("chat");
    expect(locateAnchor(text, a)).toEqual({ from, to: from + 4 });
    const edited = "PRÉAMBULE. " + text;
    expect(locateAnchor(edited, a)).toEqual({ from: from + 11, to: from + 15 });
    expect(locateAnchor("plus de félin", a)).toBeNull();
  });
});

describe("recherche", () => {
  it("segments découpe l'extrait selon les plages UTF-16", () => {
    expect(segments("Q3 Planning – été", [{ start: 3, end: 11 }, { start: 14, end: 17 }])).toEqual([
      { text: "Q3 ", hit: false },
      { text: "Planning", hit: true },
      { text: " – ", hit: false },
      { text: "été", hit: true },
    ]);
    expect(segments("abc", [])).toEqual([{ text: "abc", hit: false }]);
    expect(segments("abc", [{ start: 1, end: 9 }, { start: 0, end: 2 }])).toEqual([
      { text: "ab", hit: true },
      { text: "c", hit: true },
    ]);
  });
  it("folderOf", () => {
    expect(folderOf("Projects/Q3 Planning.md")).toBe("Projects");
    expect(folderOf("Projects/Sub/_index.md")).toBe("Projects");
    expect(folderOf("Note.md")).toBe("");
  });
});

const node = (id: string, parentId: string | null, isFolder: boolean, children: TreeNode[] = []): TreeNode => ({
  id,
  title: id.toUpperCase(),
  icon: "",
  parentId,
  sortOrder: 0,
  createdAt: "",
  updatedAt: "",
  isFavorite: false,
  isFolder,
  relativePath: id,
  childCount: children.length,
  children,
  attachment: null,
});

describe("rememberMeta", () => {
  it("met à jour les pages présentes et garde les absentes", async () => {
    const { rememberMeta } = await import("../tree");
    const a = node("a", null, false);
    const b = node("b", null, false);
    let last = rememberMeta({}, indexTree([a, b]));
    last = rememberMeta(last, indexTree([{ ...a, title: "A2" }]));
    expect(last.a.title).toBe("A2");
    expect(last.b.title).toBe("B"); // absente : dernier titre gardé
  });
});

describe("arbre", () => {
  const tree = [node("p", null, true, [node("s", "p", true, [node("q", "s", false)]), node("r", "p", false)]), node("n", null, false)];
  it("ancêtres et cibles de déplacement", () => {
    const idx = indexTree(tree);
    expect(ancestors(idx, "q").map((a) => a.id)).toEqual(["p", "s"]);
    expect(moveTargets(tree, "s").map((c) => c.id)).toEqual([null, "p"]);
    expect(moveTargets(tree, "q").map((c) => c.id)).toEqual([null, "p", "s"]);
  });
});

describe("focusSnippet", () => {
  it("recentre l'extrait sur le premier passage et décale les plages", async () => {
    const { focusSnippet, segments: seg } = await import("../search");
    const text = "a".repeat(100) + " début de phrase avec surveillance ici";
    const start = text.indexOf("surveillance");
    const r = focusSnippet(text, [{ start, end: start + 12 }], 20);
    expect(r.snippet.startsWith("…")).toBe(true);
    expect(seg(r.snippet, r.highlights).find((s) => s.hit)?.text).toBe("surveillance");
    const short = focusSnippet("court surveillance", [{ start: 6, end: 18 }]);
    expect(short.snippet).toBe("court surveillance");
  });
});

describe("displayPath", () => {
  it("n'abrège en ~ que le dossier personnel de l'utilisateur courant", async () => {
    const { displayPath } = await import("../search");
    const home = "C:\\Users\\alice";
    expect(displayPath("C:\\Users\\alice\\AppData\\Local\\Temp\\ws", home)).toBe("~\\AppData\\Local\\Temp\\ws");
    expect(displayPath("c:/users/ALICE/Notes", home)).toBe("~/Notes"); // casse et séparateurs indifférents
    expect(displayPath("C:\\Users\\alice", home + "\\")).toBe("~");
    // jamais les autres profils, Public, un autre lecteur, ni un préfixe partiel
    expect(displayPath("C:\\Users\\bob\\Notes", home)).toBe("C:\\Users\\bob\\Notes");
    expect(displayPath("C:\\Users\\Public\\Notes", home)).toBe("C:\\Users\\Public\\Notes");
    expect(displayPath("D:\\Users\\alice\\Notes", home)).toBe("D:\\Users\\alice\\Notes");
    expect(displayPath("C:\\Users\\alice2\\Notes", home)).toBe("C:\\Users\\alice2\\Notes");
    expect(displayPath("D:\\Notes\\Perso", home)).toBe("D:\\Notes\\Perso");
    // dossier personnel inconnu (API indisponible) : chemin inchangé
    expect(displayPath("C:\\Users\\alice\\Notes", null)).toBe("C:\\Users\\alice\\Notes");
  });
});
