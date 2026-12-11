// Bulle de lien (mode « Richtext ») : quand le curseur est dans un lien
// `[texte](url)` ou un lien wiki `[[Cible|alias]]`, une petite bulle permet de
// modifier l'adresse (ou la cible), d'ouvrir le lien ou de le retirer — la
// syntaxe du lien restant cachée dans le texte.
import { syntaxTree } from "@codemirror/language";
import { EditorSelection, type EditorState, Facet, StateEffect, StateField, type TransactionSpec } from "@codemirror/state";
import { EditorView, type Tooltip, ViewPlugin, showTooltip } from "@codemirror/view";
import { type InlineEl, inlineElements } from "./inline";
import { decodeHrefPipes, encodeHrefPipes, inTableCell, unescapeWiki, wikiBar } from "./syntax";
import { tableSelection, trimInCell } from "./table/selection";

export interface LinkAt {
  kind: "link" | "wikilink";
  from: number;
  to: number;
  /** Adresse réelle (sans `<…>`, barres obliques devant `|` décodées : `decodeHrefPipes`) ou cible wiki (avec `#ancre`). */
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
  /** Lien Markdown dans une cellule de tableau GFM (règle d'échappement des `|`). */
  inCell?: boolean;
}

/** Lien (Markdown ou wiki) dont le texte contient la sélection principale, ou `null`. */
export function linkAt(state: EditorState): LinkAt | null {
  const r = state.selection.main;
  const el = inlineElements(state, r.from, r.to)
    .filter((e) => (e.kind === "link" || e.kind === "wikilink") && e.open[1] <= r.from && r.to <= e.close[0])
    .sort((x, y) => y.from - x.from)[0];
  return el ? linkOf(state, el) : null;
}

/** Lien qui commence exactement à `from` (indépendant de la sélection), ou `null`. */
export function linkStartingAt(state: EditorState, from: number): LinkAt | null {
  const el = inlineElements(state, from, from).find((e) => (e.kind === "link" || e.kind === "wikilink") && e.from === from);
  return el ? linkOf(state, el) : null;
}

function linkOf(state: EditorState, el: InlineEl): LinkAt | null {
  const doc = state.doc;
  const label = doc.sliceString(el.open[1], el.close[0]);
  if (el.kind === "wikilink") {
    const raw = doc.sliceString(el.from, el.to);
    // Dans une cellule de tableau, le `|` est échappé (`[[Cible\|alias]]`) : la cible s'arrête avant le `\`.
    const { bar, targetEnd } = wikiBar(raw);
    const alias = bar > 2 && bar < raw.length - 3;
    const target = raw.slice(2, alias ? targetEnd : raw.length - 2);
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
    // `[x](a\|b)` dans une cellule : adresse `a|b` (affichée, ouverte) ; `tFrom`/`tTo` : texte brut.
    const inCell = inTableCell(node);
    const target = decodeHrefPipes(angle ? raw.slice(1, -1) : raw, inCell);
    return { kind: "link", from: el.from, to: el.to, target, tFrom: url.from, tTo: url.to, angle, label, alias: false, inCell };
  }
  // `[texte]()` : marques `[`, `]`, `(`, `)`.
  if (marks.length >= 4 && doc.sliceString(marks[2].from, marks[2].to) === "(") {
    return { kind: "link", from: el.from, to: el.to, target: "", tFrom: marks[2].to, tTo: marks[2].to, angle: false, label, alias: false, inCell: inTableCell(node) };
  }
  return null;
}

/**
 * Nouvelle adresse (lien) ou cible (lien wiki) du lien sous le curseur.
 * Adresse avec espace ou parenthèse : écrite entre `<…>`. Lien wiki sans
 * alias : le texte affiché est gardé en alias. `null` : pas de lien, ou cible
 * wiki vide.
 */
