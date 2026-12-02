// Tableaux Markdown : opérations d'édition pures (lot 2), sans DOM.
// Chaque opération renvoie des changements minimaux et la sélection voulue ;
// on vérifie le texte obtenu à l'octet, appliqué en UNE transaction CodeMirror
// (donc une seule étape d'annulation).
import { ensureSyntaxTree } from "@codemirror/language";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { EditorSelection, EditorState } from "@codemirror/state";
import { history, undo } from "@codemirror/commands";
import { describe, expect, it } from "vitest";
import { cellSpans } from "../markdown/table/blocks";
import {
  type ParsedTable,
  type TableEdit,
  applyChanges,
  buildTable,
  cellAt,
  cellBelow,
  deleteColumn,
  deleteRow,
  deleteTable,
  displayWidth,
  escapeCell,
  fillFromGrid,
  formatTable,
  insertColumn,
  insertRow,
  moveRow,
  nextCell,
  parseTable,
  prevCell,
  rowLine,
  cellInsert,
  setAlign,
  setGraphemeSegmenter,
  splitLine,
  trailingBackslashes,
} from "../markdown/table/edit";

const T = "| a | b |\n|---|---|\n| 1 | 2 |\n| 3 | 4 |";

function st(doc: string, pos = 0) {
  const s = EditorState.create({ doc, selection: EditorSelection.cursor(pos), extensions: [markdown({ base: markdownLanguage }), history()] });
  ensureSyntaxTree(s, s.doc.length, 5000);
  // L'arbre complet n'est repris par `syntaxTree(state)` qu'à la transaction suivante
  // (sans elle, sous charge, l'analyse initiale de 20 ms peut rester partielle).
  return s.update({}).state;
}

const parse = (text: string, from = 0) => {
  const t = parseTable(text, from);
  if (!t) throw new Error("pas un tableau");
  return t;
};

/** Texte du tableau après l'opération. */
const out = (t: ParsedTable, e: TableEdit | null) => {
  if (!e) throw new Error("opération refusée");
  return applyChanges(t.text, e.changes, t.from);
};

/** Texte complet et position du curseur, sous la forme `…⎸…`. */
const withCursor = (t: ParsedTable, e: TableEdit | null) => {
  const s = out(t, e);
  const p = e!.selection.head - t.from;
  return `${s.slice(0, p)}⎸${s.slice(p)}`;
};

/** Contenus des cellules par rangée logique (en-tête compris). */
const grid = (text: string) => {
  const t = parse(text);
  return [t.header, ...t.rows].map((l) => l.cells.map((c) => text.slice(c.from, c.to)));
};

describe("analyse", () => {
  it("splitLine découpe comme cellSpans (même règle que le parseur GFM)", () => {
    for (const s of ["| a | b |", "a | b", "| a | b", "a | b |", "|  | x |", "| x \\| y | z |", "| `p\\|q` | r |", "|a|", "| a | | |", " | a |", "\\\\| a", "|"]) {
      const l = splitLine(s);
      const mine = l.cells.map((c) => s.slice(c.from, c.to));
      expect(mine, s).toEqual(cellSpans(s).map(([a, b]) => s.slice(a, b)));
    }
  });

  it("parseTable : en-tête, délimitation, rangées, alignements ; refuse ce qui n'est pas un tableau", () => {
    const t = parse("| G | C | D |\n|:--|:-:|--:|\n| 1 | 2 |\n");
    expect(t.cols).toBe(3);
    expect(t.align).toEqual(["left", "center", "right"]);
    expect(t.rows).toHaveLength(1);
    expect(t.to).toBe(t.text.length); // la fin de ligne finale n'en fait pas partie
    expect(parseTable("| a | b |\n|---|\n")).toBeNull(); // largeurs différentes
    expect(parseTable("| a |\n| b |\n")).toBeNull();
    expect(parseTable("| a |")).toBeNull();
  });

  it("CRLF : reconnu, plages correctes (sans le \\r)", () => {
    const text = "| a | b |\r\n|---|---|\r\n| 1 | 2 |";
    const t = parse(text);
    expect(t.eol).toBe("\r\n");
    expect(grid(text)).toEqual([
      ["a", "b"],
      ["1", "2"],
    ]);
    expect(t.rows[0].text).toBe("| 1 | 2 |");
  });
});

