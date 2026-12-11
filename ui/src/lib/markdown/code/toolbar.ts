// Barre du bloc de code (1.3.0, lots 4 et 7, plan §3.7 ; décisions D2, D3,
// D4, D9, D13) :
// pilule au-dessus du bloc ``` où se trouve la sélection, comme la barre du
// tableau (table/toolbar.ts), en mode riche seulement (extension ajoutée par
// `modeExt("rich")`), éditeur (ou barre) focalisé.
// - Jamais pour un bloc indenté ni un bloc Mermaid (`fenceAt` rend `null`).
// - De gauche à droite :
//   1. sélecteur de langage : bouton (nom du langage, « Texte brut », ou le
//      mot inconnu tel qu'écrit) qui ouvre un panneau : champ de filtre
//      (combobox) + liste (listbox), filtre sur le nom, l'id et les alias,
//      sans casse ni accents ; ↑/↓, Entrée choisit, Échap ferme et rend le
//      focus au bouton. Le choix écrit la forme longue (`setFenceLanguage`,
//      une transaction, un Ctrl+Z) ; le langage déjà en place n'est pas
//      réécrit (alias conservé). Désactivé en lecture seule ;
//   2. copier (D3 : seulement ici) : le contenu sans clôtures ni
//      indentation ; coche 1,5 s et « Copié » annoncé (`aria-live`) ; échec :
//      `onToast` de l'hôte, sinon `console.warn`. Permis en lecture seule ;
//   3. Exécuter (lot 7) : visible seulement si l'hôte fournit `onRunCode`,
//      hors lecture seule, pour un langage exécutable (`lang.run`). N'agit
//      que sur un geste réel (`isTrustedEvent` : clic, ou Entrée / Espace sur
//      le bouton) ; aucun raccourci, aucune confirmation (D13), sauf au
//      premier lancement d'un bloc écrit par l'assistant (relecture R1b :
//      `confirmAiRun`, provenance dans `runGuard.ts`). Le code est
//      lu dans l'état de l'éditeur au moment du clic. Grisé
//      (`aria-disabled`, reste focalisable) pendant `RUN_GUARD_MS` après une
//      modification externe du bloc (`runGuard.ts`, D9) et `RUN_COOLDOWN_MS`
//      après un lancement (anti double-clic, par éditeur) ; réactivé à
//      l'échéance par un minuteur. Caché aussi pour un bloc que Rust ne
//      reconnaîtrait pas (citation, tabulation : `runnable.ts`). Clic ignoré
//      `RUN_ARM_MS` après l'apparition ou le déplacement de la barre ;
//      Entrée / Espace maintenus ne relancent pas, et après un lancement au
//      clavier le focus revient au texte.
// - Clavier : on atteint la barre par Échap puis Tab depuis l'éditeur ;
//   ↑/↓ sur le bouton de langage ouvrent le panneau ; ←/→, Début/Fin
//   d'un bouton à l'autre (un seul dans l'ordre de tabulation), Entrée /
//   Espace agissent, Échap rend le focus au texte.
// - `mousedown` bloqué sur la barre (sauf dans le champ de filtre) : focus et
//   sélection de l'éditeur restent en place.
// - Les rappels de l'hôte (options de l'éditeur) sont lus au moment de
//   l'action par un accesseur, jamais capturés à la création.
import { syntaxTree } from "@codemirror/language";
import { type EditorState, type Extension, Facet, StateEffect, StateField, Transaction } from "@codemirror/state";
import { EditorView, type Rect, type Tooltip, type TooltipView, ViewPlugin, type ViewUpdate, showTooltip, tooltips } from "@codemirror/view";
import { lineEl } from "../table/handles";
import { pageSpace, toolbarAnchor } from "../table/toolbar";
import { type CodeFence, fenceAt, fenceCode, setFenceLanguage } from "./fence";
import { CODE_LANGS, type RunLanguage } from "./languages";
import { clearAiCode, isAiCode, isTrustedEvent, runBlockedUntil } from "./runGuard";
import { runnableFence } from "./runnable";

/** Rappels de l'hôte (options de l'éditeur), lus à chaque action. */
export interface CodeToolbarHost {
  /** Message court (copie impossible…). */
  onToast?: (msg: string) => void;
  /** Bouton Exécuter ; absent : bouton caché. */
  onRunCode?: (req: { language: RunLanguage; code: string }) => void;
}

