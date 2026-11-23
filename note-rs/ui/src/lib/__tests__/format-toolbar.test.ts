// @vitest-environment jsdom
// Barre d'outils de mise en forme (FormatToolbar.svelte) : état des boutons selon le
// curseur, menu de style au clavier (une flèche n'applique rien), palette de couleur
// (Échap, flèches), barre grisée quand on écrit dans un autre panneau.
// Monté avec `mount` de Svelte (pas de bibliothèque de test de composants dans le dépôt).
import { afterEach, describe, expect, it, vi } from "vitest";
import { flushSync, mount, unmount } from "svelte";
import { SvelteMap } from "svelte/reactivity";
import { EditorView } from "@codemirror/view";
import FormatToolbar from "../../components/FormatToolbar.svelte";

// La config de test résout `svelte` sans la condition « browser » (version serveur,
// sans `mount`) : on force la version client, pour ce fichier seulement.
// @ts-expect-error point d'entrée interne, sans déclaration de types
vi.mock("svelte", () => import("../../../node_modules/svelte/src/index-client.js"));
// @ts-expect-error point d'entrée interne, sans déclaration de types
vi.mock("svelte/reactivity", () => import("../../../node_modules/svelte/src/reactivity/index-client.js"));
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
function setup(initial: Props) {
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
  function withEditors(pane: HTMLElement) {
    const main = new EditorView({ parent: pane, doc: "principal" });
    const other = document.createElement("section");
    document.body.append(other);
    const stacked = new EditorView({ parent: other, doc: "empilé" });
    cleanup.push(() => (main.destroy(), stacked.destroy()));
    return { main, stacked };
  }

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
