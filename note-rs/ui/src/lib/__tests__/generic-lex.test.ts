// Lexer générique (1.3.0, lot 2) : chaînes, nombres, commentaires, mots-clés.
import { describe, expect, it } from "vitest";
import { type GenericTok, genericLex } from "../markdown/code/genericLex";

/** Jetons sous forme lisible : `kind:texte`. */
const toks = (text: string, inline = false) => genericLex(text, { inline }).map((t) => `${t.kind}:${text.slice(t.from, t.to)}`);
const only = (text: string, kind: GenericTok, inline = false) =>
  genericLex(text, { inline }).filter((t) => t.kind === kind).map((t) => text.slice(t.from, t.to));

describe("genericLex : chaînes", () => {
  it("guillemets doubles, simples, accents graves ; échappements", () => {
    expect(only(String.raw`a = "x\"y" + 'z\'w' + ${"`"}t${"`"}`, "str")).toEqual([String.raw`"x\"y"`, String.raw`'z\'w'`, "`t`"]);
    expect(only(String.raw`"a\\" b "c"`, "str")).toEqual([String.raw`"a\\"`, '"c"']);
  });
  it("chaîne non fermée : s'arrête en fin de ligne", () => {
    expect(toks('x = "abc\nif y')).toEqual(['str:"abc', "kw:if"]);
  });
  it("apostrophe collée à un mot : pas une chaîne", () => {
    expect(only("l'objet n'est pas 'x'", "str")).toEqual(["'x'"]);
    expect(only("don't", "str", true)).toEqual([]);
  });
});

describe("genericLex : commentaires", () => {
  it("// jusqu'à la fin de ligne ; /* */ sur plusieurs lignes", () => {
    expect(toks("a // b\nc")).toEqual(["com:// b"]);
    expect(toks("x /* a\nb */ if")).toEqual(["com:/* a\nb */", "kw:if"]);
    expect(toks("/* jamais fermé\nif")).toEqual(["com:/* jamais fermé\nif"]);
  });
  it("# : commentaire en début de ligne ou après une espace, suivi d'une espace", () => {
    expect(only("# commentaire\n  # indenté\nx = 1 # fin\n#\n", "com")).toEqual(["# commentaire", "# indenté", "# fin", "#"]);
    expect(only("#include <x>\ncolor: #fff;\na#b\nx = 1 #pas", "com")).toEqual([]);
  });
  it("-- suivi d'une espace (SQL), en début de ligne ou après une espace", () => {
    expect(only("SELECT 1 -- note\n-- ligne\nx-- y\nls --help", "com")).toEqual(["-- note", "-- ligne"]);
  });
  it("code en ligne : ni # ni -- ; /* */ borné à la ligne", () => {
    expect(only("# titre", "com", true)).toEqual([]);
    expect(only("x -- y", "com", true)).toEqual([]);
    expect(only("a // b", "com", true)).toEqual(["// b"]);
  });
  it("pas de commentaire dans une chaîne", () => {
    expect(toks('"a // b" # c')).toEqual(['str:"a // b"', "com:# c"]);
  });
});

describe("genericLex : nombres", () => {
  it("hexadécimal, décimal, exposant, séparateur _", () => {
    expect(only("0x1F 1e-3 3.14 1_000 .5 0b101", "num")).toEqual(["0x1F", "1e-3", "3.14", "1_000", ".5", "0b101"]);
  });
  it("jamais dans un identifiant", () => {
    expect(only("a1 x2y 1abc 3px v1.23 obj.0 x = 2.5", "num")).toEqual(["2.5"]);
  });
});

describe("genericLex : mots-clés", () => {
  it("mot entier seulement", () => {
    expect(only("if iffy elif notify return returned", "kw")).toEqual(["if", "elif", "return"]);
    expect(only("my_if if_x $if", "kw")).toEqual([]);
  });
  it("casse : True/None tels quels, SQL en majuscules, pas de casse mixte", () => {
    expect(only("True None SELECT x FROM t WHERE y Select", "kw")).toEqual(["True", "None", "SELECT", "FROM", "WHERE"]);
  });
  it("exemple mixte", () => {
    expect(toks('def f(x):\n    return "ok" if x > 0x10 else None  # fin')).toEqual([
      "kw:def", 'kw:return', 'str:"ok"', "kw:if", "num:0x10", "kw:else", "kw:None", "com:# fin",
    ]);
  });
});