const hostFacet = Facet.define<() => CodeToolbarHost, (() => CodeToolbarHost) | null>({
  combine: (v) => v[0] ?? null,
});

/** Durée de la coche après une copie réussie (ms). */
export const COPIED_MS = 1500;
/** Exécuter reste grisé ce temps (ms) après un lancement (anti double-clic). */
export const RUN_COOLDOWN_MS = 1000;
/**
 * Clic sur Exécuter ignoré ce temps (ms) après l'apparition ou le
 * déplacement de la barre : un clic destiné au texte ne tombe pas sur un
 * bouton apparu sous le pointeur.
 */
export const RUN_ARM_MS = 400;
/** Dernier lancement par éditeur : survit à la barre recréée (focus perdu puis repris). */
const lastRun = new WeakMap<EditorView, number>();
/** Info-bulle du bouton grisé après une modification externe. */
export const RUN_GUARD_TITLE = "Bloc modifié à l'instant hors de l'éditeur";
/** Écart (px) entre la barre et la ligne d'ancrage (comme le tableau). */
const GAP = 6;

/** Bloc ``` qui contient toute la sélection principale, ou `null`. */
export function codeTarget(state: EditorState): CodeFence | null {
  const { from, to, head } = state.selection.main;
  // Curseur dans l'indentation (ou le préfixe `>`) d'une ligne : le bloc est
  // cherché au premier caractère utile, et la barre reste si la sélection
  // commence dans la ligne d'ouverture (bloc dans une liste, une citation).
  const line = state.doc.lineAt(head);
  const lead = /^[ \t>]*/.exec(line.text)![0].length;
  const f = fenceAt(state, Math.max(head, line.from + lead));
  return f && from >= f.openLine.from && to <= f.to ? f : null;
}

// ------------------------------------------------------------- sélecteur

interface PickEntry {
  id: string | null;
  label: string;
  keys: string[];
}

const norm = (s: string) => s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();

const ENTRIES: PickEntry[] = [
  { id: null, label: "Texte brut", keys: ["texte brut", "aucun", "plain", "text"] },
  ...CODE_LANGS.map((l) => ({ id: l.id, label: l.label, keys: [l.label, l.id, ...l.aliases].map(norm) })),
];

/** Entrées du sélecteur qui correspondent au filtre (nom, id, alias ; sans casse ni accents). */
export function filterLanguages(query: string): PickEntry[] {
  const q = norm(query.trim());
  return q ? ENTRIES.filter((e) => e.keys.some((k) => k.includes(q))) : ENTRIES;
}

// ---------------------------------------------------------------- icônes

const SVG_NS = "http://www.w3.org/2000/svg";
const ICON = {
  chevron: '<path d="M4.5 6.5L8 10l3.5-3.5"/>',
  copy: '<rect x="5.5" y="5.5" width="8" height="8" rx="1.5"/><path d="M10.5 3.5v-.5a1 1 0 0 0-1-1h-6a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h.5"/>',
  check: '<path d="M3 8.5l3.2 3.2L13 4.8"/>',
  run: '<path d="M5 3.5v9l7-4.5z"/>',
};

function iconEl(markup: string): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("width", "16");
  svg.setAttribute("height", "16");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.5");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  svg.innerHTML = markup; // constantes du module
  return svg;
}

/** Nom affiché du langage du bloc. */
export function fenceLabel(state: EditorState, f: CodeFence): string {
  if (f.lang) return f.lang.label;
  if (f.langWord) return state.doc.sliceString(f.langWord.from, f.langWord.to);
  return "Texte brut";
}

let uid = 0;

