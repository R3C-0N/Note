// @vitest-environment jsdom
// Barre d'outils de mise en forme (FormatToolbar.svelte) : état des boutons selon le
// curseur, menu de style au clavier (une flèche n'applique rien), palette de couleur
// (Échap, flèches), barre grisée quand on écrit dans un autre panneau.
// Monté avec `mount` de Svelte (pas de bibliothèque de test de composants dans le dépôt).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushSync, mount, unmount } from "svelte";
import { SvelteMap } from "svelte/reactivity";
import { EditorView } from "@codemirror/view";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import FormatToolbar, { COLORS } from "../../components/FormatToolbar.svelte";

// La config de test résout `svelte` sans la condition « browser » (version serveur,
// sans `mount`) : on charge, pour ce fichier seulement, le point d'entrée que le
// paquet déclare lui-même pour « browser » (`exports` de son package.json).
const { browserEntry } = vi.hoisted(() => ({
  async browserEntry(spec: "svelte" | "svelte/reactivity") {
    const { createRequire } = await import("node:module");
    const { readFileSync } = await import("node:fs");
    const { dirname, join } = await import("node:path");
    const pkgPath = createRequire(import.meta.url).resolve("svelte/package.json");
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
    const entry: string = pkg.exports["." + spec.slice("svelte".length)].browser;
    return import(/* @vite-ignore */ join(dirname(pkgPath), entry).replaceAll("\\", "/"));
  },
}));
vi.mock("svelte", () => browserEntry("svelte"));
vi.mock("svelte/reactivity", () => browserEntry("svelte/reactivity"));
import type { CursorState } from "../markdown/editor";

const NO_MARKS = { bold: false, italic: false, underline: false, strike: false, highlight: false, code: false, link: false, wikilink: false };

function state(p: Partial<Omit<CursorState, "marks">> & { marks?: Partial<CursorState["marks"]> } = {}): CursorState {
  return {
    block: "paragraph",
    list: null,
    color: null,
    empty: true,
    ...p,
    marks: { ...NO_MARKS, ...p.marks } as CursorState["marks"],
  };
}

type Props = {
  cursor: CursorState | null;
  disabled?: boolean;
};

let cleanup: (() => void)[] = [];
afterEach(() => {
  cleanup.forEach((f) => f());
  cleanup = [];
  document.body.innerHTML = "";
});

/** Monte la barre dans une « colonne » (comme la `<section>` de PagePane). */
function setup(initial: Props, extra: { onDiagram?: () => void; onTable?: () => void; readOnly?: boolean } = {}) {
  const pane = document.createElement("section");
  document.body.append(pane);
  // Props réactives depuis un fichier .ts (pas de runes ici) : SvelteMap.
  const store = new SvelteMap<keyof Props, unknown>(Object.entries(initial) as [keyof Props, unknown][]);
  const props = {
    set cursor(v: CursorState | null) {
      store.set("cursor", v);
    },
    set disabled(v: boolean) {
      store.set("disabled", v);
    },
  };
  const spies = {
    onFormat: vi.fn(),
    onLine: vi.fn(),
    onBlock: vi.fn(),
    onColor: vi.fn(),
    onLink: vi.fn(),
    onRule: vi.fn(),
  };
  const cmp = mount(FormatToolbar, {
    target: pane,
    props: {
      get cursor() {
        return (store.get("cursor") ?? null) as CursorState | null;
      },
      get disabled() {
        return (store.get("disabled") ?? false) as boolean;
      },
      ...spies,
      ...extra,
    },
  });
  flushSync();
  cleanup.push(() => unmount(cmp));
  const q = <T extends Element = HTMLElement>(sel: string) => pane.querySelector<T & HTMLElement>(sel);
  return { pane, props, spies, q };
}

function key(el: Element, k: string) {
  el.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true }));
  flushSync();
}
function click(el: Element, detail = 1) {
  el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail }));
  flushSync();
}
const tickAsync = () => new Promise((r) => setTimeout(r, 0));

/** Éditeur de la colonne de la barre + éditeur d'un panneau empilé (autre section). */
function withEditors(pane: HTMLElement) {
  const main = new EditorView({ parent: pane, doc: "principal" });
  const other = document.createElement("section");
  document.body.append(other);
  const stacked = new EditorView({ parent: other, doc: "empilé" });
  cleanup.push(() => (main.destroy(), stacked.destroy()));
  return { main, stacked };
}