describe("cellAt", () => {
  it("rangée, colonne et plage du contenu (sans `|` ni espaces de bord)", () => {
    const at = (p: number) => cellAt(T, p);
    const p1 = T.indexOf("1");
    expect(at(p1)).toEqual({ row: 1, col: 0, from: p1, to: p1 + 1 });
    expect(at(T.indexOf("b"))).toMatchObject({ row: 0, col: 1 });
    expect(at(T.indexOf("4") + 1)).toMatchObject({ row: 2, col: 1 });
    expect(at(0)).toMatchObject({ row: 0, col: 0 }); // avant le `|` de tête
    expect(at(T.indexOf("|", 1))).toMatchObject({ row: 0, col: 0 }); // sur le `|` : cellule de gauche
    expect(at(T.indexOf("|", 1) + 1)).toMatchObject({ row: 0, col: 1 }); // juste après : de droite
    expect(at(T.indexOf("\n"))).toMatchObject({ row: 0, col: 1 }); // après le `|` final
    expect(at(T.indexOf("---"))).toBeNull(); // ligne de délimitation
    expect(at(T.length + 5)).toBeNull();
  });

  it("cellules vides (position après le premier espace), `\\|`, rangées irrégulières, cellule en trop", () => {
    const text = "| a | b | c |\n|---|---|---|\n|  | x \\| y |\n| 1 | 2 | 3 | trop |";
    const r1 = text.indexOf("|  |");
    expect(cellAt(text, r1 + 2)).toEqual({ row: 1, col: 0, from: r1 + 2, to: r1 + 2 });
    const xy = text.indexOf("x \\| y");
    expect(cellAt(text, xy + 3)).toEqual({ row: 1, col: 1, from: xy, to: xy + 6 });
    expect(cellAt(text, text.indexOf("trop"))).toBeNull(); // au-delà de l'en-tête
  });

  it("depuis l'état de l'éditeur : tableau de premier niveau seulement", () => {
    const doc = `Avant\n\n${T}\n\n> | q | r |\n> |---|---|\n`;
    const s = st(doc);
    const p = doc.indexOf("3");
    expect(cellAt(s, p)).toEqual({ row: 2, col: 0, from: p, to: p + 1 });
    expect(cellAt(s, 2)).toBeNull();
    expect(cellAt(s, doc.indexOf("q"))).toBeNull(); // dans une citation : texte brut
  });
});

describe("navigation", () => {
  const t = parse(T);
  it("cellule suivante : à droite, puis rangée suivante ; null à la dernière", () => {
    expect(nextCell(t, T.indexOf("a"))!.changes).toEqual([]); // rien à écrire
    expect(nextCell(t, T.indexOf("a"))!.selection).toEqual({ anchor: T.indexOf("b"), head: T.indexOf("b") + 1 });
    expect(nextCell(t, T.indexOf("2"))!.selection.anchor).toBe(T.indexOf("3"));
    expect(nextCell(t, T.indexOf("b"))!.selection.anchor).toBe(T.indexOf("1")); // en-tête → corps (saute `|---|`)
    expect(nextCell(t, T.indexOf("4"))).toBeNull();
  });
  it("cellule précédente : à gauche, puis fin de la rangée précédente ; null au début", () => {
    expect(prevCell(t, T.indexOf("3"))!.selection.anchor).toBe(T.indexOf("2"));
    expect(prevCell(t, T.indexOf("1"))!.selection.anchor).toBe(T.indexOf("b"));
    expect(prevCell(t, T.indexOf("a"))).toBeNull();
  });
  it("cellule du dessous ; null en dernière rangée", () => {
    expect(cellBelow(t, T.indexOf("b"))!.selection.anchor).toBe(T.indexOf("2"));
    expect(cellBelow(t, T.indexOf("4"))).toBeNull();
    expect(cellBelow(t, T.indexOf("---"))).toBeNull();
  });
  it("cellule absente d'une rangée courte : la rangée est complétée, curseur dedans", () => {
    const s = "| a | b | c |\n|---|---|---|\n| 1 |\n| x | y | z |";
    const u = parse(s);
    expect(withCursor(u, nextCell(u, s.indexOf("1")))).toBe("| a | b | c |\n|---|---|---|\n| 1 | ⎸ |\n| x | y | z |");
    expect(withCursor(u, cellBelow(u, s.indexOf("c")))).toBe("| a | b | c |\n|---|---|---|\n| 1 |  | ⎸ |\n| x | y | z |");
    expect(withCursor(u, prevCell(u, s.indexOf("x")))).toBe("| a | b | c |\n|---|---|---|\n| 1 |  | ⎸ |\n| x | y | z |");
  });
});