function createToolbar(view: EditorView): TooltipView {
  const id = `cm-code-tb-${++uid}`;
  const dom = document.createElement("div");
  dom.className = "cm-code-toolbar";
  dom.dataset.testid = "code-toolbar";
  dom.setAttribute("role", "toolbar");
  dom.setAttribute("aria-label", "Bloc de code");
  dom.setAttribute("aria-orientation", "horizontal");
  dom.addEventListener("mousedown", (e) => {
    if (e.target !== input) e.preventDefault();
  });

  const button = (act: string, label: string, cls = "") => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = `cm-code-toolbar-btn ${cls}`.trim();
    b.dataset.act = act;
    b.setAttribute("aria-label", label);
    b.title = label;
    b.tabIndex = -1;
    return b;
  };

  // 1. Sélecteur de langage.
  const langBtn = button("lang", "Langage du bloc", "cm-code-toolbar-lang");
  langBtn.setAttribute("aria-haspopup", "listbox");
  langBtn.setAttribute("aria-expanded", "false");
  langBtn.setAttribute("aria-controls", `${id}-list`);
  const langText = document.createElement("span");
  langText.className = "cm-code-toolbar-langname";
  langBtn.append(langText, iconEl(ICON.chevron));

  const sep = document.createElement("span");
  sep.className = "cm-table-toolbar-sep";
  sep.setAttribute("aria-hidden", "true");

  // 2. Copier.
  const copyBtn = button("copy", "Copier le code");
  const copyIcon = iconEl(ICON.copy);
  const checkIcon = iconEl(ICON.check);
  checkIcon.style.display = "none";
  copyBtn.append(copyIcon, checkIcon);

  // 3. Exécuter (caché tant que `refresh` ne l'a pas montré).
  const runBtn = button("run", "Exécuter dans un terminal", "cm-code-toolbar-run");
  runBtn.hidden = true;
  runBtn.append(iconEl(ICON.run));

  const live = document.createElement("span");
  live.className = "cm-code-toolbar-live";
  live.setAttribute("aria-live", "polite");

  // Panneau du sélecteur.
  const picker = document.createElement("div");
  picker.className = "cm-code-picker";
  picker.hidden = true;
  const input = document.createElement("input");
  input.type = "text";
  input.className = "cm-code-picker-input";
  input.placeholder = "Langage…";
  input.spellcheck = false;
  input.autocomplete = "off";
  input.setAttribute("role", "combobox");
  input.setAttribute("aria-label", "Filtrer les langages");
  input.setAttribute("aria-autocomplete", "list");
  input.setAttribute("aria-expanded", "false");
  input.setAttribute("aria-controls", `${id}-list`);
  const list = document.createElement("ul");
  list.className = "cm-code-picker-list";
  list.id = `${id}-list`;
  list.setAttribute("role", "listbox");
  list.setAttribute("aria-label", "Langages");
  picker.append(input, list);

  dom.append(langBtn, sep, copyBtn, runBtn, live, picker);
  const buttons = [langBtn, copyBtn, runBtn];

  // --- sélecteur
  let shown: PickEntry[] = [];
  let active = 0;
  const renderList = () => {
    shown = filterLanguages(input.value);
    active = Math.min(active, Math.max(0, shown.length - 1));
    const current = codeTarget(view.state)?.lang?.id ?? null;
    list.replaceChildren(
      ...shown.map((e, i) => {
        const li = document.createElement("li");
        li.id = `${id}-opt-${i}`;
        li.className = "cm-code-picker-opt";
        li.setAttribute("role", "option");
        li.setAttribute("aria-selected", String(i === active));
        li.dataset.lang = e.id ?? "";
        li.textContent = e.label; // constantes du registre
        if (e.id === current) li.classList.add("cm-code-picker-current");
        li.addEventListener("mousedown", (ev) => ev.preventDefault());
        li.addEventListener("click", () => choose(e.id, false));
        return li;
      }),
    );
    if (shown.length) input.setAttribute("aria-activedescendant", `${id}-opt-${active}`);
    else input.removeAttribute("aria-activedescendant");
  };
  const setActive = (i: number) => {
    if (!shown.length) return;
    active = (i + shown.length) % shown.length;
    list.querySelectorAll<HTMLElement>(".cm-code-picker-opt").forEach((li, k) => li.setAttribute("aria-selected", String(k === active)));
    input.setAttribute("aria-activedescendant", `${id}-opt-${active}`);
    list.children[active]?.scrollIntoView?.({ block: "nearest" });
  };
  const isOpen = () => !picker.hidden;
  const openPicker = () => {
    const f = codeTarget(view.state);
    if (!f || view.state.readOnly) return;
    input.value = "";
    active = Math.max(0, ENTRIES.findIndex((e) => e.id === (f.lang?.id ?? null)));
    renderList();
    picker.hidden = false;
    langBtn.setAttribute("aria-expanded", "true");
    input.setAttribute("aria-expanded", "true");
    input.focus();
  };
  /** Ferme le panneau ; `focus` : où rendre le focus (rien : il reste où il est). */
  const closePicker = (focus?: "button" | "editor") => {
    if (!isOpen()) return;
    picker.hidden = true;
    langBtn.setAttribute("aria-expanded", "false");
    input.setAttribute("aria-expanded", "false");
    if (focus === "button") langBtn.focus();
    else if (focus === "editor") view.focus();
  };
  const choose = (lang: string | null, fromKeyboard: boolean) => {
    const f = codeTarget(view.state);
    if (f && !view.state.readOnly) {
      const spec = setFenceLanguage(view.state, f, lang);
      if (spec) view.dispatch(spec);
    }
    closePicker(fromKeyboard ? "button" : "editor");
  };
  langBtn.addEventListener("click", () => (isOpen() ? closePicker("button") : openPicker()));
  input.addEventListener("input", () => {
    active = 0;
    renderList();
  });
  input.addEventListener("keydown", (e) => {
    e.stopPropagation(); // pas la navigation de la barre
    if (e.isComposing || e.keyCode === 229) return; // composition IME : Entrée valide le mot, pas un langage
    if (e.key === "ArrowDown") setActive(active + 1);
    else if (e.key === "ArrowUp") setActive(active - 1);
    else if (e.key === "Home" && e.ctrlKey) setActive(0);
    else if (e.key === "End" && e.ctrlKey) setActive(shown.length - 1);
    else if (e.key === "Enter") {
      if (shown[active]) choose(shown[active].id, true);
    } else if (e.key === "Escape") closePicker("button");
    else return;
    e.preventDefault();
  });
  // Focus parti hors de la barre : panneau fermé. Sans destination
  // (`relatedTarget` nul : fenêtre quittée par Alt+Tab, clic sur une zone non
  // focalisable), décidé au tour suivant : si le focus est resté dans la
  // barre (fenêtre seulement mise en arrière-plan), le panneau reste ouvert.
  let blurTimer: ReturnType<typeof setTimeout> | undefined;
  dom.addEventListener("focusout", (e) => {
    const to = e.relatedTarget as Node | null;
    if (!isOpen() || (to && dom.contains(to))) return;
    if (to) return closePicker();
    clearTimeout(blurTimer);
    blurTimer = setTimeout(() => {
      if (isOpen() && !dom.contains(dom.ownerDocument.activeElement)) closePicker();
    }, 0);
  });

  // --- copier
  let copiedTimer: ReturnType<typeof setTimeout> | undefined;
  let destroyed = false;
  const showCopied = (on: boolean) => {
    copyIcon.style.display = on ? "none" : "";
    checkIcon.style.display = on ? "" : "none";
    copyBtn.classList.toggle("cm-code-toolbar-done", on);
    live.textContent = on ? "Copié" : "";
  };
  copyBtn.addEventListener("click", () => {
    const fromKeyboard = dom.contains(document.activeElement);
    const f = codeTarget(view.state);
    if (!fromKeyboard && !view.hasFocus) view.focus();
    if (!f) return;
    const text = fenceCode(view.state, f);
    const fail = (err: unknown) => {
      const toast = view.state.facet(hostFacet)?.().onToast;
      if (toast) toast("Copie impossible");
      else console.warn("Copie du bloc de code impossible", err);
    };
    let p: Promise<void>;
    try {
      p = navigator.clipboard.writeText(text);
    } catch (err) {
      fail(err);
      return;
    }
    p.then(
      () => {
        if (destroyed) return; // barre détruite pendant l'écriture : rien à montrer
        clearTimeout(copiedTimer);
        showCopied(true);
        copiedTimer = setTimeout(() => showCopied(false), COPIED_MS);
      },
      fail,
    );
  });

  // --- exécuter
  let runTimer: ReturnType<typeof setTimeout> | undefined;
  /** Lancement possible maintenant : bloc exécutable, hôte prêt, pas de lecture seule. */
  const runTarget = (state: EditorState) => {
    const f = codeTarget(state);
    const run = state.facet(hostFacet)?.().onRunCode;
    return f?.lang?.run && run && !state.readOnly && runnableFence(state, f) ? { f, language: f.lang.run, run } : null;
  };
  const refreshRun = (state: EditorState) => {
    clearTimeout(runTimer);
    const t = runTarget(state);
    runBtn.hidden = !t;
    if (!t) return;
    const now = Date.now();
    const guard = runBlockedUntil(state, t.f);
    const until = Math.max(guard, (lastRun.get(view) ?? 0) + RUN_COOLDOWN_MS);
    const off = until > now;
    const label = `Exécuter dans un terminal (${t.f.lang!.label})`;
    runBtn.setAttribute("aria-label", label);
    runBtn.title = guard > now ? RUN_GUARD_TITLE : label;
    if (off) runBtn.setAttribute("aria-disabled", "true");
    else runBtn.removeAttribute("aria-disabled");
    if (off) runTimer = setTimeout(() => refreshRun(view.state), until - now);
  };
  /** Heure d'apparition (ou de déplacement) de la barre : voir `RUN_ARM_MS`. */
  let armedAt = Date.now();
  const isActivation = (k: string) => k === "Enter" || k === " ";
  // Entrée / Espace maintenus : la répétition ne relance rien.
  runBtn.addEventListener("keydown", (e) => {
    if (e.repeat && isActivation(e.key)) e.preventDefault();
  });
  // Après un lancement au clavier, le focus revient au texte ; la touche
  // encore maintenue n'y écrit rien (répétitions avalées jusqu'au relâché).
  let stopSwallow: (() => void) | null = null;
  const swallowRepeats = () => {
    stopSwallow?.();
    const swallow = (ev: KeyboardEvent) => {
      if (ev.repeat && isActivation(ev.key)) {
        ev.preventDefault();
        ev.stopPropagation();
      }
    };
    const up = (ev: KeyboardEvent) => {
      if (isActivation(ev.key)) stopSwallow?.();
    };
    view.dom.addEventListener("keydown", swallow, true);
    view.dom.addEventListener("keyup", up, true);
    stopSwallow = () => {
      view.dom.removeEventListener("keydown", swallow, true);
      view.dom.removeEventListener("keyup", up, true);
      stopSwallow = null;
    };
  };
  runBtn.addEventListener("click", (e) => {
    if (!isTrustedEvent(e)) return; // geste réel seulement (§7.1)
    const fromKeyboard = dom.contains(document.activeElement);
    if (!fromKeyboard && !view.hasFocus) view.focus();
    const state = view.state;
    const t = runTarget(state);
    if (!t || runBtn.hidden) return;
    const now = Date.now();
    if (now - armedAt < RUN_ARM_MS) return;
    if (now < runBlockedUntil(state, t.f) || now < (lastRun.get(view) ?? 0) + RUN_COOLDOWN_MS) return;
    lastRun.set(view, now);
    refreshRun(state);
    const code = fenceCode(state, t.f);
    // Bloc écrit par l'assistant (relecture R1b) : le premier lancement
    // demande une confirmation qui montre le code ; accepté, le bloc n'est
    // plus marqué. Lancé seulement si le code n'a pas changé entre-temps.
    if (isAiCode(state, t.f)) {
      // Le bloc est suivi (positions recalées) pendant la confirmation : le
      // code lancé est celui du bloc confirmé, au même endroit, même langage,
      // même texte. La barre peut être détruite entre-temps (focus parti dans
      // le dialogue) : rien n'est lu sur elle.
      const language = t.language;
      view.dispatch({ effects: setPendingRun.of({ from: t.f.from, to: t.f.to }), annotations: Transaction.addToHistory.of(false) });
      const signal = viewSignal(view);
      void confirmAiRun(t.f.lang!.label, code, signal).then((ok) => {
        const alive = !signal.aborted && view.dom.isConnected;
        const p = alive ? (view.state.field(pendingRunField, false) ?? null) : null;
        if (alive && p) view.dispatch({ effects: setPendingRun.of(null), annotations: Transaction.addToHistory.of(false) });
        if (!alive) return;
        const s2 = view.state;
        const f2 = ok && p ? fenceAt(s2, p.from) : null;
        const run2 = s2.facet(hostFacet)?.().onRunCode;
        if (
          !f2 ||
          !p ||
          !run2 ||
          s2.readOnly ||
          f2.from !== p.from ||
          f2.to !== p.to ||
          f2.lang?.run !== language ||
          !runnableFence(s2, f2) ||
          fenceCode(s2, f2) !== code
        ) {
          view.focus();
          return;
        }
        view.dispatch({ effects: clearAiCode.of({ from: f2.from, to: f2.to }), annotations: Transaction.addToHistory.of(false) });
        lastRun.set(view, Date.now());
        if (!destroyed) refreshRun(view.state);
        // Entrée / Espace encore maintenus après la confirmation au clavier : rien d'écrit dans le texte.
        if (fromKeyboard) swallowRepeats();
        view.focus();
        run2({ language, code });
      });
      return;
    }
    if (fromKeyboard) {
      swallowRepeats();
      view.focus();
    }
    t.run({ language: t.language, code });
  });

  // --- clavier de la barre
  let current = 0;
  const usable = () => buttons.filter((b) => !b.hidden && !b.disabled);
  const setCurrent = (b: HTMLButtonElement | undefined, focus: boolean) => {
    if (!b) return;
    current = buttons.indexOf(b);
    buttons.forEach((x) => (x.tabIndex = x === b ? 0 : -1));
    if (focus) b.focus();
  };
  dom.addEventListener("keydown", (e) => {
    if ((e.key === "ArrowDown" || e.key === "ArrowUp") && e.target === langBtn && !langBtn.disabled) {
      e.preventDefault();
      if (!isOpen()) openPicker();
      return;
    }
    const l = usable();
    const i = l.indexOf(document.activeElement as HTMLButtonElement);
    let next: HTMLButtonElement | undefined;
    if (e.key === "ArrowRight") next = l[(i + 1) % l.length];
    else if (e.key === "ArrowLeft") next = l[(i - 1 + l.length) % l.length];
    else if (e.key === "Home") next = l[0];
    else if (e.key === "End") next = l[l.length - 1];
    else if (e.key === "Escape") {
      e.preventDefault();
      view.focus();
      return;
    } else return;
    e.preventDefault();
    setCurrent(next, true);
  });
  dom.addEventListener("focusin", (e) => {
    if (e.target instanceof HTMLButtonElement) setCurrent(e.target, false);
  });

  let lastFrom = -1;
  const refresh = (state: EditorState) => {
    const f = state.field(codeToolbarField, false)?.target;
    if (!f) return;
    if (f.from !== lastFrom) {
      if (lastFrom >= 0) closePicker();
      lastFrom = f.from;
      armedAt = Date.now();
    }
    const label = fenceLabel(state, f);
    langText.textContent = label;
    const ro = state.readOnly;
    langBtn.disabled = ro;
    langBtn.title = ro ? "Lecture seule : langage non modifiable" : "Changer le langage du bloc";
    langBtn.setAttribute("aria-label", `Langage : ${label}`);
    if (ro) closePicker();
    else if (isOpen()) renderList();
    refreshRun(state);
    const cur = buttons[current];
    if (!cur || cur.disabled || cur.hidden) setCurrent(usable()[0], false);
    else setCurrent(cur, false);
  };
  refresh(view.state);

  return {
    dom,
    offset: { x: 0, y: GAP },
    resize: false,
    getCoords(pos: number) {
      const head = view.state.selection.main.head;
      const rowFrom = view.state.doc.lineAt(head).from;
      return (toolbarAnchor(lineRect(view, pos), lineRect(view, rowFrom) ?? safeCoords(view, head), pageSpace(view), dom.offsetHeight || 42) ??
        safeCoords(view, pos) ??
        null) as Rect; // `null` : masquée (CodeMirror le prévoit)
    },
    update(u: ViewUpdate) {
      if (u.docChanged || u.selectionSet || u.transactions.some((tr) => tr.reconfigured) || u.startState.field(codeToolbarField, false) !== u.state.field(codeToolbarField, false)) {
        refresh(u.state);
      }
    },
    destroy() {
      destroyed = true;
      clearTimeout(copiedTimer);
      clearTimeout(runTimer);
      clearTimeout(blurTimer);
      stopSwallow?.();
    },
  };
}