describe("FormatToolbar : état selon le curseur", () => {
  it("boutons enfoncés (.on, aria-pressed) selon les formats, la liste et le bloc", () => {
    const { q, props } = setup({ cursor: state({ marks: { bold: true, wikilink: true }, list: "task", block: "quote" }) });
    const btn = (label: string) => q(`[aria-label^="${label}"]`)!;
    for (const [label, pressed] of [
      ["Gras", true],
      ["Italique", false],
      ["Souligné", false],
      ["Lien", true],
      ["Liste de tâches", true],
      ["Liste à puces", false],
      ["Citation", true],
    ] as const) {
      expect(btn(label).classList.contains("on"), label).toBe(pressed);
      expect(btn(label).getAttribute("aria-pressed"), label).toBe(String(pressed));
    }
    expect(q('[data-testid="block-select"]')!.textContent).toBe("Citation");

    props.cursor = state({ marks: { italic: true }, block: "h2" });
    flushSync();
    expect(btn("Gras").getAttribute("aria-pressed")).toBe("false");
    expect(btn("Italique").classList.contains("on")).toBe(true);
    expect(btn("Citation").classList.contains("on")).toBe(false);
    expect(q('[data-testid="block-select"]')!.textContent).toBe("Titre 2");
  });

  it("sans curseur ou désactivée : tous les contrôles grisés", () => {
    const { pane, props } = setup({ cursor: null });
    const ctrls = [...pane.querySelectorAll<HTMLButtonElement>("[data-tb]")];
    expect(ctrls.length).toBeGreaterThan(10);
    expect(ctrls.every((b) => b.disabled)).toBe(true);
    props.cursor = state();
    flushSync();
    expect(ctrls.some((b) => b.disabled)).toBe(false);
    props.disabled = true;
    flushSync();
    expect(ctrls.every((b) => b.disabled)).toBe(true);
  });
});

describe("FormatToolbar : menu de style", () => {
  it("↓ sur le bouton ouvre la liste sans appliquer ; ↓ dans la liste déplace seulement ; Entrée applique", async () => {
    const { q, spies } = setup({ cursor: state() });
    const btn = q('[data-testid="block-select"]')!;
    btn.focus();
    key(btn, "ArrowDown");
    await tickAsync();
    const list = q('[data-testid="block-menu"]')!;
    expect(list).not.toBeNull();
    expect(btn.getAttribute("aria-expanded")).toBe("true");
    expect(document.activeElement).toBe(list);
    expect(spies.onBlock).not.toHaveBeenCalled();

    key(list, "ArrowDown");
    key(list, "ArrowDown");
    expect(spies.onBlock).not.toHaveBeenCalled();
    const act = list.getAttribute("aria-activedescendant")!;
    expect(document.getElementById(act)!.textContent).toBe("Titre 2");

    key(list, "Enter");
    expect(spies.onBlock).toHaveBeenCalledTimes(1);
    expect(spies.onBlock).toHaveBeenCalledWith("h2");
    expect(q('[data-testid="block-menu"]')).toBeNull();
  });

  it("Échap ferme la liste sans appliquer et rend le focus au bouton", async () => {
    const { q, spies } = setup({ cursor: state({ block: "code" }) });
    const btn = q('[data-testid="block-select"]')!;
    btn.focus();
    key(btn, "ArrowUp");
    await tickAsync();
    const list = q('[data-testid="block-menu"]')!;
    // Surbrillance initiale sur le style courant.
    expect(document.getElementById(list.getAttribute("aria-activedescendant")!)!.textContent).toBe("Bloc de code");
    key(list, "ArrowUp");
    key(list, "Escape");
    expect(q('[data-testid="block-menu"]')).toBeNull();
    expect(document.activeElement).toBe(btn);
    expect(spies.onBlock).not.toHaveBeenCalled();
  });

  it("le libellé suit cursor.block, même quand le style choisi ne change rien", async () => {
    const { q, spies } = setup({ cursor: state({ block: "code" }) });
    const btn = q('[data-testid="block-select"]')!;
    click(btn);
    await tickAsync();
    const opt = [...q('[data-testid="block-menu"]')!.querySelectorAll('[role="option"]')].find((o) => o.textContent === "Titre 1")!;
    click(opt);
    expect(spies.onBlock).toHaveBeenCalledWith("h1");
    // L'éditeur n'a rien changé (curseur inchangé) : le libellé reste « Bloc de code ».
    expect(btn.textContent).toBe("Bloc de code");
  });
});

describe("FormatToolbar : palette de couleur", () => {
  it("bouton : aria-expanded + aria-controls vers la palette, sans aria-haspopup", () => {
    const { q } = setup({ cursor: state() });
    const btn = q('[data-testid="color-button"]')!;
    expect(btn.hasAttribute("aria-haspopup")).toBe(false);
    click(btn);
    const pal = q('[data-testid="color-palette"]')!;
    expect(btn.getAttribute("aria-expanded")).toBe("true");
    expect(btn.getAttribute("aria-controls")).toBe(pal.id);
  });

  it("Échap dans la palette la ferme et rend le focus au bouton Couleur", async () => {
    const { q } = setup({ cursor: state() });
    const btn = q('[data-testid="color-button"]')!;
    btn.focus();
    click(btn, 0); // Entrée/Espace : focus dans la palette
    await tickAsync();
    const pal = q('[data-testid="color-palette"]')!;
    expect(pal.contains(document.activeElement)).toBe(true);
    key(document.activeElement!, "Escape");
    expect(q('[data-testid="color-palette"]')).toBeNull();
    expect(document.activeElement).toBe(btn);
  });

  it("←/→ passent d'une pastille à l'autre ; la pastille courante ignore la casse", async () => {
    const { q, spies } = setup({ cursor: state({ color: "#2E8540" }) });
    const btn = q('[data-testid="color-button"]')!;
    btn.focus();
    click(btn, 0);
    await tickAsync();
    expect(document.activeElement!.getAttribute("aria-label")).toBe("Vert");
    expect(document.activeElement!.classList.contains("cur")).toBe(true);
    expect(document.activeElement!.getAttribute("aria-pressed")).toBe("true");
    key(document.activeElement!, "ArrowRight");
    expect(document.activeElement!.getAttribute("aria-label")).toBe("Turquoise");
    key(document.activeElement!, "ArrowLeft");
    key(document.activeElement!, "ArrowLeft");
    expect(document.activeElement!.getAttribute("aria-label")).toBe("Jaune");
    click(document.activeElement!);
    expect(spies.onColor).toHaveBeenCalledWith("#a47c0a");
  });

  it("se ferme quand la barre passe désactivée (changement d'espace)", () => {
    const { q, props } = setup({ cursor: state() });
    click(q('[data-testid="color-button"]')!);
    expect(q('[data-testid="color-palette"]')).not.toBeNull();
    props.disabled = true;
    flushSync();
    expect(q('[data-testid="color-palette"]')).toBeNull();
  });
});