describe("rangées", () => {
  const t = parse(T);
  it("insertRow en dessous / au-dessus ; sous l'en-tête = première rangée du corps", () => {
    expect(withCursor(t, insertRow(t, 1, "below"))).toBe("| a | b |\n|---|---|\n| 1 | 2 |\n| ⎸ |  |\n| 3 | 4 |");
    expect(withCursor(t, insertRow(t, 2, "above"))).toBe("| a | b |\n|---|---|\n| 1 | 2 |\n| ⎸ |  |\n| 3 | 4 |");
    expect(withCursor(t, insertRow(t, 0, "below", 1))).toBe("| a | b |\n|---|---|\n|  | ⎸ |\n| 1 | 2 |\n| 3 | 4 |");
    expect(withCursor(t, insertRow(t, 2, "below"))).toBe(`${T}\n| ⎸ |  |`);
    expect(insertRow(t, 0, "above")).toBeNull(); // au-dessus de l'en-tête
  });
  it("insertRow : changement minimal (une insertion)", () => {
    const e = insertRow(t, 1, "below")!;
    expect(e.changes).toEqual([{ from: T.indexOf("\n| 3"), to: T.indexOf("\n| 3"), insert: "\n|  |  |" }]);
  });
  it("deleteRow : refuse l'en-tête ; curseur dans la rangée qui prend la place, sinon la précédente", () => {
    expect(deleteRow(t, 0)).toBeNull();
    expect(withCursor(t, deleteRow(t, 1, 1))).toBe("| a | b |\n|---|---|\n| 3 | ⎸4 |");
    expect(withCursor(t, deleteRow(t, 2))).toBe("| a | b |\n|---|---|\n| ⎸1 | 2 |");
    const one = parse("| a |\n|---|\n| 1 |");
    expect(withCursor(one, deleteRow(one, 1))).toBe("| ⎸a |\n|---|");
  });
  it("moveRow : dans le corps seulement, jamais l'en-tête ; décalage du curseur gardé", () => {
    expect(withCursor(t, moveRow(t, 2, -1, T.indexOf("4") + 1))).toBe("| a | b |\n|---|---|\n| 3 | 4⎸ |\n| 1 | 2 |");
    expect(withCursor(t, moveRow(t, 1, 1))).toBe("| a | b |\n|---|---|\n| 3 | 4 |\n| ⎸1 | 2 |");
    expect(moveRow(t, 1, -1)).toBeNull(); // passerait au-dessus de l'en-tête
    expect(moveRow(t, 0, 1)).toBeNull(); // l'en-tête ne bouge pas
    expect(moveRow(t, 2, 1)).toBeNull();
  });
});

