// Bulle de lien (mode « Richtext ») : quand le curseur est dans un lien
// `[texte](url)` ou un lien wiki `[[Cible|alias]]`, une petite bulle permet de
// modifier l'adresse (ou la cible), d'ouvrir le lien ou de le retirer — la
// syntaxe du lien restant cachée dans le texte.
import { syntaxTree } from "@codemirror/language";
import { type EditorState, Facet, StateField, type TransactionSpec } from "@codemirror/state";
import { EditorView, type Tooltip, showTooltip } from "@codemirror/view";
import { inlineElements } from "./inline";

export interface LinkAt {
  kind: "link" | "wikilink";
  from: number;
  to: number;
  /** Adresse (sans `<…>`) ou cible wiki (avec `#ancre`). */
  target: string;
  /** Plage de l'adresse / de la cible dans le document (vide : `[texte]()`). */
  tFrom: number;
  tTo: number;
  /** Adresse écrite entre `<…>`. */
  angle: boolean;
  /** Texte affiché du lien. */
  label: string;
  /** Lien wiki avec alias (`[[Cible|alias]]`). */
  alias: boolean;
}

/** Lien (Markdown ou wiki) dont le texte contient la sélection principale, ou `null`. */
export function linkAt(state: EditorState): LinkAt | null {
  const r = state.selection.main;
  const el = inlineElements(state, r.from, r.to)
    .filter((e) => (e.kind === "link" || e.kind === "wikilink") && e.open[1] <= r.from && r.to <= e.close[0])
    .sort((x, y) => y.from - x.from)[0];
  if (!el) return null;
  const doc = state.doc;
  const label = doc.sliceString(el.open[1], el.close[0]);
  if (el.kind === "wikilink") {
    const raw = doc.sliceString(el.from, el.to);
    const bar = raw.indexOf("|");
    const alias = bar > 2 && bar < raw.length - 3;
    const target = raw.slice(2, alias ? bar : raw.length - 2);
    return { kind: "wikilink", from: el.from, to: el.to, target, tFrom: el.from + 2, tTo: el.from + 2 + target.length, angle: false, label, alias };
  }
  let node = syntaxTree(state).resolve(el.from, 1);
  while (node.name !== "Link" && node.parent) node = node.parent;
  if (node.name !== "Link") return null;
  const url = node.getChild("URL");
  const marks = node.getChildren("LinkMark");
  if (url) {
    const raw = doc.sliceString(url.from, url.to);
    const angle = raw.startsWith("<") && raw.endsWith(">");
    return { kind: "link", from: el.from, to: el.to, target: angle ? raw.slice(1, -1) : raw, tFrom: url.from, tTo: url.to, angle, label, alias: false };
  }
  // `[texte]()` : marques `[`, `]`, `(`, `)`.
  if (marks.length >= 4 && doc.sliceString(marks[2].from, marks[2].to) === "(") {
    return { kind: "link", from: el.from, to: el.to, target: "", tFrom: marks[2].to, tTo: marks[2].to, angle: false, label, alias: false };
  }
  return null;
}

/**
 * Nouvelle adresse (lien) ou cible (lien wiki) du lien sous le curseur.
 * Adresse avec espace ou parenthèse : écrite entre `<…>`. Lien wiki sans
 * alias : le texte affiché est gardé en alias. `null` : pas de lien, ou cible
 * wiki vide.
 */
export function setLinkTarget(state: EditorState, value: string): TransactionSpec | null {
  const l = linkAt(state);
  if (!l) return null;
  const v = value.trim();
  let insert: string;
  if (l.kind === "wikilink") {
    const t = v.replace(/[[\]|\n]/g, "");
    if (!t) return null;
    insert = l.alias || t === l.target ? t : `${t}|${l.label}`;
  } else {
    const clean = v.replace(/[<>\n]/g, "");
    insert = l.angle || /[\s()]/.test(clean) ? `<${clean}>` : clean;
  }
  const changes = state.changes({ from: l.tFrom, to: l.tTo, insert });
  return { changes, selection: state.selection.map(changes), userEvent: "input.link" };
}

/** Retire le lien sous le curseur, garde son texte. */
export function unlink(state: EditorState): TransactionSpec | null {
  const l = linkAt(state);
  if (!l) return null;
  const el = inlineElements(state, l.from, l.to).find((e) => e.from === l.from && e.to === l.to)!;
  const changes = state.changes([
    { from: el.open[0], to: el.open[1] },
    { from: el.close[0], to: el.close[1] },
  ]);
  return { changes, selection: state.selection.map(changes), userEvent: "delete.unlink" };
}

/**
 * Crée un lien Markdown : `[sélection]()` (sélection vide : `[lien]()`, texte
 * sélectionné) ; la bulle s'ouvre, champ d'adresse prêt à la saisie.
 */