describe("FormatToolbar : Échap et autres panneaux", () => {
  it("Échap sur un bouton de la barre rend le focus à l'éditeur de la colonne", () => {
    const { pane, q } = setup({ cursor: state() });
    const { main } = withEditors(pane);
    const bold = q('[aria-label^="Gras"]')!;
    bold.focus();
    key(bold, "Escape");
    expect(main.contentDOM.contains(document.activeElement)).toBe(true);
  });

  it("grisée quand le focus passe dans l'éditeur d'un autre panneau, réactivée au retour", () => {
    const { pane, q } = setup({ cursor: state() });
    const { main, stacked } = withEditors(pane);
    const bold = q<HTMLButtonElement>('[aria-label^="Gras"]')!;
    stacked.contentDOM.focus();
    flushSync();
    expect(bold.disabled).toBe(true);
    main.contentDOM.focus();
    flushSync();
    expect(bold.disabled).toBe(false);
  });
});

describe("FormatToolbar : corrections après relecture", () => {
  it("clic sur le bouton du menu ouvert : liste fermée, focus sur le bouton (pas sur body)", async () => {
    const { q } = setup({ cursor: state() });
    const btn = q('[data-testid="block-select"]')!;
    click(btn);
    await tickAsync();
    expect(document.activeElement).toBe(q('[data-testid="block-menu"]'));
    click(btn);
    expect(q('[data-testid="block-menu"]')).toBeNull();
    expect(document.activeElement).toBe(btn);
  });

  it("clic sur un autre bouton de la barre, menu ouvert : focus rendu à l'éditeur", async () => {
    const { pane, q } = setup({ cursor: state() });
    const { main } = withEditors(pane);
    click(q('[data-testid="block-select"]')!);
    await tickAsync();
    q('[aria-label^="Gras"]')!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
    flushSync();
    expect(q('[data-testid="block-menu"]')).toBeNull();
    expect(main.contentDOM.contains(document.activeElement)).toBe(true);
  });

  it("même chose pour la palette ouverte au clavier", async () => {
    const { pane, q } = setup({ cursor: state() });
    const { main } = withEditors(pane);
    const color = q('[data-testid="color-button"]')!;
    color.focus();
    click(color, 0);
    await tickAsync();
    expect(q('[data-testid="color-palette"]')!.contains(document.activeElement)).toBe(true);
    q('[aria-label="Barré"]')!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
    flushSync();
    expect(q('[data-testid="color-palette"]')).toBeNull();
    expect(main.contentDOM.contains(document.activeElement)).toBe(true);
  });

  it("grisée par un panneau empilé, réactivée quand le focus va hors d'un éditeur (titre…)", () => {
    const { pane, q } = setup({ cursor: state() });
    const { stacked } = withEditors(pane);
    const bold = q<HTMLButtonElement>('[aria-label^="Gras"]')!;
    stacked.contentDOM.focus();
    flushSync();
    expect(bold.disabled).toBe(true);
    const title = document.createElement("h1");
    title.tabIndex = 0;
    stacked.dom.parentElement!.append(title);
    title.focus();
    flushSync();
    expect(bold.disabled).toBe(false);
  });

  it("réactivée quand le panneau empilé focalisé est fermé", async () => {
    const { pane, q } = setup({ cursor: state() });
    const { stacked } = withEditors(pane);
    const bold = q<HTMLButtonElement>('[aria-label^="Gras"]')!;
    stacked.contentDOM.focus();
    flushSync();
    expect(bold.disabled).toBe(true);
    stacked.dom.parentElement!.remove();
    await tickAsync();
    flushSync();
    expect(bold.disabled).toBe(false);
  });

  it("barre désactivée avec le focus sur un de ses boutons : focus rendu à l'éditeur", async () => {
    const { pane, q, props } = setup({ cursor: state() });
    const { main } = withEditors(pane);
    const bold = q('[aria-label^="Gras"]')!;
    bold.focus();
    props.disabled = true;
    flushSync();
    await tickAsync();
    expect(main.contentDOM.contains(document.activeElement)).toBe(true);
  });

  it("barre désactivée avec le focus dans la palette : palette fermée, focus à l'éditeur", async () => {
    const { pane, q, props } = setup({ cursor: state() });
    const { main } = withEditors(pane);
    const color = q('[data-testid="color-button"]')!;
    color.focus();
    click(color, 0);
    await tickAsync();
    props.disabled = true;
    flushSync();
    await tickAsync();
    expect(q('[data-testid="color-palette"]')).toBeNull();
    expect(main.contentDOM.contains(document.activeElement)).toBe(true);
  });

  it("↑/↓ dans la palette : rangée de 4 pastilles", async () => {
    const { q } = setup({ cursor: state() });
    const color = q('[data-testid="color-button"]')!;
    color.focus();
    click(color, 0);
    await tickAsync();
    const label = () => document.activeElement!.getAttribute("aria-label") ?? document.activeElement!.textContent;
    expect(label()).toBe("Rouge");
    key(document.activeElement!, "ArrowDown");
    expect(label()).toBe("Turquoise");
    key(document.activeElement!, "ArrowDown");
    expect(label()).toBe("Aucune");
    key(document.activeElement!, "ArrowUp");
    expect(label()).toBe("Turquoise");
    key(document.activeElement!, "ArrowUp");
    expect(label()).toBe("Rouge");
  });
});