describe("colonnes", () => {
  it("insertColumn à gauche / à droite : en-tête, délimitation `---`, rangées ; curseur dans le nouvel en-tête", () => {
    const t = parse(T);
    expect(withCursor(t, insertColumn(t, 0, "right"))).toBe("| a | ⎸ | b |\n|---| --- |---|\n| 1 |  | 2 |\n| 3 |  | 4 |");
    expect(withCursor(t, insertColumn(t, 0, "left"))).toBe("| ⎸ | a | b |\n| --- |---|---|\n|  | 1 | 2 |\n|  | 3 | 4 |");
    expect(withCursor(t, insertColumn(t, 1, "right"))).toBe("| a | b | ⎸ |\n|---|---| --- |\n| 1 | 2 |\n| 3 | 4 |"); // rangées complétées à l'affichage
    expect(insertColumn(t, 2, "left")).toBeNull();
  });
  it("insertColumn : rangées courtes non touchées, styles sans `|` de bord gardés", () => {
    const s = "a | b\n--|--\n1\n3 | 4";
    const t = parse(s);
    expect(out(t, insertColumn(t, 0, "left"))).toBe("|  | a | b\n| --- | --|--\n|  | 1\n|  | 3 | 4");
    expect(out(t, insertColumn(t, 1, "right"))).toBe("a | b |  |\n--|-- | --- |\n1\n3 | 4");
    for (const e of [insertColumn(t, 0, "left"), insertColumn(t, 1, "right")]) expect(parse(out(t, e)).cols).toBe(3);
  });
  it("deleteColumn : retire la zone et son `|` ; refuse la dernière colonne", () => {
    const t = parse("| a | b | c |\n|:--|:-:|--:|\n| 1 | 2 | 3 |\n| x |");
    expect(withCursor(t, deleteColumn(t, 1, 1))).toBe("| a | c |\n|:--|--:|\n| 1 | ⎸3 |\n| x |");
    expect(withCursor(t, deleteColumn(t, 0))).toBe("| ⎸b | c |\n|:-:|--:|\n| 2 | 3 |\n|  |");
    expect(withCursor(t, deleteColumn(t, 2))).toBe("| a | ⎸b |\n|:--|:-:|\n| 1 | 2 |\n| x |");
    const one = parse("| a |\n|---|\n| 1 |");
    expect(deleteColumn(one, 0)).toBeNull(); // dernière colonne : « Supprimer le tableau » à la place
    expect(out(one, deleteTable(one))).toBe("");
  });
  it("deleteColumn sur des lignes sans `|` de bord : réécrites avec leurs `|`", () => {
    const t = parse("a | b\n--|--\n1 | 2");
    expect(out(t, deleteColumn(t, 0))).toBe("| b |\n| -- |\n| 2 |");
  });
  it("setAlign : délimitation seulement, largeur gardée", () => {
    const t = parse("| a | b |\n|-----|---|\n| 1 | 2 |");
    expect(out(t, setAlign(t, 0, "center"))).toBe("| a | b |\n|:---:|---|\n| 1 | 2 |");
    expect(out(t, setAlign(t, 0, "left"))).toBe("| a | b |\n|:----|---|\n| 1 | 2 |");
    expect(out(t, setAlign(t, 1, "right"))).toBe("| a | b |\n|-----|--:|\n| 1 | 2 |");
    expect(setAlign(t, 0, "none")!.changes).toEqual([]);
    const c = parse("| a |\n|:-:|");
    expect(out(c, setAlign(c, 0, "none"))).toBe("| a |\n|---|");
    expect(parse(out(c, setAlign(c, 0, "right"))).align).toEqual(["right"]);
  });
});

describe("formatTable et largeur d'affichage", () => {
  it("displayWidth : ASCII, accents (composés ou non), CJK, émoji, drapeaux, ZWJ, présentation texte", () => {
    expect(displayWidth("abc")).toBe(3);
    expect(displayWidth("été")).toBe(3);
    expect(displayWidth("e\u0301te\u0301")).toBe(3); // accents combinants
    expect(displayWidth("日本語")).toBe(6);
    expect(displayWidth("한글")).toBe(4);
    expect(displayWidth("ｱ")).toBe(1); // katakana demi-chasse
    expect(displayWidth("ＡＢ")).toBe(4); // pleine chasse
    expect(displayWidth("😀")).toBe(2);
    expect(displayWidth("👍🏽")).toBe(2); // modificateur de teint
    expect(displayWidth("👨\u200D👩\u200D👧")).toBe(2); // séquence ZWJ
    expect(displayWidth("🇫🇷")).toBe(2); // drapeau
    expect(displayWidth("❤\uFE0F")).toBe(2); // + VS16
    expect(displayWidth("©")).toBe(1); // présentation texte
    expect(displayWidth("a\u200Bb")).toBe(2); // espace sans chasse
    expect(displayWidth("1\uFE0F\u20E3")).toBe(2); // touche (keycap)
    expect(displayWidth("\u65E5\u672C a \u00E9\uD83D\uDE00")).toBe(4 + 1 + 1 + 1 + 1 + 2);
  });

  it("aligne les colonnes ; délimitation à la largeur ; alignement droite / centre respecté", () => {
    const t = parse("| Nom | Qté | Prix |\n|:--|:-:|--:|\n| Pomme | 3 | 1,5 |\n| Kiwi | 12 |\n");
    expect(out(t, formatTable(t))).toBe(
      "| Nom   | Qté | Prix |\n" + "| :---- | :-: | ---: |\n" + "| Pomme |  3  |  1,5 |\n" + "| Kiwi  | 12  |      |",
    );
  });

  it("largeur d'affichage : accents, CJK et émoji alignés", () => {
    const t = parse("| a | b |\n|---|---|\n| été | x |\n| 日本 | y |\n| 😀 | z |");
    expect(out(t, formatTable(t))).toBe("| a    | b   |\n| ---- | --- |\n| été  | x   |\n| 日本 | y   |\n| 😀   | z   |");
  });

  it("`\\|`, cellules vides, cellules en trop gardées ; déjà en forme ⇒ aucun changement", () => {
    const t = parse("|x \\| y|b|\n|-|-|\n||c| trop |");
    const s = out(t, formatTable(t));
    expect(s).toBe("| x \\| y | b   |\n| ------ | --- |\n|        | c   | trop |");
    const again = parse(s);
    expect(formatTable(again).changes).toEqual([]);
  });

  it("changements minimaux : seules les zones qui changent", () => {
    const t = parse("| a | b |\n| --- | --- |\n| 1 | 2 |");
    const e = formatTable(t);
    expect(e.changes).toEqual([
      { from: 4, to: 4, insert: "  " },
      { from: 8, to: 8, insert: "  " },
      { from: 28, to: 28, insert: "  " },
      { from: 32, to: 32, insert: "  " },
    ]);
  });

  it("le curseur suit sa cellule (même décalage dans le contenu)", () => {
    const s = "| a | b |\n|---|---|\n| long texte | 2 |";
    const t = parse(s);
    const e = formatTable(t, s.indexOf("2") + 1);
    expect(withCursor(t, e)).toBe("| a          | b   |\n| ---------- | --- |\n| long texte | 2⎸   |");
  });

  it("CRLF : la fin de ligne d'origine est gardée", () => {
    const t = parse("| a | bb |\r\n|---|---|\r\n| 1 | 2 |");
    expect(out(t, formatTable(t))).toBe("| a   | bb  |\r\n| --- | --- |\r\n| 1   | 2   |");
    expect(out(t, insertRow(t, 1, "below"))).toBe("| a | bb |\r\n|---|---|\r\n| 1 | 2 |\r\n|  |  |");
    const m = parse("| a |\r\n|---|\r\n| 1 |\r\n| 2 |");
    expect(out(m, moveRow(m, 2, -1))).toBe("| a |\r\n|---|\r\n| 2 |\r\n| 1 |");
  });
});