function lineRect(view: EditorView, pos: number): Rect | null {
  const el = lineEl(view, pos);
  if (!el) return null;
  const r = el.getBoundingClientRect();
  return r.width || r.height ? { left: r.left, right: r.right, top: r.top, bottom: r.bottom } : null;
}

function safeCoords(view: EditorView, pos: number): Rect | null {
  try {
    return view.coordsAtPos(pos);
  } catch {
    return null;
  }
}

// ----------------------------------------------------------------- état

const setShown = StateEffect.define<boolean>();

interface CodeToolbarState {
  target: CodeFence | null;
  tooltip: Tooltip | null;
  shown: boolean;
}

const tooltipFor = (f: CodeFence | null): Tooltip | null => (f ? { pos: f.openLine.from, above: true, create: createToolbar } : null);

/** Barre au-dessus du bloc ``` sous la sélection (voir l'en-tête du module). */
export const codeToolbarField = StateField.define<CodeToolbarState>({
  create: () => ({ target: null, tooltip: null, shown: false }),
  update(value, tr) {
    let shown = value.shown;
    for (const e of tr.effects) if (e.is(setShown)) shown = e.value;
    if (!shown) return value.shown || value.target ? { target: null, tooltip: null, shown } : value;
    const reparse = syntaxTree(tr.startState) !== syntaxTree(tr.state);
    const ro = tr.startState.readOnly !== tr.state.readOnly;
    if (value.shown && !tr.docChanged && !tr.selection && !reparse && !ro && !tr.reconfigured) return value;
    const target = codeTarget(tr.state);
    const same = !!target && !!value.target && target.openLine.from === value.target.openLine.from && !!value.tooltip;
    return { target, tooltip: same ? value.tooltip : tooltipFor(target), shown };
  },
  provide: (f) => showTooltip.from(f, (v) => (v.shown ? v.tooltip : null)),
});

