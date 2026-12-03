// Registre des langages des blocs de code (1.3.0, lot 1) : alias, premier
// mot de l'info de clôture, chargement à la demande, repli en texte brut,
// parité des alias exécutables avec run-aliases.json (relu par Rust).
import { readFileSync } from "node:fs";
import { LanguageDescription, LanguageSupport } from "@codemirror/language";
import { describe, expect, it, vi } from "vitest";
import { CODE_LANGS, type CodeLang, codeLanguageDescriptions, codeLanguages, fenceWord, langById, languageDescription, resolveLanguage } from "../markdown/code/languages";

describe("registre des langages", () => {
  it("20 langages, ids et alias uniques, en minuscules", () => {
    expect(CODE_LANGS.map((l) => l.id)).toEqual([
      "javascript", "typescript", "json", "html", "css", "python", "powershell", "bash", "sql", "csharp",
      "rust", "c", "cpp", "java", "go", "yaml", "toml", "xml", "markdown", "dockerfile",
    ]);
    const names = CODE_LANGS.flatMap((l) => [l.id, ...l.aliases]);
    expect(new Set(names).size).toBe(names.length);
    for (const n of names) expect(n).toBe(n.toLowerCase());
    for (const l of CODE_LANGS) expect(l.aliases).not.toContain(l.id);
  });

  it("chaque id et chaque alias donnent le bon langage, quelle que soit la casse", () => {
    for (const l of CODE_LANGS) {
      for (const n of [l.id, ...l.aliases]) {
        expect(resolveLanguage(n)).toBe(l);
        expect(resolveLanguage(n.toUpperCase())).toBe(l);
        expect(resolveLanguage(`  ${n}  `)).toBe(l);
      }
    }
    expect(resolveLanguage("PS1")?.id).toBe("powershell");
    expect(resolveLanguage("C#")?.id).toBe("csharp");
    expect(resolveLanguage("c++")?.id).toBe("cpp");
  });

  it("premier mot de l'info seulement : attributs ignorés", () => {
    expect(resolveLanguage('python title="x"')?.id).toBe("python");
    expect(resolveLanguage("js {1,3}")?.id).toBe("javascript");
    expect(resolveLanguage("ts\tlinenums")?.id).toBe("typescript");
    expect(fenceWord('  Python title="x"')).toBe("python");
  });

  it("mermaid, info vide et inconnu : aucun langage", () => {
    for (const info of ["mermaid", "Mermaid", "", "   ", "foo", "pythonx", "{python}"]) {
      expect(resolveLanguage(info)).toBeNull();
      expect(codeLanguages(info)).toBeNull();
    }
  });

  it("langById : id seulement (pas les alias)", () => {
    expect(langById("python")?.label).toBe("Python");
    expect(langById("py")).toBeNull();
    expect(langById("nope")).toBeNull();
  });

  it("langages exécutables : les six de la décision D14, SQL non exécutable", () => {
    expect(CODE_LANGS.filter((l) => l.run).map((l) => [l.id, l.run])).toEqual([
      ["javascript", "javascript"],
      ["typescript", "typescript"],
      ["python", "python"],
      ["powershell", "powershell"],
      ["bash", "bash"],
      ["csharp", "csharp"],
    ]);
    expect(langById("sql")?.run).toBeUndefined();
  });

  it("run-aliases.json : mêmes alias que le registre (id d'abord), pour la parité avec Rust", () => {
    const file = readFileSync(new URL("../markdown/code/run-aliases.json", import.meta.url), "utf8");
    const json = JSON.parse(file) as Record<string, string[]>;
    const expected: Record<string, string[]> = {};
    for (const l of CODE_LANGS) if (l.run) expected[l.run] = [l.id, ...l.aliases];
    expect(json).toEqual(expected);
  });
});

describe("chargement à la demande", () => {
  it("chaque load() rend un LanguageSupport", async () => {
    for (const l of CODE_LANGS) {
      const support = await l.load();
      expect(support, l.id).toBeInstanceOf(LanguageSupport);
    }
  });

  it("une description par langage ; même objet à chaque appel", () => {
    expect(codeLanguageDescriptions).toHaveLength(CODE_LANGS.length);
    const d = codeLanguages("py");
    expect(d).toBeInstanceOf(LanguageDescription);
    expect(codeLanguages("python")).toBe(d);
    expect(codeLanguages('Python title="x"')).toBe(d);
  });

  it("SQL : un dialecte par alias (mysql, postgres = postgresql, tsql = mssql), sinon standard", async () => {
    const std = codeLanguages("sql");
    const my = codeLanguages("mysql");
    expect(std).not.toBe(my);
    expect(codeLanguages("postgres")).toBe(codeLanguages("postgresql"));
    expect(codeLanguages("tsql")).toBe(codeLanguages("mssql"));
    expect(codeLanguages("MySQL")).toBe(my);
    const [a, b] = await Promise.all([std!.load(), my!.load()]);
    expect(a.language).not.toBe(b.language);
  });

  it("chargement en échec : texte brut, aucune exception", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const broken: CodeLang = { id: "broken", label: "Cassé", aliases: [], load: () => Promise.reject(new Error("chunk absent")) };
    const support = await languageDescription(broken).load();
    expect(support).toBeInstanceOf(LanguageSupport);
    expect(support.language.name).toBe("plain");
    expect(warn).toHaveBeenCalledOnce();
    warn.mockRestore();
  });
});