describe("échappement", () => {
  it("`|` → `\\|`, sauts de ligne → `<br>`", () => {
    expect(escapeCell("a|b")).toBe("a\\|b");
    expect(escapeCell("l1\nl2\r\nl3\rl4")).toBe("l1<br>l2<br>l3<br>l4");
    expect(escapeCell("déjà \\| échappé")).toBe("déjà \\| échappé");
    expect(escapeCell("a\\\\|b")).toBe("a\\\\\\|b"); // `\\` ne protège pas le `|`
    expect(escapeCell("|", "x \\")).toBe("|"); // déjà échappé par le `\` qui précède
    expect(escapeCell("|", "x \\\\")).toBe("\\|");
  });
  it("le texte échappé reste dans une seule cellule", () => {
    for (const v of ["a|b", "a\\|b", "a\\\\|b", "\\", "x\ny|z"]) {
      const line = `| ${escapeCell(v)} | fin |`;
      expect(cellSpans(line), v).toHaveLength(2);
    }
  });
});

describe("fillFromGrid", () => {
  const t = parse(T);
  it("remplit à partir d'une cellule ; seules les cellules changées sont réécrites", () => {
    const e = fillFromGrid(t, { row: 1, col: 1 }, [["X"], ["Y"]])!;
    expect(withCursor(t, e)).toBe("| a | b |\n|---|---|\n| 1 | X |\n| 3 | Y⎸ |");
    expect(e.changes).toHaveLength(2);
  });
  it("déborde à droite et en bas : colonnes et rangées ajoutées", () => {
    const e = fillFromGrid(t, { row: 2, col: 1 }, [
      ["p", "q", "r"],
      ["s", "t"],
    ]);
    expect(withCursor(t, e)).toBe("| a | b |  |  |\n|---|---| --- | --- |\n| 1 | 2 |\n| 3 | p | q | r |\n|  | s | t⎸ |  |");
  });
  it("depuis l'en-tête ; valeurs échappées (`|`, sauts de ligne) ; cellules vides remplies", () => {
    const u = parse("| a |  |\n|---|---|\n|  | 2 |");
    const e = fillFromGrid(u, { row: 0, col: 1 }, [["h|1"], ["v\nw"]]);
    expect(out(u, e)).toBe("| a | h\\|1 |\n|---|---|\n|  | v<br>w |");
    const f = fillFromGrid(u, { row: 1, col: 0 }, [["z"]]);
    expect(out(u, f)).toBe("| a |  |\n|---|---|\n| z | 2 |");
  });
  it("rangée courte : complétée jusqu'à la colonne de départ", () => {
    const u = parse("| a | b | c |\n|---|---|---|\n| 1 |");
    expect(out(u, fillFromGrid(u, { row: 1, col: 2 }, [["Z"]]))).toBe("| a | b | c |\n|---|---|---|\n| 1 |  | Z |");
  });
  it("refus : départ hors du tableau, grille vide, plafonds dépassés", () => {
    expect(fillFromGrid(t, { row: 5, col: 0 }, [["x"]])).toBeNull();
    expect(fillFromGrid(t, { row: 0, col: 0 }, [])).toBeNull();
    expect(fillFromGrid(t, { row: 0, col: 0 }, [Array.from({ length: 101 }, () => "x")])).toBeNull();
  });
});