describe("FormatToolbar : contraste des couleurs de texte", () => {
  // Jetons --bg et --surface d'app.css, thèmes clair et sombre.
  const css = readFileSync(join(process.cwd(), "src/app.css"), "utf8"); // vitest lancé depuis ui/
  function token(block: RegExp, name: string): string {
    const body = css.match(block)![1];
    return body.match(new RegExp(`--${name}:\\s*(#[0-9a-fA-F]{6})`))![1];
  }
  const light = /:root\s*\{([^}]*)\}/;
  const dark = /:root\[data-theme="dark"\]\s*\{([^}]*)\}/;
  const backgrounds = [token(light, "bg"), token(light, "surface"), token(dark, "bg"), token(dark, "surface")];

  const lin = (c: number) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  const lum = (hex: string) => {
    const n = parseInt(hex.slice(1), 16);
    return 0.2126 * lin((n >> 16) / 255) + 0.7152 * lin(((n >> 8) & 255) / 255) + 0.0722 * lin((n & 255) / 255);
  };
  const ratio = (a: string, b: string) => {
    const [x, y] = [lum(a), lum(b)].sort((m, n) => n - m);
    return (x + 0.05) / (y + 0.05);
  };

  it("jetons lus : 4 fonds distincts", () => {
    expect(new Set(backgrounds).size).toBe(4);
  });

  it.each(COLORS.map((c) => [c.label, c.v]))("%s (%s) : >= 3:1 sur les 4 fonds", (_label, hex) => {
    for (const bg of backgrounds) expect(ratio(hex, bg), bg).toBeGreaterThanOrEqual(3);
  });
});