/** Suit le focus de l'éditeur et de la barre (qui est dans `view.dom`), comme la barre du tableau. */
const codeToolbarFocus = ViewPlugin.fromClass(
  class {
    private timer = 0;
    private destroyed = false;
    private readonly onIn = () => {
      if ((this.view as unknown as { updateState?: number }).updateState) queueMicrotask(() => this.sync());
      else this.sync();
    };
    private readonly onOut = () => {
      clearTimeout(this.timer);
      this.timer = window.setTimeout(() => this.sync(), 0);
    };
    constructor(readonly view: EditorView) {
      view.dom.addEventListener("focusin", this.onIn);
      view.dom.addEventListener("focusout", this.onOut);
      queueMicrotask(() => this.sync());
    }
    sync() {
      const v = this.view;
      if (this.destroyed || !v.dom.isConnected) return;
      const inside = v.dom.contains(v.dom.ownerDocument.activeElement);
      const f = v.state.field(codeToolbarField, false);
      if (f && f.shown !== inside) v.dispatch({ effects: setShown.of(inside) });
    }
    destroy() {
      this.destroyed = true;
      clearTimeout(this.timer);
      this.view.dom.removeEventListener("focusin", this.onIn);
      this.view.dom.removeEventListener("focusout", this.onOut);
    }
  },
);