export function setLinkTarget(state: EditorState, value: string, at?: number): TransactionSpec | null {
  const l = at === undefined ? linkAt(state) : linkStartingAt(state, at);
  if (!l) return null;
  const v = value.trim();
  let insert: string;
  if (l.kind === "wikilink") {
    // Barres obliques finales retirées : elles échapperaient le `|` ou les `]]` qui suivent.
    const t = v.replace(/[[\]|\n]/g, "").replace(/\\+$/, "");
    if (!t) return null;
    // Alias ajouté dans une cellule de tableau : `|` échappé (sinon il couperait la cellule).
    const bar = tableSelection(state, l.from, l.to).kind === "cell" ? "\\|" : "|";
    insert = l.alias || t === l.target ? t : `${t}${bar}${l.label}`;
  } else {
    // `v` est l'adresse réelle : barres obliques devant un `|` encodées (`encodeHrefPipes`), `|` échappé dans une cellule.
    const clean = encodeHrefPipes(v.replace(/[<>\n]/g, ""), !!l.inCell);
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
  let r = state.selection.main;
  if (!r.empty) {
    // Tableau modifiable : dans une cellule, sans ses espaces de bord ; sur
    // plusieurs cellules, ou tableau et texte : rien (marques dans deux blocs).
    const ts = tableSelection(state, r.from, r.to);
    const cell = ts.kind === "cell" ? trimInCell(state, r.from, r.to) : null;
    if (ts.kind === "table" || ts.kind === "mixed" || (ts.kind === "cell" && !cell)) return {};
    if (cell) r = EditorSelection.range(cell[0], cell[1]);
  }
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

/** Ouvre la bulle du lien sous le curseur en lui donnant le focus (création par `link()`). */
export const openLinkBubble = StateEffect.define<null>();
/** Éditeur (ou bulle) focalisé : la bulle n'est montrée que dans ce cas. */
const setBubbleShown = StateEffect.define<boolean>();

function bubble(l: LinkAt, focus: boolean): Tooltip {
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
      // Adresse appliquée une fois : Entrée, ou perte de focus du champ ; Échap annule.
      let done = false;
      const apply = () => {
        if (done || !view.dom.isConnected) return;
        done = true;
        if (input.value.trim() === l.target) return;
        const spec = setLinkTarget(view.state, input.value, l.from);
        if (spec) view.dispatch(spec);
      };
      input.addEventListener("keydown", (e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          apply();
          view.focus();
        } else if (e.key === "Escape") {
          e.preventDefault();
          done = true;
          view.focus();
        }
      });
      input.addEventListener("focus", () => (done = false));
      input.addEventListener("blur", apply);
      open.addEventListener("click", () => {
        const cur = linkStartingAt(view.state, l.from);
        const opener = view.state.facet(linkOpener);
        if (!cur || !opener) return;
        opener(cur.kind === "wikilink" ? unescapeWiki(view.state.sliceDoc(cur.from, cur.to)) : decodeHrefPipes(view.state.sliceDoc(cur.tFrom, cur.tTo), !!cur.inCell), cur.kind === "wikilink" ? "wiki" : "markdown");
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
          if (focus) input.focus();
        },
      };
    },
  };
}

// Clé sans la fin du lien : taper dans son texte ne recrée pas la bulle.
const key = (l: LinkAt | null) => (l ? `${l.kind}:${l.from}:${l.target}` : "");

interface BubbleState {
  key: string;
  link: LinkAt | null;
  tooltip: Tooltip | null;
  shown: boolean;
}

/**
 * Bulle affichée tant que le curseur est dans un lien et que l'éditeur (ou la
 * bulle) a le focus. Le champ ne prend le focus qu'à l'ouverture explicite
 * (`openLinkBubble`, par `MarkdownEditor.link()`).
 */
export const linkBubble = StateField.define<BubbleState>({
  create: (state) => {
    const l = linkAt(state);
    return { key: key(l), link: l, tooltip: l ? bubble(l, false) : null, shown: false };
  },
  update(value, tr) {
    let shown = value.shown;
    let focus = false;
    for (const e of tr.effects) {
      if (e.is(setBubbleShown)) shown = e.value;
      if (e.is(openLinkBubble)) focus = shown = true;
    }
    // Bulle remontrée : nouvel objet (le précédent a été détruit à son masquage).
    const reshown = shown && !value.shown;
    if (!tr.docChanged && !tr.selection && !focus) {
      if (shown === value.shown) return value;
      return { ...value, shown, tooltip: reshown && value.link ? bubble(value.link, false) : value.tooltip };
    }
    const l = linkAt(tr.state);
    const k = key(l);
    if (k === value.key && !focus && !reshown) return { ...value, link: l, shown };
    return { key: k, link: l, tooltip: l ? bubble(l, focus) : null, shown };
  },
  provide: (f) => showTooltip.from(f, (v) => (v.shown ? v.tooltip : null)),
});

/** Suit le focus de l'éditeur et de la bulle (qui est dans `view.dom`). */
export const linkBubbleFocus = ViewPlugin.fromClass(
  class {
    private timer = 0;
    // `focusin` peut partir pendant une mise à jour de la vue (son
    // `updateSelection` redonne le focus) : un dispatch à ce moment lèverait
    // « Calls to EditorView.update are not allowed while an update is in
    // progress ». Différé alors en microtâche (fin de la mise à jour) ; `sync`
    // relit l'état au moment d'agir : rien n'est perdu. Sinon immédiat.
    private readonly onIn = () => {
      // `updateState` (interne à CodeMirror) : 0 = au repos ; absent ⇒ immédiat.
      if ((this.view as unknown as { updateState?: number }).updateState) queueMicrotask(() => this.sync());
      else this.sync();
    };
    private readonly onOut = () => this.later();
    private later() {
      clearTimeout(this.timer);
      // Le focus passe peut-être de l'éditeur à la bulle : attendre qu'il soit posé.
      this.timer = window.setTimeout(() => this.sync(), 0);
    }
    constructor(readonly view: EditorView) {
      view.dom.addEventListener("focusin", this.onIn);
      view.dom.addEventListener("focusout", this.onOut);
      if (view.dom.contains(document.activeElement)) queueMicrotask(() => this.sync());
    }
    sync() {
      const v = this.view;
      if (!v.dom.isConnected) return;
      const inside = v.dom.contains(v.dom.ownerDocument.activeElement);
      if (v.state.field(linkBubble, false)?.shown !== inside) v.dispatch({ effects: setBubbleShown.of(inside) });
    }
    destroy() {
      clearTimeout(this.timer);
      this.view.dom.removeEventListener("focusin", this.onIn);
      this.view.dom.removeEventListener("focusout", this.onOut);
    }
  },
);


export const linkBubbleTheme = EditorView.baseTheme({
  ".cm-tooltip.cm-link-bubble": { border: "none", background: "var(--surface, #fff)" },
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
