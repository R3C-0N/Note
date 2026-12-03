// Lexer générique (1.3.0, lot 2) : coloration LÉGÈRE des blocs ``` sans
// langage, des blocs indentés et du `code en ligne` (mode riche, section 10
// des décisions). Pur : texte → jetons, sans CodeMirror.
// - Chaînes "…", '…', `…` avec échappement `\` ; une chaîne non fermée
//   s'arrête en fin de ligne. Une apostrophe collée à une lettre ou un
//   chiffre (`l'objet`, `don't`) n'ouvre pas de chaîne.
// - Nombres : 0x…, décimaux, exposants, séparateur `_`, jamais dans un
//   identifiant (`a1`, `1abc` non).
// - Commentaires :
//   - `//…`, sauf après `:` (`https://…`, `curl http://x`) ;
//   - `/* … */` sur plusieurs lignes dans un bloc, seulement après une
//     espace, un début de ligne ou une ponctuation ouvrante (pas dans un
//     chemin ou un motif : `src/**/*.ts`, `**/*.md`) ; non fermé, il
//     s'arrête en fin de ligne ;
//   - `#…` seulement s'il est suivi d'une espace ou de la fin de ligne ET
//     en début de ligne (après espaces) ou précédé d'une espace
//     (`#include`, `#fff`, `a#b` ne le sont pas) ;
//   - `-- ` (SQL, Lua) seulement en début de ligne (après espaces) :
//     `git checkout -- f`, `x-- ` n'en sont pas.
// - Mots-clés : liste fermée de mots propres au code (les mots courants en
//   prose ou dans un journal — type, in, is, as, with, end, from, where… —
//   en sont exclus), mot entier ; en majuscules, seulement une courte liste
//   SQL (`SELECT`, `FROM`, `WHERE`…).
// - `inline` (code en ligne) : une seule ligne, ni `#` ni `--` ni `/*`
//   (`# titre`, `-- option`, `src/**/*.ts` y sont plus souvent du texte).
export type GenericTok = "kw" | "str" | "num" | "com";
export interface GenericToken {
  from: number;
  to: number;
  kind: GenericTok;
}

export const GENERIC_KEYWORDS: ReadonlySet<string> = new Set([
  "if", "else", "elif", "for", "foreach", "while", "return", "function", "func", "fn", "def",
  "class", "struct", "enum", "interface", "import", "export", "const", "let", "var", "new",
  "this", "self", "true", "false", "null", "nil", "None", "True", "False", "try", "catch", "except",
  "finally", "throw", "raise", "async", "await", "yield", "switch", "break", "continue", "public",
  "private", "protected", "static", "void", "int", "bool", "echo", "fi", "done", "lambda", "undefined",
]);

/** Mots-clés SQL reconnus en MAJUSCULES seulement. */
export const SQL_UPPER_KEYWORDS: ReadonlySet<string> = new Set([
  "SELECT", "FROM", "WHERE", "INSERT", "INTO", "VALUES", "UPDATE", "SET", "DELETE", "JOIN", "LEFT",
  "INNER", "ON", "GROUP", "ORDER", "BY", "HAVING", "LIMIT", "AND", "OR", "NOT", "NULL", "AS", "IN",
  "IS", "CREATE", "TABLE", "DROP", "ALTER", "DISTINCT", "UNION",
]);

const isIdent = (c: string) => /[\p{L}\p{N}_$]/u.test(c);
const isSpace = (c: string) => c === " " || c === "\t";

export function genericLex(text: string, opts: { inline?: boolean } = {}): GenericToken[] {
  const inline = !!opts.inline;
  const out: GenericToken[] = [];
  const n = text.length;
  let lineStart = true; // rien d'autre que des espaces depuis le début de la ligne
  let i = 0;
  const lineEnd = (p: number) => {
    const e = text.indexOf("\n", p);
    return e < 0 ? n : e;
  };
  while (i < n) {
    const c = text[i];
    if (c === "\n") {
      lineStart = true;
      i++;
      continue;
    }
    if (isSpace(c) || c === "\r") {
      i++;
      continue;
    }
    const prev = i > 0 ? text[i - 1] : "\n";
    const next = text[i + 1] ?? "";
    const afterSpace = prev === "\n" || isSpace(prev);
    // Commentaires.
    if (c === "/" && next === "/" && prev !== ":" && prev !== "/") {
      const e = lineEnd(i);
      out.push({ from: i, to: e, kind: "com" });
      i = e;
      continue;
    }
    if (!inline && c === "/" && next === "*" && (afterSpace || "([{,;=".includes(prev))) {
      const close = text.indexOf("*/", i + 2);
      const e = close < 0 ? lineEnd(i) : close + 2;
      out.push({ from: i, to: e, kind: "com" });
      i = e;
      lineStart = false;
      continue;
    }
    if (!inline && c === "#" && (lineStart || afterSpace) && (next === "" || next === "\n" || next === "\r" || isSpace(next))) {
      const e = lineEnd(i);
      out.push({ from: i, to: e, kind: "com" });
      i = e;
      continue;
    }
    if (!inline && c === "-" && next === "-" && lineStart && isSpace(text[i + 2] ?? "")) {
      const e = lineEnd(i);
      out.push({ from: i, to: e, kind: "com" });
      i = e;
      continue;
    }
    lineStart = false;
    // Chaînes.
    if (c === '"' || c === "`" || (c === "'" && !isIdent(prev))) {
      let j = i + 1;
      while (j < n && text[j] !== "\n") {
        if (text[j] === "\\") {
          j += text[j + 1] === "\n" ? 1 : 2;
          continue;
        }
        if (text[j] === c) {
          j++;
          break;
        }
        j++;
      }
      j = Math.min(j, n);
      out.push({ from: i, to: j, kind: "str" });
      i = j;
      continue;
    }
    // Identifiants et mots-clés (un nombre collé à un identifiant en fait partie).
    if (isIdent(c) && !/[0-9]/.test(c)) {
      let j = i + 1;
      while (j < n && isIdent(text[j])) j++;
      const word = text.slice(i, j);
      if (GENERIC_KEYWORDS.has(word) || SQL_UPPER_KEYWORDS.has(word)) {
        out.push({ from: i, to: j, kind: "kw" });
      }
      i = j;
      continue;
    }
    // `v1.23`, `obj.0` : la suite d'un identifiant pointé n'est pas un nombre.
    if (prev === "." && i > 1 && isIdent(text[i - 2]) && isIdent(c)) {
      let j = i + 1;
      while (j < n && isIdent(text[j])) j++;
      i = j;
      continue;
    }
    // Nombres.
    if (/[0-9]/.test(c) || (c === "." && /[0-9]/.test(next) && !isIdent(prev))) {
      const m = /^(?:0[xX][0-9a-fA-F_]+|0[bB][01_]+|(?:[0-9][0-9_]*)?(?:\.[0-9][0-9_]*)?(?:[eE][+-]?[0-9]+)?)/.exec(text.slice(i, i + 64));
      let j = i + (m && m[0].length ? m[0].length : 1);
      if (j < n && isIdent(text[j])) {
        // `1abc`, `3px` : pas un nombre, tout le mot est sauté.
        while (j < n && isIdent(text[j])) j++;
      } else {
        out.push({ from: i, to: j, kind: "num" });
      }
      i = j;
      continue;
    }
    i++;
  }
  return out;
}