describe("buildTable", () => {
  it("rangées (en-tête compris) × colonnes ; tableau valide, curseur dans la première cellule", () => {
    const { text, cursor } = buildTable(3, 2);
    expect(text).toBe("|     |     |\n| --- | --- |\n|     |     |\n|     |     |");
    const t = parse(text);
    expect([t.cols, t.rows.length]).toEqual([2, 2]);
    expect(cellAt(t, cursor)).toMatchObject({ row: 0, col: 0 });
    expect(buildTable(1, 1).text).toBe("|     |\n| --- |");
    expect(buildTable(0, 0).text).toBe("|     |\n| --- |");
    expect(buildTable(2, 1, "\r\n").text).toBe("|     |\r\n| --- |\r\n|     |");
  });
  it("reconnu comme tableau par le parseur de l'éditeur", () => {
    const doc = `x\n\n${buildTable(2, 3).text}\n`;
    const s = st(doc);
    expect(cellAt(s, doc.indexOf("|") + 2)).toMatchObject({ row: 0, col: 0 });
  });
});

describe("dans l'éditeur : une transaction, une annulation", () => {
  const doc = `Avant\n\n${T}\n\nAprès\n`;
  const ops: [string, (t: ParsedTable) => TableEdit | null][] = [
    ["insertRow", (t) => insertRow(t, 1, "below")],
    ["deleteRow", (t) => deleteRow(t, 2)],
    ["insertColumn", (t) => insertColumn(t, 0, "right")],
    ["deleteColumn", (t) => deleteColumn(t, 1)],
    ["moveRow", (t) => moveRow(t, 2, -1)],
    ["setAlign", (t) => setAlign(t, 1, "center")],
    ["formatTable", (t) => formatTable(t)],
    ["fillFromGrid", (t) => fillFromGrid(t, { row: 2, col: 1 }, [["x", "y"], ["z"]])],
  ];
  for (const [name, op] of ops) {
    it(`${name} : positions absolues ; même texte qu'appliqué au tableau seul ; Ctrl+Z rétablit tout`, () => {
      let s = st(doc, doc.indexOf("1"));
      const t = parse(T, doc.indexOf("|"));
      const e = op(t)!;
      s = s.update({ changes: e.changes, selection: e.selection, userEvent: "input" }).state;
      const local = op(parse(T))!;
      expect(s.doc.toString()).toBe(`Avant\n\n${applyChanges(T, local.changes)}\n\nAprès\n`);
      expect(s.selection.main.head - t.from).toBe(local.selection.head);
      const back = { state: s, dispatch: (tr: { state: EditorState }) => void (s = tr.state) };
      undo(back as never);
      expect(s.doc.toString()).toBe(doc);
    });
  }

  it("tableAtPos + rowLine : lignes du tableau du document", () => {
    const s = st(doc);
    const p = doc.indexOf("3");
    const c = cellAt(s, p)!;
    const t = parse(T, doc.indexOf("|"));
    expect(rowLine(t, c.row)!.text).toBe("| 3 | 4 |");
  });
});

// ------------------------------------------------------------- relecture

