// Registre des langages des blocs de code (1.3.0, décisions du 03/12/2026,
// section 10 de docs/decisions-2026-11-27.md).
// - Une entrée par langage : `id` = forme longue canonique écrite dans la
//   clôture par le futur sélecteur (D4), `aliases` = autres formes reconnues
//   (minuscules, sans l'id), `load` = chargement À LA DEMANDE de la
//   coloration (un `import()` par paquet, donc un chunk Vite chacun), `run` =
//   langage exécutable (absent : non exécutable, D14 — SQL ne l'est pas).
// - `resolveLanguage(info)` lit le PREMIER mot de l'info de clôture
//   (```python title="x" → python), sans tenir compte de la casse. `mermaid`
//   et l'inconnu donnent `null` : le bloc reste en texte brut (Mermaid a son
//   propre rendu, D12).
// - `codeLanguages(info)` est passé à `markdown({ codeLanguages })` : Lezer
//   monte l'arbre du langage dans le `CodeText` du bloc (montage « overlay »,
//   que `iterate`, `getChildren` et `resolve` ne traversent pas ; seul
//   `resolveInner` y entre, voir l'audit du lot 1 dans code-nested.test.ts).
//   Tant que le langage n'est pas chargé, le bloc est analysé en texte brut,
//   puis réanalysé au chargement.
// - Un chargement qui échoue ne lève rien : le langage est remplacé par un
//   texte brut (le bloc reste lisible, sans coloration).
// - Écarté : `@codemirror/language-data` (une centaine de chunks inutiles,
//   alias non maîtrisés). Les modes hérités sont importés fichier par
//   fichier (`@codemirror/legacy-modes/mode/<nom>`), jamais l'index.
// - Les alias des langages exécutables sont dupliqués dans
//   `run-aliases.json`, relu par Rust (parité front ↔ Rust, testée des deux
//   côtés).
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { LanguageDescription, LanguageSupport, StreamLanguage, type StreamParser } from "@codemirror/language";

/** Langages exécutables (= type `RunLanguage` des bindings, lot 6). */
export type RunLanguage = "powershell" | "python" | "javascript" | "typescript" | "bash" | "csharp";

export interface CodeLang {
  /** Forme longue écrite dans la clôture (D4). */
  id: string;
  /** Affiché dans le sélecteur. */
  label: string;
  /** Minuscules, sans l'id. */
  aliases: readonly string[];
  /** Coloration chargée à la demande ; `alias` : mot de la clôture (dialecte SQL). */
  load: (alias?: string) => Promise<LanguageSupport>;
  /** Absent : non exécutable. */
  run?: RunLanguage;
}

const stream = (parser: StreamParser<unknown>) => new LanguageSupport(StreamLanguage.define(parser));

/** Dialecte SQL selon le mot de la clôture ; `sql` ou autre : SQL standard. */
async function loadSql(alias?: string): Promise<LanguageSupport> {
  const m = await import("@codemirror/lang-sql");
  const dialect =
    alias === "mysql"
      ? m.MySQL
      : alias === "postgresql" || alias === "postgres"
        ? m.PostgreSQL
        : alias === "sqlite"
          ? m.SQLite
          : alias === "tsql" || alias === "mssql"
            ? m.MSSQL
            : m.StandardSQL;
  return m.sql({ dialect });
}