export function insertLink(state: EditorState): TransactionSpec {
  const r = state.selection.main;
  const text = r.empty ? "lien" : state.sliceDoc(r.from, r.to);
  if (r.empty) {
    return { changes: { from: r.from, insert: `[${text}]()` }, selection: { anchor: r.from + 1, head: r.from + 1 + text.length }, userEvent: "input.link" };
  }
  return {
    changes: [
      { from: r.from, insert: "[" },
      { from: r.to, insert: "]()" },
    ],
    selection: { anchor: r.from + 1, head: r.to + 1 },
    userEvent: "input.link",
  };
}

/** Ouverture d'un lien depuis la bulle (réglée par `MarkdownEditor` : `onOpenLink`). */
export const linkOpener = Facet.define<(raw: string, kind: "wiki" | "markdown") => void, ((raw: string, kind: "wiki" | "markdown") => void) | null>({
  combine: (v) => v[0] ?? null,
});

function bubble(l: LinkAt): Tooltip {
  return {
    pos: l.from,
    above: false,
    create(view) {
      const dom = document.createElement("div");
      dom.className = "cm-link-bubble";
      dom.dataset.testid = "link-bubble";
      const input = document.createElement("input");
      input.className = "cm-link-input";
      input.type = "text";
      input.spellcheck = false;
      input.value = l.target;
      input.placeholder = l.kind === "wikilink" ? "Page liée" : "Adresse du lien";
      input.setAttribute("aria-label", input.placeholder);
      const button = (act: string, text: string, title: string) => {
        const b = document.createElement("button");
        b.type = "button";
        b.className = "cm-link-btn";
        b.dataset.act = act;
        b.textContent = text;
        b.title = title;
        // Garder le focus de l'éditeur (ou du champ) au clic.
        b.addEventListener("mousedown", (e) => e.preventDefault());
        return b;
      };
      const open = button("open", "Ouvrir", "Ouvrir le lien");
      const remove = button("unlink", "Retirer", "Retirer le lien (garder le texte)");
      const apply = () => {
        const spec = setLinkTarget(view.state, input.value);
        if (spec) view.dispatch(spec);
        view.focus();
      };
      input.addEventListener("keydown", (e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          apply();
        } else if (e.key === "Escape") {
          e.preventDefault();
          view.focus();
        }
      });
      open.addEventListener("click", () => {
        const cur = linkAt(view.state);
        const opener = view.state.facet(linkOpener);
        if (!cur || !opener) return;
        opener(cur.kind === "wikilink" ? view.state.sliceDoc(cur.from, cur.to) : view.state.sliceDoc(cur.tFrom, cur.tTo), cur.kind === "wikilink" ? "wiki" : "markdown");
      });
      remove.addEventListener("click", () => {
        const spec = unlink(view.state);
        if (spec) view.dispatch(spec);
        view.focus();
      });
      dom.append(input, open, remove);
      return {
        dom,
        mount() {
          if (!l.target) input.focus();
        },
      };
    },
  };
}

const key = (l: LinkAt | null) => (l ? `${l.kind}:${l.from}:${l.to}:${l.target}` : "");

/** Bulle affichée tant que le curseur est dans un lien. */
export const linkBubble = StateField.define<{ key: string; tooltip: Tooltip | null }>({
  create: (state) => {
    const l = linkAt(state);
    return { key: key(l), tooltip: l ? bubble(l) : null };
  },
  update(value, tr) {
    if (!tr.docChanged && !tr.selection) return value;
    const l = linkAt(tr.state);
    const k = key(l);
    if (k === value.key) return value;
    return { key: k, tooltip: l ? bubble(l) : null };
  },
  provide: (f) => showTooltip.from(f, (v) => v.tooltip),
});

export const linkBubbleTheme = EditorView.baseTheme({
  ".cm-tooltip:has(> .cm-link-bubble)": { border: "none", background: "transparent" },
  ".cm-link-bubble": {
    display: "flex",
    alignItems: "center",
    gap: "4px",
    padding: "4px",
    marginTop: "6px",
    borderRadius: "10px",
    background: "var(--surface, #fff)",
    boxShadow: "var(--shadow-pop, 0 12px 32px rgba(21,24,28,.18))",
    fontFamily: "var(--font, sans-serif)",
    fontSize: "13px",
  },
  ".cm-link-input": {
    width: "240px",
    padding: "5px 8px",
    border: "1px solid var(--border, #eef0f2)",
    borderRadius: "6px",
    background: "var(--soft, #f5f7f8)",
    color: "var(--text, #15181c)",
    font: "inherit",
    outline: "none",
  },
  ".cm-link-input:focus": { borderColor: "var(--accent, #0f7c80)" },
  ".cm-link-btn": {
    padding: "5px 8px",
    border: "none",
    borderRadius: "6px",
    background: "transparent",
    color: "var(--text-2, #3a4048)",
    font: "inherit",
    cursor: "pointer",
  },
  ".cm-link-btn:hover": { background: "var(--hover, #f1f3f5)" },
});