describe("relecture : barre oblique finale, tableau compact", () => {
  it("fillFromGrid dans `|a|b|` : une valeur finie par un `\\` impair reçoit une espace (sinon fusion des cellules)", () => {
    const t = parse("|a|b|\n|-|-|\n|1|2|");
    const odd = out(t, fillFromGrid(t, { row: 1, col: 0 }, [["x\\"]]));
    expect(odd).toBe("|a|b|\n|-|-|\n|x\\ |2|");
    expect(grid(odd)).toEqual([
      ["a", "b"],
      ["x\\", "2"],
    ]);
    const even = out(t, fillFromGrid(t, { row: 1, col: 0 }, [["x\\\\"]]));
    expect(even).toBe("|a|b|\n|-|-|\n|x\\\\|2|"); // `\\` : le `|` reste un séparateur
    expect(grid(even)[1]).toEqual(["x\\\\", "2"]);
    // Dernière cellule, `|` final collé : même protection.
    expect(grid(out(t, fillFromGrid(t, { row: 1, col: 1 }, [["y\\"]])))[1]).toEqual(["1", "y\\"]);
  });

  it("cellInsert (aide pour la frappe) : espace seulement si un `\\` impair touche le `|` qui suit", () => {
    expect(cellInsert("\\", "x", "|b|")).toBe("\\ ");
    expect(cellInsert("\\", "x\\", "|b|")).toBe("\\"); // `\\` : pair
    expect(cellInsert("\\", "x", " |b|")).toBe("\\"); // une espace sépare déjà
    expect(cellInsert("a", "x\\", "|")).toBe("a");
    expect(cellInsert("a|b", "", "|")).toBe("a\\|b");
    expect(cellInsert("", "x\\", "|")).toBe(" "); // suppression qui collerait un `\` au `|`
    expect(trailingBackslashes("a\\\\\\")).toBe(3);
  });

  it("escapeCell : `\\` impair en attente puis saut de ligne ⇒ espace avant `<br>` (le `<` n'est pas échappé)", () => {
    expect(escapeCell("\n", "x\\")).toBe(" <br>");
    expect(escapeCell("\n", "x\\\\")).toBe("<br>");
    expect(escapeCell("a\\\nb")).toBe("a\\ <br>b");
    expect(escapeCell("a\\\\\nb")).toBe("a\\\\<br>b");
  });
});

describe("relecture : cellules en trop, `\\|` et `\\\\`", () => {
  const S = "| a \\| b | c |\n|---|---|\n| 1 \\\\| 2 | 3 | trop |";
  const t = parse(S);
  it("analyse : `\\|` dans la cellule, `\\\\|` = séparateur", () => {
    expect(grid(S)).toEqual([
      ["a \\| b", "c"],
      ["1 \\\\", "2", "3", "trop"],
    ]);
  });
  it("insertColumn : cellules en trop décalées, échappements intacts", () => {
    const s = out(t, insertColumn(t, 0, "right"));
    expect(s).toBe("| a \\| b |  | c |\n|---| --- |---|\n| 1 \\\\|  | 2 | 3 | trop |");
    expect(grid(s)).toEqual([
      ["a \\| b", "", "c"],
      ["1 \\\\", "", "2", "3", "trop"],
    ]);
  });
  it("deleteColumn : cellules en trop décalées, échappements intacts", () => {
    expect(out(t, deleteColumn(t, 1))).toBe("| a \\| b |\n|---|\n| 1 \\\\| 3 | trop |");
  });
  it("moveRow : lignes échangées à l'octet", () => {
    const u = parse("| a | b |\n|---|---|\n| x \\| y | z | extra |\n| p \\\\| q |");
    expect(out(u, moveRow(u, 2, -1))).toBe("| a | b |\n|---|---|\n| p \\\\| q |\n| x \\| y | z | extra |");
  });
});

/** Tableau de `cols` colonnes et `body` rangées de corps. */
const big = (cols: number, body: number) => {
  const row = `|${" x |".repeat(cols)}`;
  return [`|${" h |".repeat(cols)}`, `|${"---|".repeat(cols)}`, ...Array.from({ length: body }, () => row)].join("\n");
};