export const CODE_LANGS: readonly CodeLang[] = [
  { id: "javascript", label: "JavaScript", aliases: ["js", "jsx", "mjs", "cjs", "node"], run: "javascript",
    load: async () => (await import("@codemirror/lang-javascript")).javascript({ jsx: true }) },
  { id: "typescript", label: "TypeScript", aliases: ["ts", "tsx", "mts"], run: "typescript",
    load: async () => (await import("@codemirror/lang-javascript")).javascript({ typescript: true, jsx: true }) },
  { id: "json", label: "JSON", aliases: ["jsonc"], load: async () => (await import("@codemirror/lang-json")).json() },
  { id: "html", label: "HTML", aliases: ["htm", "xhtml"], load: async () => (await import("@codemirror/lang-html")).html() },
  { id: "css", label: "CSS", aliases: [], load: async () => (await import("@codemirror/lang-css")).css() },
  { id: "python", label: "Python", aliases: ["py", "python3"], run: "python",
    load: async () => (await import("@codemirror/lang-python")).python() },
  { id: "powershell", label: "PowerShell", aliases: ["ps1", "pwsh", "ps", "psm1"], run: "powershell",
    load: async () => stream((await import("@codemirror/legacy-modes/mode/powershell")).powerShell) },
  { id: "bash", label: "Bash", aliases: ["sh", "shell", "zsh"], run: "bash",
    load: async () => stream((await import("@codemirror/legacy-modes/mode/shell")).shell) },
  { id: "sql", label: "SQL", aliases: ["mysql", "postgresql", "postgres", "sqlite", "tsql", "mssql"], load: loadSql },
  { id: "csharp", label: "C#", aliases: ["cs", "c#"], run: "csharp",
    load: async () => stream((await import("@codemirror/legacy-modes/mode/clike")).csharp) },
  { id: "rust", label: "Rust", aliases: ["rs"], load: async () => (await import("@codemirror/lang-rust")).rust() },
  { id: "c", label: "C", aliases: ["h"], load: async () => (await import("@codemirror/lang-cpp")).cpp() },
  { id: "cpp", label: "C++", aliases: ["c++", "cc", "cxx", "hpp"], load: async () => (await import("@codemirror/lang-cpp")).cpp() },
  { id: "java", label: "Java", aliases: [], load: async () => (await import("@codemirror/lang-java")).java() },
  { id: "go", label: "Go", aliases: ["golang"], load: async () => (await import("@codemirror/lang-go")).go() },
  { id: "yaml", label: "YAML", aliases: ["yml"], load: async () => (await import("@codemirror/lang-yaml")).yaml() },
  { id: "toml", label: "TOML", aliases: [], load: async () => stream((await import("@codemirror/legacy-modes/mode/toml")).toml) },
  { id: "xml", label: "XML", aliases: ["svg", "xaml"], load: async () => (await import("@codemirror/lang-xml")).xml() },
  // Déjà dans le chunk principal (éditeur) : pas d'import(). Sans
  // `codeLanguages` imbriqués (pas de récursion, pas de chargement en cascade).
  { id: "markdown", label: "Markdown", aliases: ["md"], load: async () => markdown({ base: markdownLanguage }) },
  { id: "dockerfile", label: "Dockerfile", aliases: ["docker"],
    load: async () => stream((await import("@codemirror/legacy-modes/mode/dockerfile")).dockerFile) },
];

const byName = new Map<string, CodeLang>();
for (const l of CODE_LANGS) {
  byName.set(l.id, l);
  for (const a of l.aliases) byName.set(a, l);
}

export function langById(id: string): CodeLang | null {
  const l = byName.get(id);
  return l && l.id === id ? l : null;
}

/** Premier mot de l'info de clôture, en minuscules. */
export function fenceWord(info: string): string {
  return info.trim().split(/\s/, 1)[0].toLowerCase();
}

/** Premier mot de l'info de clôture, minuscules, trim ; `mermaid` et inconnu → null. */
export function resolveLanguage(info: string): CodeLang | null {
  return byName.get(fenceWord(info)) ?? null;
}

/** Texte brut : remplace un langage dont le chargement a échoué. */
const plainText = StreamLanguage.define<null>({
  name: "plain",
  token(s) {
    s.skipToEnd();
    return null;
  },
});

const SQL_KEYS: Record<string, string> = { mysql: "mysql", postgresql: "postgresql", postgres: "postgresql", sqlite: "sqlite", tsql: "mssql", mssql: "mssql" };

/** Description pour `markdown({ codeLanguages })` ; un chargement en échec donne du texte brut. */
export function languageDescription(lang: CodeLang, alias?: string): LanguageDescription {
  return LanguageDescription.of({
    name: alias ? `${lang.label} (${alias})` : lang.label,
    alias: [lang.id, ...lang.aliases],
    load: () =>
      lang.load(alias).catch((err: unknown) => {
        console.warn(`Coloration ${lang.label} indisponible :`, err);
        return new LanguageSupport(plainText);
      }),
  });
}

/** Pour `markdown({ codeLanguages })` : LanguageDescription construites une fois. */
export const codeLanguageDescriptions: readonly LanguageDescription[] = CODE_LANGS.map((l) => languageDescription(l));
const descById = new Map(CODE_LANGS.map((l, i) => [l.id, codeLanguageDescriptions[i]] as const));
/** Dialectes SQL : une description (donc un parseur) par dialecte, créée au premier besoin. */
const sqlDescs = new Map<string, LanguageDescription>();

export function codeLanguages(info: string): LanguageDescription | null {
  const word = fenceWord(info);
  const lang = byName.get(word);
  if (!lang) return null;
  const dialect = lang.id === "sql" ? SQL_KEYS[word] : undefined;
  if (!dialect) return descById.get(lang.id) ?? null;
  let d = sqlDescs.get(dialect);
  if (!d) sqlDescs.set(dialect, (d = languageDescription(lang, dialect)));
  return d;
}