/** Barre du bloc de code (mode riche) ; `host` : options courantes de l'éditeur. */
/** Bloc en attente de confirmation (code de l'assistant), recalé à chaque modification. */
const setPendingRun = StateEffect.define<{ from: number; to: number } | null>();
const pendingRunField = StateField.define<{ from: number; to: number } | null>({
  create: () => null,
  update(v, tr) {
    for (const e of tr.effects) if (e.is(setPendingRun)) return e.value;
    if (!v || !tr.docChanged) return v;
    const from = tr.changes.mapPos(v.from, 1);
    const to = tr.changes.mapPos(v.to, -1);
    return to > from ? { from, to } : null;
  },
});

/** Signal coupé à la destruction de la vue : la confirmation ouverte se ferme (Annuler). */
const viewAborts = new WeakMap<EditorView, AbortController>();
function viewSignal(view: EditorView): AbortSignal {
  let c = viewAborts.get(view);
  if (!c) viewAborts.set(view, (c = new AbortController()));
  return c.signal;
}
const viewLife = ViewPlugin.fromClass(
  class {
    constructor(readonly view: EditorView) {}
    destroy() {
      viewAborts.get(this.view)?.abort();
      viewAborts.delete(this.view);
    }
  },
);

/** Texte de la confirmation d'un code écrit par l'assistant. */
export const AI_RUN_MESSAGE = "Ce code a été écrit par l'assistant. Vérifiez-le avant de l'exécuter.";