describe("relecture : plafond de 2 000 cellules (en-tête compris)", () => {
  it("insertRow : accepté jusqu'au plafond, refusé au-delà", () => {
    expect(insertRow(parse(big(2, 998)), 1, "below")).not.toBeNull(); // 2 × 1 000 = 2 000
    expect(insertRow(parse(big(2, 999)), 1, "below")).toBeNull(); // 2 × 1 001
  });
  it("insertColumn : 20 × 100 = 2 000 ⇒ une colonne de plus refusée", () => {
    expect(insertColumn(parse(big(20, 99)), 0, "right")).toBeNull();
    expect(insertColumn(parse(big(19, 99)), 0, "right")).not.toBeNull(); // 20 × 100
  });
  it("fillFromGrid : débordement qui dépasserait le plafond refusé", () => {
    const t = parse(big(2, 998)); // 999 rangées
    expect(fillFromGrid(t, { row: 998, col: 0 }, [["a"], ["b"]])).not.toBeNull(); // 1 000 rangées
    expect(fillFromGrid(t, { row: 998, col: 0 }, [["a"], ["b"], ["c"]])).toBeNull();
    expect(fillFromGrid(t, { row: 1, col: 1 }, [["a", "b"]])).toBeNull(); // 3 colonnes × 999
  });
  it("buildTable : bornée par les plafonds", () => {
    expect(parse(buildTable(1000, 2).text).rows).toHaveLength(999);
    expect(parse(buildTable(5000, 3).text).rows).toHaveLength(665); // ⌊2000 / 3⌋ = 666 rangées
    expect(parse(buildTable(2, 500).text).cols).toBe(100);
  });
});

describe("relecture : fins de ligne, bords, indentation", () => {
  it("fillFromGrid en CRLF, dernière ligne sans saut de ligne ou avec", () => {
    const want = "| a | b |  |\r\n|---|---| --- |\r\n| 1 | x | y |\r\n|  | z |  |";
    const t = parse("| a | b |\r\n|---|---|\r\n| 1 | 2 |");
    expect(out(t, fillFromGrid(t, { row: 1, col: 1 }, [["x", "y"], ["z"]]))).toBe(want);
    const src = "| a | b |\r\n|---|---|\r\n| 1 | 2 |\r\n";
    const u = parse(src);
    expect(u.to).toBe(u.text.length);
    expect(applyChanges(src, fillFromGrid(u, { row: 1, col: 1 }, [["x", "y"], ["z"]])!.changes)).toBe(`${want}\r\n`);
  });

  it("tableau sans `|` de bord : moveRow, deleteRow, fillFromGrid", () => {
    const t = parse("a | b\n--|--\n1 | 2\n3 | 4");
    expect(out(t, moveRow(t, 2, -1))).toBe("a | b\n--|--\n3 | 4\n1 | 2");
    expect(withCursor(t, deleteRow(t, 1))).toBe("a | b\n--|--\n⎸3 | 4");
    const f = out(t, fillFromGrid(t, { row: 1, col: 1 }, [["x", "y"]]));
    expect(f).toBe("a | b |  |\n--|-- | --- |\n1 | x | y |\n3 | 4");
    expect(grid(f)).toEqual([
      ["a", "b", ""],
      ["1", "x", "y"],
      ["3", "4"],
    ]);
  });

  it("indentation (jusqu'à 3 espaces) : cellules repérées ; formatTable la retire ; reconnu par l'éditeur", () => {
    const I = "  | a | b |\n  |---|---|\n  | 1 | 2 |";
    const t = parse(I);
    expect(cellAt(I, I.indexOf("1"))).toMatchObject({ row: 1, col: 0 });
    expect(out(t, formatTable(t))).toBe("| a   | b   |\n| --- | --- |\n| 1   | 2   |");
    expect(out(t, insertColumn(t, 1, "right"))).toBe("  | a | b |  |\n  |---|---| --- |\n  | 1 | 2 |");
    const m = parse(`${I}\n  | 3 | 4 |`);
    expect(out(m, moveRow(m, 2, -1))).toBe("  | a | b |\n  |---|---|\n  | 3 | 4 |\n  | 1 | 2 |");
    const doc = `x\n\n${I}\n`;
    expect(cellAt(st(doc), doc.indexOf("2"))).toMatchObject({ row: 1, col: 1 });
  });
});

describe("relecture : displayWidth sans Intl.Segmenter (repli par point de code)", () => {
  it("accents, CJK, émoji simples justes ; séquences (ZWJ, drapeau) surestimées : limite documentée", () => {
    const old = setGraphemeSegmenter(null);
    try {
      expect(displayWidth("été")).toBe(3);
      expect(displayWidth("été")).toBe(3);
      expect(displayWidth("日本")).toBe(4);
      expect(displayWidth("😀")).toBe(2);
      expect(displayWidth("❤️")).toBe(2);
      expect(displayWidth("👨‍👩‍👧")).toBe(6); // 2 par émoji de la séquence
      expect(displayWidth("🇫🇷")).toBe(4);
    } finally {
      setGraphemeSegmenter(old);
    }
    expect(displayWidth("👨‍👩‍👧")).toBe(2);
  });
});