describe("FormatToolbar : barre étroite, outils repliés dans « … »", () => {
  // jsdom ne met rien en page : largeurs simulées (menu de style 110 px, outils
  // 32 px, séparateurs 1 px) et ResizeObserver déclenché à la main.
  let observers: (() => void)[] = [];
  let blockW = 110;
  let toolW = 32;
  let restore: (() => void)[] = [];
  beforeEach(() => {
    observers = [];
    const RO = globalThis.ResizeObserver;
    globalThis.ResizeObserver = class {
      cb: () => void;
      constructor(cb: () => void) {
        this.cb = cb;
        observers.push(() => this.cb());
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
    const desc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetWidth")!;
    Object.defineProperty(HTMLElement.prototype, "offsetWidth", {
      configurable: true,
      get(this: HTMLElement) {
        if (this.classList.contains("menuwrap")) return blockW;
        if (this.classList.contains("tbsep")) return 1;
        if (this.matches("[data-tool], .tb")) return toolW;
        return 0;
      },
    });
    restore = [() => (globalThis.ResizeObserver = RO), () => Object.defineProperty(HTMLElement.prototype, "offsetWidth", desc)];
  });
  afterEach(() => {
    restore.forEach((f) => f());
    blockW = 110;
    toolW = 32;
    delete document.documentElement.dataset.theme;
  });

  /** Donne à la barre la largeur `w` puis « redimensionne ». */
  function resize(q: (s: string) => HTMLElement | null, w: number) {
    const bar = q('[data-testid="format-toolbar"]')!;
    Object.defineProperty(bar, "clientWidth", { configurable: true, get: () => w });
    observers.forEach((f) => f());
    flushSync();
  }
  const visibleTools = (pane: HTMLElement) => [...pane.querySelectorAll<HTMLElement>('[data-testid="format-toolbar"] > [data-tool], [data-testid="format-toolbar"] > .colorwrap')].map((e) => e.dataset.tool);
  const ALL = ["bold", "italic", "underline", "strike", "link", "highlight", "color", "bullet", "ordered", "task", "quote", "code", "rule", "codeblock"];

  it("large : tout tient, pas de « … » ; étroite : repli de la fin vers le début, menu de style toujours là", () => {
    const { pane, q } = setup({ cursor: state() });
    resize(q, 2000);
    expect(visibleTools(pane)).toEqual(ALL);
    expect(q('[data-testid="toolbar-more"]')).toBeNull();

    resize(q, 320);
    const shown = visibleTools(pane);
    expect(shown.length).toBeGreaterThan(0);
    expect(shown.length).toBeLessThan(ALL.length);
    expect(shown).toEqual(ALL.slice(0, shown.length)); // préfixe : la fin part d'abord
    expect(shown).not.toContain("rule");
    expect(q('[data-testid="block-select"]')).not.toBeNull();
    expect(q('[data-testid="toolbar-more"]')).not.toBeNull();
    // Pas de séparateur orphelin en fin de barre : le dernier élément visible est
    // « … » (seule la rangée de mesure invisible le suit).
    const kids = [...q('[data-testid="format-toolbar"]')!.children].filter((e) => !e.classList.contains("measure"));
    expect(kids.at(-1)!.classList.contains("morewrap")).toBe(true);
    // Rangée de mesure : invisible pour l'accessibilité, sans contrôle atteignable.
    const m = q(".measure")!;
    expect(m.getAttribute("aria-hidden")).toBe("true");
    expect(m.querySelectorAll("[data-tb], button, [aria-label]").length).toBe(0);

    resize(q, 60);
    expect(visibleTools(pane)).toEqual([]);
    expect(q('[data-testid="block-select"]')).not.toBeNull();

    resize(q, 2000);
    expect(visibleTools(pane)).toEqual(ALL);
    expect(q('[data-testid="toolbar-more"]')).toBeNull();
  });

  it("« … » : aria-haspopup/expanded/controls ; le menu liste les outils repliés, dans l'ordre", () => {
    const { pane, q } = setup({ cursor: state({ list: "task" }) });
    resize(q, 320);
    const hidden = ALL.slice(visibleTools(pane).length);
    const btn = q('[data-testid="toolbar-more"]')!;
    expect(btn.getAttribute("aria-haspopup")).toBe("menu");
    expect(btn.getAttribute("aria-expanded")).toBe("false");
    const down = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    btn.dispatchEvent(down);
    expect(down.defaultPrevented).toBe(true); // ne vole pas le focus de l'éditeur
    click(btn);
    const menu = q('[data-testid="toolbar-more-menu"]')!;
    expect(btn.getAttribute("aria-expanded")).toBe("true");
    expect(btn.getAttribute("aria-controls")).toBe(menu.id);
    expect(menu.getAttribute("role")).toBe("menu");
    const items = [...menu.querySelectorAll<HTMLElement>('[role^="menuitem"]')];
    expect(items.length).toBe(hidden.length);
    expect(items.at(-1)!.textContent!.trim()).toBe("Bloc de code");
    const task = items.find((i) => i.textContent!.includes("Liste de tâches"));
    if (task) expect(task.getAttribute("aria-checked")).toBe("true");
  });

  it("clavier : ↓ ouvre et focalise le 1er élément, flèches, Échap rend le focus à « … »", async () => {
    const { q, spies } = setup({ cursor: state() });
    resize(q, 200);
    const btn = q('[data-testid="toolbar-more"]')!;
    btn.focus();
    key(btn, "ArrowDown");
    await tickAsync();
    const menu = q('[data-testid="toolbar-more-menu"]')!;
    const items = [...menu.querySelectorAll<HTMLElement>('[role^="menuitem"]')];
    expect(document.activeElement).toBe(items[0]);
    key(items[0], "ArrowDown");
    expect(document.activeElement).toBe(items[1]);
    key(items[1], "ArrowUp");
    key(items[0], "ArrowUp"); // boucle vers la fin
    expect(document.activeElement).toBe(items.at(-1));
    key(items.at(-1)!, "Escape");
    expect(q('[data-testid="toolbar-more-menu"]')).toBeNull();
    expect(document.activeElement).toBe(btn);
    expect(spies.onRule).not.toHaveBeenCalled();
  });

  it("clic sur un élément du menu : action appelée, menu fermé ; ←/→ de la barre passent par « … »", () => {
    const { q, spies } = setup({ cursor: state() });
    resize(q, 200);
    const btn = q('[data-testid="toolbar-more"]')!;
    click(btn);
    const rule = [...q('[data-testid="toolbar-more-menu"]')!.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((i) => i.textContent!.includes("Séparateur"))!;
    click(rule);
    expect(spies.onRule).toHaveBeenCalledTimes(1);
    expect(q('[data-testid="toolbar-more-menu"]')).toBeNull();

    const sel = q('[data-testid="block-select"]')!;
    sel.focus();
    key(sel, "End");
    expect(document.activeElement).toBe(btn);
    key(btn, "ArrowRight");
    expect(document.activeElement).toBe(sel);
  });

  it("couleur repliée : la palette s'ouvre depuis « … » et Échap rend le focus à « … »", async () => {
    const { q, spies } = setup({ cursor: state() });
    resize(q, 60);
    const btn = q('[data-testid="toolbar-more"]')!;
    btn.focus();
    key(btn, "ArrowDown");
    await tickAsync();
    const color = [...q('[data-testid="toolbar-more-menu"]')!.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((i) => i.textContent!.includes("Couleur"))!;
    color.focus();
    click(color, 0);
    await tickAsync();
    const pal = q('[data-testid="color-palette"]')!;
    expect(pal).not.toBeNull();
    expect(pal.contains(document.activeElement)).toBe(true);
    key(document.activeElement!, "Escape");
    expect(q('[data-testid="color-palette"]')).toBeNull();
    expect(document.activeElement).toBe(btn);
    expect(spies.onColor).not.toHaveBeenCalled();
  });

  it("menu « … » ouvert : reste ouvert si seul le libellé du style change de largeur ; fermé si « … » disparaît", () => {
    const { pane, q } = setup({ cursor: state() });
    resize(q, 320);
    const before = visibleTools(pane).length;
    click(q('[data-testid="toolbar-more"]')!);
    expect(q('[data-testid="toolbar-more-menu"]')).not.toBeNull();
    blockW = 160; // « Paragraphe » → « Bloc de code » : un outil de moins tient
    observers.forEach((f) => f());
    flushSync();
    expect(visibleTools(pane).length).toBeLessThan(before);
    expect(q('[data-testid="toolbar-more-menu"]')).not.toBeNull();
    resize(q, 2000);
    expect(q('[data-testid="toolbar-more"]')).toBeNull();
    resize(q, 320);
    expect(q('[data-testid="toolbar-more-menu"]')).toBeNull(); // pas rouvert tout seul
  });

  it("palette ouverte dans la barre : reste ouverte tant que le bouton Couleur reste visible", () => {
    const { pane, q } = setup({ cursor: state() });
    resize(q, 2000);
    click(q('[data-testid="color-button"]')!);
    resize(q, 420); // des outils de fin repliés, Couleur toujours là
    expect(visibleTools(pane)).toContain("color");
    expect(q('[data-testid="toolbar-more"]')).not.toBeNull();
    expect(q('[data-testid="color-palette"]')).not.toBeNull();
    resize(q, 60); // Couleur repliée : palette fermée
    expect(q('[data-testid="color-palette"]')).toBeNull();
  });

  it("changement de thème : largeurs remesurées (cache des outils repliés invalidé)", async () => {
    const { pane, q } = setup({ cursor: state() });
    resize(q, 320);
    const before = visibleTools(pane).length;
    toolW = 24; // police ou thème : outils plus étroits
    document.documentElement.dataset.theme = "dark";
    await tickAsync();
    flushSync();
    await tickAsync();
    flushSync();
    expect(visibleTools(pane).length).toBeGreaterThan(before);
  });

  it("changement de thème, menu « … » ouvert : il reste ouvert (pas de passage « tout affiché »)", async () => {
    const { pane, q } = setup({ cursor: state() });
    resize(q, 320);
    const before = visibleTools(pane).length;
    click(q('[data-testid="toolbar-more"]')!);
    toolW = 28;
    document.documentElement.dataset.theme = "dark";
    await tickAsync();
    flushSync();
    expect(visibleTools(pane).length).toBeGreaterThan(before);
    expect(q('[data-testid="toolbar-more"]')).not.toBeNull();
    expect(q('[data-testid="toolbar-more-menu"]')).not.toBeNull();
  });

  it("outils repliés mesurés sans être affichés : un seul fit() (ResizeObserver) suffit", () => {
    const { pane, q } = setup({ cursor: state() });
    resize(q, 320);
    const before = visibleTools(pane).length;
    // Outils plus étroits : le calcul lit la rangée de mesure, pas un cache ni des
    // largeurs par défaut pour les outils repliés.
    toolW = 20;
    observers.forEach((f) => f());
    flushSync();
    const after = visibleTools(pane).length;
    // 320 - 24 (marges) : 110 + outils à 20 + 4 séparateurs + « … » ; >= before + 3.
    expect(after).toBeGreaterThanOrEqual(before + 3);
  });
});

describe("FormatToolbar : entrée « Diagramme »", () => {
  it("dernière du menu de style : ouvre la galerie (onDiagram), pas un style ; le libellé reste le style courant", async () => {
    const onDiagram = vi.fn();
    const { q, spies } = setup({ cursor: state({ block: "h2" }) }, { onDiagram });
    const btn = q('[data-testid="block-select"]')!;
    click(btn);
    await tickAsync();
    const opts = [...q('[data-testid="block-menu"]')!.querySelectorAll<HTMLElement>('[role="option"]')];
    expect(opts.map((o) => o.textContent)).toEqual(["Paragraphe", "Titre 1", "Titre 2", "Titre 3", "Citation", "Bloc de code", "Diagramme…"]);
    expect(opts[6].getAttribute("aria-selected")).toBe("false");
    click(opts[6]);
    expect(onDiagram).toHaveBeenCalledTimes(1);
    expect(spies.onBlock).not.toHaveBeenCalled();
    expect(q('[data-testid="block-menu"]')).toBeNull();
    expect(btn.textContent).toBe("Titre 2");
  });

  it("au clavier : Fin puis Entrée ouvre la galerie", async () => {
    const onDiagram = vi.fn();
    const { q, spies } = setup({ cursor: state() }, { onDiagram });
    const btn = q('[data-testid="block-select"]')!;
    btn.focus();
    key(btn, "ArrowDown");
    await tickAsync();
    const list = q('[data-testid="block-menu"]')!;
    key(list, "End");
    expect(document.getElementById(list.getAttribute("aria-activedescendant")!)!.textContent).toBe("Diagramme…");
    key(list, "Enter");
    expect(onDiagram).toHaveBeenCalledTimes(1);
    expect(spies.onBlock).not.toHaveBeenCalled();
  });

  it("sans onDiagram : pas d'entrée", async () => {
    const { q } = setup({ cursor: state() });
    click(q('[data-testid="block-select"]')!);
    await tickAsync();
    expect(q('[data-testid="block-menu"]')!.querySelectorAll('[role="option"]')).toHaveLength(6);
  });
});

describe("FormatToolbar : entrée « Tableau… » (lot 8)", () => {
  it("après « Diagramme… » : ouvre la grille (onTable), pas un style ; le libellé reste le style courant", async () => {
    const onDiagram = vi.fn();
    const onTable = vi.fn();
    const { q, spies } = setup({ cursor: state({ block: "h2" }) }, { onDiagram, onTable });
    const btn = q('[data-testid="block-select"]')!;
    click(btn);
    await tickAsync();
    const opts = [...q('[data-testid="block-menu"]')!.querySelectorAll<HTMLElement>('[role="option"]')];
    expect(opts.map((o) => o.textContent)).toEqual(["Paragraphe", "Titre 1", "Titre 2", "Titre 3", "Citation", "Bloc de code", "Diagramme…", "Tableau…"]);
    expect(opts[7].dataset.entry).toBe("insert-table");
    expect(opts[7].getAttribute("aria-selected")).toBe("false");
    click(opts[7]);
    expect(onTable).toHaveBeenCalledTimes(1);
    expect(onDiagram).not.toHaveBeenCalled();
    expect(spies.onBlock).not.toHaveBeenCalled();
    expect(q('[data-testid="block-menu"]')).toBeNull();
    expect(btn.textContent).toBe("Titre 2");
  });

  it("au clavier : Fin puis Entrée ouvre la grille", async () => {
    const onTable = vi.fn();
    const { q, spies } = setup({ cursor: state() }, { onTable });
    const btn = q('[data-testid="block-select"]')!;
    btn.focus();
    key(btn, "ArrowDown");
    await tickAsync();
    const list = q('[data-testid="block-menu"]')!;
    key(list, "End");
    expect(document.getElementById(list.getAttribute("aria-activedescendant")!)!.textContent).toBe("Tableau…");
    key(list, "Enter");
    expect(onTable).toHaveBeenCalledTimes(1);
    expect(spies.onBlock).not.toHaveBeenCalled();
  });

  it("bloc de code (insertBlocked) ou readOnly : entrées d'insertion désactivées (aria-disabled), menu ouvert, types actifs", async () => {
    for (const [cursor, extra] of [
      [state({ block: "code", insertBlocked: true }), {}],
      [state(), { readOnly: true }],
    ] as const) {
      const onDiagram = vi.fn();
      const onTable = vi.fn();
      const { q, spies } = setup({ cursor }, { onDiagram, onTable, ...extra });
      click(q('[data-testid="block-select"]')!);
      await tickAsync();
      const menu = q('[data-testid="block-menu"]')!;
      const tbl = menu.querySelector<HTMLElement>('[data-entry="insert-table"]')!;
      const diag = menu.querySelector<HTMLElement>('[data-entry="diagram"]')!;
      expect(tbl.getAttribute("aria-disabled")).toBe("true");
      expect(diag.getAttribute("aria-disabled")).toBe("true");
      click(tbl);
      key(menu, "End");
      key(menu, "Enter");
      expect(onTable).not.toHaveBeenCalled();
      expect(onDiagram).not.toHaveBeenCalled();
      expect(q('[data-testid="block-menu"]')).not.toBeNull(); // entrée désactivée : le menu reste
      const para = menu.querySelector<HTMLElement>('[data-entry="paragraph"]')!;
      expect(para.hasAttribute("aria-disabled")).toBe(false);
      click(para);
      expect(spies.onBlock).toHaveBeenCalledWith("paragraph");
      cleanup.forEach((f) => f());
      cleanup = [];
      document.body.innerHTML = "";
    }
  });

  it("désactivée en lecture seule (barre grisée) et dans un tableau (menu de style désactivé)", async () => {
    const onTable = vi.fn();
    const { q, props } = setup({ cursor: state(), disabled: true }, { onTable });
    const btn = q<HTMLButtonElement>('[data-testid="block-select"]')!;
    expect(btn.disabled).toBe(true);
    click(btn);
    await tickAsync();
    expect(q('[data-testid="block-menu"]')).toBeNull();
    props.disabled = false;
    props.cursor = state({ block: "table" });
    flushSync();
    expect(btn.disabled).toBe(true);
    click(btn);
    await tickAsync();
    expect(q('[data-testid="block-menu"]')).toBeNull();
    expect(onTable).not.toHaveBeenCalled();
  });
});

describe("FormatToolbar : sélection dans un tableau (lot 6)", () => {
  it("menu de style désactivé (libellé « Tableau »), outils de bloc désactivés, mise en forme en ligne active", async () => {
    const { q, props, spies } = setup({ cursor: state({ block: "table" }) });
    const sel = q<HTMLButtonElement>('[data-testid="block-select"]')!;
    expect(sel.textContent).toBe("Tableau");
    expect(sel.disabled).toBe(true);
    click(sel);
    await tickAsync();
    expect(q('[data-testid="block-menu"]')).toBeNull();
    for (const id of ["quote", "bullet", "ordered", "task", "rule"]) expect(q<HTMLButtonElement>(`[data-tool="${id}"]`)?.disabled, id).toBe(true);
    for (const id of ["bold", "italic", "underline", "strike", "link", "highlight", "code"]) expect(q<HTMLButtonElement>(`[data-tool="${id}"]`)?.disabled, id).toBe(false);
    click(q('[data-tool="bold"]')!);
    expect(spies.onFormat).toHaveBeenCalledWith("bold");
    // Un seul contrôle actif porte le tabindex 0 (la barre reste atteignable au Tab).
    await tickAsync();
    const tabbable = [...document.querySelectorAll<HTMLButtonElement>("[data-tb]")].filter((b) => b.tabIndex === 0);
    expect(tabbable.length).toBe(1);
    expect(tabbable[0].disabled).toBe(false);
    // Sortie du tableau : tout redevient actif.
    props.cursor = state({ block: "paragraph" });
    flushSync();
    await tickAsync();
    expect(sel.disabled).toBe(false);
    expect(sel.textContent).toBe("Paragraphe");
    expect(q<HTMLButtonElement>('[data-tool="quote"]')!.disabled).toBe(false);
    // Le tabindex 0 revient au menu de style (point d'entrée habituel de la barre).
    expect([...document.querySelectorAll<HTMLButtonElement>("[data-tb]")].filter((b) => b.tabIndex === 0)).toEqual([sel]);
  });
});

describe("FormatToolbar : boutons Bloc de code, Diagramme, Tableau", () => {
  const tool = (q: (s: string) => HTMLElement | null, id: string) => q(`[data-tool="${id}"]`) as HTMLButtonElement | null;

  it("dernier groupe, après un séparateur : icônes SVG, libellé accessible et info-bulle", () => {
    const { q, pane } = setup({ cursor: state() }, { onDiagram: vi.fn(), onTable: vi.fn() });
    const bar = q('[data-testid="format-toolbar"]')!;
    const kids = [...bar.children].filter((e) => !e.classList.contains("measure"));
    const at = kids.indexOf(tool(q, "codeblock")!);
    expect(kids[at - 1].classList.contains("tbsep")).toBe(true);
    expect([kids[at + 1], kids[at + 2]]).toEqual([tool(q, "diagram"), tool(q, "table")]);
    for (const [id, label] of [["codeblock", "Bloc de code"], ["diagram", "Diagramme"], ["table", "Tableau"]] as const) {
      const b = tool(q, id)!;
      expect(b.getAttribute("aria-label"), id).toBe(label);
      expect(b.title, id).toBe(label);
      expect(b.querySelector("svg[aria-hidden='true']"), id).not.toBeNull();
      expect(b.disabled, id).toBe(false);
    }
    // Code en ligne : libellé distinct du bloc.
    expect(tool(q, "code")!.getAttribute("aria-label")).toBe("Code en ligne (Ctrl+E)");
    expect(pane.querySelectorAll('[aria-label="Bloc de code"]')).toHaveLength(1);
  });

  it("actions existantes : bloc de code (onBlock), galerie (onDiagram), grille de taille (onTable)", () => {
    const onDiagram = vi.fn();
    const onTable = vi.fn();
    const { q, props, spies } = setup({ cursor: state() }, { onDiagram, onTable });
    const down = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    tool(q, "codeblock")!.dispatchEvent(down);
    expect(down.defaultPrevented).toBe(true); // ne vole pas le focus de l'éditeur
    click(tool(q, "codeblock")!);
    expect(spies.onBlock).toHaveBeenLastCalledWith("code");
    click(tool(q, "diagram")!);
    expect(onDiagram).toHaveBeenCalledTimes(1);
    click(tool(q, "table")!);
    expect(onTable).toHaveBeenCalledTimes(1);
    // Dans un bloc de code : enfoncé, un second appui rend un paragraphe.
    props.cursor = state({ block: "code", insertBlocked: true });
    flushSync();
    expect(tool(q, "codeblock")!.getAttribute("aria-pressed")).toBe("true");
    expect(tool(q, "codeblock")!.disabled).toBe(false);
    click(tool(q, "codeblock")!);
    expect(spies.onBlock).toHaveBeenLastCalledWith("paragraph");
  });

  it("désactivés : lecture seule, barre grisée ; Diagramme et Tableau dans un bloc de code ; Bloc de code dans un tableau", () => {
    const onDiagram = vi.fn();
    const onTable = vi.fn();
    const { q, props } = setup({ cursor: state() }, { onDiagram, onTable, readOnly: true });
    expect(tool(q, "diagram")!.disabled).toBe(true);
    expect(tool(q, "table")!.disabled).toBe(true);
    expect(tool(q, "table")!.title).toBe("Tableau : lecture seule");
    props.disabled = true;
    flushSync();
    for (const id of ["codeblock", "diagram", "table"]) expect(tool(q, id)!.disabled, id).toBe(true);
    cleanup.forEach((f) => f());
    cleanup = [];
    document.body.innerHTML = "";

    const s2 = setup({ cursor: state({ block: "code", insertBlocked: true }) }, { onDiagram, onTable });
    expect(tool(s2.q, "diagram")!.disabled).toBe(true);
    expect(tool(s2.q, "table")!.disabled).toBe(true);
    expect(tool(s2.q, "codeblock")!.disabled).toBe(false);
    s2.props.cursor = state({ block: "table" });
    flushSync();
    expect(tool(s2.q, "codeblock")!.disabled).toBe(true);
    expect(onDiagram).not.toHaveBeenCalled();
    expect(onTable).not.toHaveBeenCalled();
  });

  it("sans onDiagram / onTable : pas de bouton (comme les entrées du menu)", () => {
    const { q } = setup({ cursor: state() });
    expect(tool(q, "codeblock")).not.toBeNull();
    expect(tool(q, "diagram")).toBeNull();
    expect(tool(q, "table")).toBeNull();
  });
});