/**
 * Confirmation avant le premier lancement d'un bloc écrit par l'assistant :
 * message, code (texte seul), Exécuter / Annuler. Annuler a le focus ; Échap
 * et clic hors du dialogue annulent ; Exécuter n'agit que sur un geste réel.
 */
export function confirmAiRun(langLabel: string, code: string, signal?: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve(false);
    const back = document.createElement("div");
    back.className = "cm-ai-run-confirm-back";
    back.dataset.testid = "ai-run-confirm";
    const box = document.createElement("div");
    box.className = "cm-ai-run-confirm";
    box.setAttribute("role", "alertdialog");
    box.setAttribute("aria-modal", "true");
    box.setAttribute("aria-labelledby", "cm-ai-run-confirm-msg");
    const msg = document.createElement("p");
    msg.id = "cm-ai-run-confirm-msg";
    msg.textContent = AI_RUN_MESSAGE;
    const lang = document.createElement("div");
    lang.className = "lang";
    lang.textContent = langLabel;
    const pre = document.createElement("pre");
    pre.textContent = code;
    pre.tabIndex = 0;
    pre.setAttribute("aria-label", "Code à exécuter");
    const bar = document.createElement("div");
    bar.className = "bar";
    const cancel = document.createElement("button");
    cancel.type = "button";
    cancel.textContent = "Annuler";
    cancel.dataset.testid = "ai-run-cancel";
    const ok = document.createElement("button");
    ok.type = "button";
    ok.className = "on";
    ok.textContent = "Exécuter";
    ok.dataset.testid = "ai-run-ok";
    bar.append(cancel, ok);
    // Focus toujours visible dans le dialogue (Annuler le reçoit à l'ouverture, même après
    // un clic : :focus-visible ne s'y afficherait pas).
    const focusCss = document.createElement("style");
    focusCss.textContent =
      ".cm-ai-run-confirm button:focus,.cm-ai-run-confirm pre:focus{outline:2px solid var(--accent,#0f7c80);outline-offset:1px}";
    box.append(focusCss, msg, lang, pre, bar);
    back.append(box);
    // Hors de l'éditeur (body) : styles posés ici, sur les jetons de l'app.
    back.style.cssText = "position:fixed;inset:0;z-index:2000;display:grid;place-items:center;background:rgba(0,0,0,.28)";
    box.style.cssText =
      "width:min(560px,calc(100vw - 32px));max-height:calc(100vh - 64px);display:flex;flex-direction:column;gap:10px;padding:16px;border-radius:12px;background:var(--surface,#fff);color:var(--text,#222);box-shadow:var(--shadow-pop,0 12px 32px rgba(0,0,0,.25));font:13.5px/1.4 var(--font-ui,system-ui,sans-serif)";
    msg.style.cssText = "margin:0;font-weight:600";
    lang.style.cssText = "font-size:12px;color:var(--muted,#777)";
    pre.style.cssText =
      "margin:0;padding:10px 12px;border-radius:8px;background:var(--surface-2,#f4f4f4);overflow:auto;max-height:50vh;font:12.5px/1.5 var(--font-mono,ui-monospace,monospace);white-space:pre";
    bar.style.cssText = "display:flex;justify-content:flex-end;gap:8px";
    for (const b of [cancel, ok])
      b.style.cssText =
        "min-height:30px;padding:0 12px;border-radius:7px;border:1px solid var(--border,rgba(0,0,0,.15));background:var(--surface,#fff);color:inherit;font:inherit;cursor:pointer";
    ok.style.background = "var(--accent,#2b6cb0)";
    // Texte de l'action principale sur l'accent : --primary-text (sombre en thème sombre,
    // 7,64:1 ; le blanc n'y donnait que 2,33:1).
    ok.style.color = "var(--primary-text, #fff)";
    ok.style.borderColor = "transparent";
    let done = false;
    const close = (v: boolean) => {
      if (done) return;
      done = true;
      document.removeEventListener("keydown", onKey, true);
      signal?.removeEventListener("abort", onAbort);
      back.remove();
      resolve(v);
    };
    const onAbort = () => close(false);
    const onKey = (e: KeyboardEvent) => {
      if (e.repeat && (e.key === "Enter" || e.key === " ")) {
        // Touche maintenue depuis le bouton Exécuter de la barre : n'active rien ici.
        e.preventDefault();
        e.stopPropagation();
      } else if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        close(false);
      } else if (e.key === "Tab") {
        // Focus gardé dans le dialogue.
        const items: HTMLElement[] = [pre, cancel, ok];
        const i = items.indexOf(document.activeElement as HTMLElement);
        e.preventDefault();
        items[(i + (e.shiftKey ? items.length - 1 : 1) + items.length) % items.length].focus();
      }
    };
    cancel.addEventListener("click", () => close(false));
    ok.addEventListener("click", (e) => {
      if (isTrustedEvent(e)) close(true);
    });
    back.addEventListener("mousedown", (e) => {
      if (e.target === back) close(false);
    });
    document.addEventListener("keydown", onKey, true);
    signal?.addEventListener("abort", onAbort, { once: true });
    document.body.appendChild(back);
    cancel.focus();
  });
}

export function codeToolbar(host: () => CodeToolbarHost): Extension {
  return [hostFacet.of(host), codeToolbarField, codeToolbarFocus, pendingRunField, viewLife, tooltips({ tooltipSpace: pageSpace })];
}
