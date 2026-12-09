// @vitest-environment jsdom
// Pilule de mise en forme (FormatPill.svelte) en sortie : PagePane la monte dans
// `{#if pill && sel}` et lui passe `pill.x`, `pill.below`, `sel.active`. Quand la
// sélection disparaît, `pill` passe à null mais la pilule reste montée le temps de
// sa transition de sortie (`out:pillOut`) : rien ne doit relire une prop calculée
// depuis un `pill` devenu null (E2E du 23/11 : « Cannot read properties of null
// (reading 'below') », 3 fois).
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { flushSync, mount, unmount } from "svelte";
import { SvelteMap } from "svelte/reactivity";
import FormatPill from "../../components/FormatPill.svelte";
import { BLOCKS, DIAGRAM, TABLE_INSERT } from "../markdown/blocks";
import type { BlockKind } from "../markdown/format";

// Même contournement que format-toolbar.test.ts : version « browser » de Svelte (mount).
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
// L'état de l'app (Tauri) n'est pas utile ici : seulement « animations réduites ? ».
vi.mock("../app.svelte", () => ({ motionReduced: () => false }));

const NO_MARKS = { bold: false, italic: false, underline: false, strike: false, highlight: false, code: false, link: false, wikilink: false };
type Pos = { x: number; y: number; below: boolean };

/** Images clés demandées par les transitions (jsdom n'a pas l'API Web Animations :
 *  animations simulées, terminées aussitôt). */
let frames: Keyframe[][] = [];
beforeAll(() => {
  Element.prototype.animate = function (kf: Keyframe[] | PropertyIndexedKeyframes | null) {
    frames.push((kf ?? []) as Keyframe[]);
    const a = {
      onfinish: null as null | (() => void),
      currentTime: 0,
      playState: "running",
      cancel() {},
      finish() {
        a.onfinish?.();
      },
      play() {},
      pause() {},
      effect: null,
    };
    // Fin immédiate (tâche suivante), une fois `onfinish` posé par Svelte.
    setTimeout(() => a.onfinish?.(), 0);
    return a as unknown as Animation;
  };
});

let cleanup: (() => void)[] = [];
afterEach(() => {
  cleanup.forEach((f) => f());
  cleanup = [];
  frames = [];
  document.body.innerHTML = "";
});

/** Monte la pilule comme PagePane : props lues depuis une position qui peut devenir null. */
function setup(pos: Pos) {
  const store = new SvelteMap<"pos", Pos | null>([["pos", pos]]);
  const cur = () => store.get("pos")!;
  const cmp = mount(FormatPill, {
    target: document.body,
    props: {
      get x() {
        return cur().x;
      },
      get y() {
        return cur().y;
      },
      get below() {
        return cur().below;
      },
      active: NO_MARKS,
      onInline: vi.fn(),
      onLine: vi.fn(),
      onBlock: vi.fn(),
      onComment: vi.fn(),
    },
  });
  flushSync();
  return { store, cmp };
}

/** Monte la pilule avec un type de bloc modifiable (comme `cursor.block` dans PagePane). */
function setupBlock(block: BlockKind, below = false, area?: { top: number; bottom: number }, onDiagram?: () => void, extra: { onTable?: () => void; readOnly?: boolean; insertBlocked?: boolean } = {}) {
  const store = new SvelteMap<"block", BlockKind>([["block", block]]);
  const onBlock = vi.fn();
  const onLine = vi.fn();
  const cmp = mount(FormatPill, {
    target: document.body,
    props: {
      x: 300,
      y: 200,
      below,
      area,
      active: NO_MARKS,
      get block() {
        return store.get("block")!;
      },
      onInline: vi.fn(),
      onLine,
      onBlock,
      onDiagram,
      ...extra,
      onComment: vi.fn(),
    },
  });
  cleanup.push(() => unmount(cmp));
  flushSync();
  const q = <T extends Element = HTMLElement>(sel: string) => document.querySelector<T>(sel);
  return { store, onBlock, onLine, q };
}

describe("FormatPill : sortie", () => {
  it("se retire (out:pillOut) sans relire ses props après la disparition de la sélection", async () => {
    const errors: unknown[] = [];
    const onErr = (e: ErrorEvent) => errors.push(e.error);
    window.addEventListener("error", onErr);
    cleanup.push(() => window.removeEventListener("error", onErr));

    const { store, cmp } = setup({ x: 200, y: 40, below: true });
    const pill = document.querySelector('[data-testid="format-pill"]')!;
    expect(pill.classList.contains("below")).toBe(true);

    // Ordre de PagePane : la sélection disparaît (pill → null), PUIS le bloc
    // `{#if}` retire la pilule avec sa transition de sortie.
    store.set("pos", null);
    let thrown: unknown = null;
    let done: Promise<void> | null = null;
    try {
      done = unmount(cmp, { outro: true });
      flushSync();
      await done;
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeNull();
    expect(document.querySelector('[data-testid="format-pill"]')).toBeNull();
    expect(errors).toEqual([]);
    // Sortie vers le bas (dernière position « sous la sélection »), pas vers le haut.
    const out = frames.flat().map((f) => String(f.transform ?? ""));
    expect(out.some((t) => t.includes("translate(-50%,") && !t.includes("calc(-100%"))).toBe(true);
  });
});

describe("FormatPill : sélecteur de type de bloc", () => {
  it("remplace H1 / H2 / Citation dans « ⋯ », à la place de H1 / H2", () => {
    const { q } = setupBlock("paragraph");
    const more = q(".more")!;
    expect(more.querySelector('[aria-label="Titre 1"]')).toBeNull();
    expect(more.querySelector('[aria-label="Titre 2"]')).toBeNull();
    expect(more.querySelector('[aria-label="Citation"]')).toBeNull();
    // Ordre des éléments de « ⋯ » : séparateur, sélecteur, puis listes, code, commentaire.
    const kids = [...more.children].map((c) => c.getAttribute("data-testid") ?? c.getAttribute("aria-label") ?? c.className.split(" ")[0]);
    expect(kids).toEqual(["sep", "pill-block", "Liste à puces", "Liste de tâches", "Code", "pill-comment", "sep"]);
  });

  it("le bouton affiche le type courant et le suit", () => {
    const { q, store } = setupBlock("h2");
    const btn = q('[data-testid="pill-block-button"]')!;
    expect(btn.textContent).toBe("H2▾");
    // Le nom accessible commence par le texte visible (WCAG 2.5.3).
    expect(btn.getAttribute("aria-label")).toBe("H2 — Type de bloc : Titre 2");
    store.set("block", "paragraph");
    flushSync();
    expect(btn.textContent).toBe("¶▾");
    store.set("block", "quote");
    flushSync();
    expect(btn.getAttribute("aria-label")).toBe("” — Type de bloc : Citation");
  });

  it("liste les 6 types partagés avec la barre fixe, le courant enfoncé (groupe de boutons, pas de menu ARIA)", () => {
    const { q } = setupBlock("h3");
    const group = q('[data-testid="pill-block"]')!;
    expect(group.getAttribute("role")).toBe("group");
    expect(document.querySelector('[role="menu"], [role^="menuitem"], [aria-haspopup="menu"]')).toBeNull();
    const items = [...q('[data-testid="pill-block-menu"]')!.querySelectorAll("button")];
    expect(items.map((i) => i.textContent)).toEqual(BLOCKS.map((b) => b.short + b.label));
    expect(BLOCKS.map((b) => b.v)).toEqual(["paragraph", "h1", "h2", "h3", "quote", "code"]);
    expect(items.map((i) => i.getAttribute("aria-pressed"))).toEqual(["false", "false", "false", "true", "false", "false"]);
  });

  it("un clic applique le type (onBlock), sans voler le focus de l'éditeur", () => {
    const { q, onBlock, onLine } = setupBlock("paragraph");
    const items = [...q('[data-testid="pill-block-menu"]')!.querySelectorAll<HTMLElement>("button")];
    for (const el of [q('[data-testid="pill-block-button"]')!, ...items]) {
      const down = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
      el.dispatchEvent(down);
      expect(down.defaultPrevented).toBe(true);
    }
    items[5].click();
    items[1].click();
    expect(onBlock.mock.calls).toEqual([["code"], ["h1"]]);
    expect(onLine).not.toHaveBeenCalled();
  });

  it("la liste est centrée sur le bouton (position relative à la pilule)", () => {
    const { q, store } = setupBlock("h2");
    const btn = q<HTMLButtonElement>('[data-testid="pill-block-button"]')!;
    Object.defineProperty(btn, "offsetLeft", { configurable: true, value: 250 });
    Object.defineProperty(btn, "offsetWidth", { configurable: true, value: 40 });
    // Mesure refaite quand le libellé (donc la largeur) du bouton change.
    store.set("block", "code");
    flushSync();
    expect(q('[data-testid="pill-block-menu"]')!.style.left).toBe("270px");
  });

  /** Pilule posée à `top`..`top + 42` (px, fenêtre) ; liste de `h` px de haut ; ouverture au survol. */
  function open(q: (sel: string) => HTMLElement | null, top: number, h = 200, how: "pointerenter" | "focusin" = "pointerenter") {
    const pill = q('[data-testid="format-pill"]')!;
    pill.getBoundingClientRect = () => ({ top, bottom: top + 42, left: 100, right: 500, width: 400, height: 42, x: 100, y: top, toJSON() {} }) as DOMRect;
    Object.defineProperty(q(".card")!, "scrollHeight", { configurable: true, value: h });
    q('[data-testid="pill-block"]')!.dispatchEvent(new Event(how, { bubbles: how === "focusin" }));
    flushSync();
    const menu = q('[data-testid="pill-block-menu"]')!;
    const card = q(".card")!;
    return { down: menu.classList.contains("down"), max: card.style.getPropertyValue("--menu-max"), capped: card.classList.contains("capped") };
  }

  it("se déplie vers l'extérieur : vers le haut quand la pilule est au-dessus", () => {
    const { q } = setupBlock("h2", false, { top: 60, bottom: 700 });
    expect(open(q, 400)).toEqual({ down: false, max: "", capped: false });
  });

  it("se déplie vers l'extérieur : vers le bas quand la pilule est sous la sélection", () => {
    const { q } = setupBlock("h2", true, { top: 60, bottom: 700 });
    expect(open(q, 300)).toEqual({ down: true, max: "", capped: false });
  });

  it("exception : pas la place au-dessus (barre d'onglets) → vers le bas", () => {
    // Pilule 40 px sous le haut du panneau : 206 px nécessaires au-dessus.
    const { q } = setupBlock("h2", false, { top: 60, bottom: 700 });
    expect(open(q, 100)).toEqual({ down: true, max: "", capped: false });
  });

  it("exception : pas la place sous la pilule (bas du panneau) → vers le haut", () => {
    const { q } = setupBlock("h2", true, { top: 60, bottom: 700 });
    expect(open(q, 600, 200, "focusin")).toEqual({ down: false, max: "", capped: false });
  });

  it("aucun côté ne suffit : le plus grand, hauteur bornée (la liste défile)", () => {
    // Au-dessus : 150 - 60 = 90 px ; dessous : 300 - 192 = 108 px ; besoin : 206 px.
    const { q } = setupBlock("h2", false, { top: 60, bottom: 300 });
    expect(open(q, 150)).toEqual({ down: true, max: "102px", capped: true });
  });

  it("borné par la fenêtre, même sans zone de panneau", () => {
    const { q } = setupBlock("h2", false);
    expect(open(q, 50)).toEqual({ down: true, max: "", capped: false });
    // Assez de place ensuite : la borne retombe.
    expect(open(q, 400)).toEqual({ down: false, max: "", capped: false });
  });
});

describe("FormatPill : entrée « Diagramme »", () => {
  it("après les 6 types, ouvre la galerie (onDiagram), jamais enfoncée ni « type courant »", () => {
    const onDiagram = vi.fn();
    const { q, onBlock } = setupBlock("code", false, undefined, onDiagram);
    const items = [...q('[data-testid="pill-block-menu"]')!.querySelectorAll<HTMLElement>("button")];
    expect(items.map((i) => i.textContent)).toEqual([...BLOCKS.map((b) => b.short + b.label), DIAGRAM.short + "Diagramme…"]);
    const diag = q('[data-testid="pill-block-diagram"]')!;
    expect(items[6]).toBe(diag);
    expect(diag.hasAttribute("aria-pressed")).toBe(false);
    const down = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    diag.dispatchEvent(down);
    expect(down.defaultPrevented).toBe(true); // focus de l'éditeur gardé
    diag.click();
    expect(onDiagram).toHaveBeenCalledTimes(1);
    expect(onBlock).not.toHaveBeenCalled();
    // Le bouton affiche toujours le type courant.
    expect(q('[data-testid="pill-block-button"]')!.getAttribute("aria-label")).toBe("{ } — Type de bloc : Bloc de code");
  });

  it("sans onDiagram : pas d'entrée", () => {
    const { q } = setupBlock("paragraph");
    expect(q('[data-testid="pill-block-diagram"]')).toBeNull();
    expect(q('[data-testid="pill-block-menu"]')!.querySelectorAll("button")).toHaveLength(BLOCKS.length);
  });
});

describe("FormatPill : entrée « Tableau… » (lot 8)", () => {
  it("après « Diagramme… » : ouvre la grille (onTable), jamais enfoncée ; focus de l'éditeur gardé", () => {
    const onDiagram = vi.fn();
    const onTable = vi.fn();
    const { q, onBlock } = setupBlock("paragraph", false, undefined, onDiagram, { onTable });
    const items = [...q('[data-testid="pill-block-menu"]')!.querySelectorAll<HTMLElement>("button")];
    expect(items.map((i) => i.textContent)).toEqual([...BLOCKS.map((b) => b.short + b.label), DIAGRAM.short + "Diagramme…", TABLE_INSERT.short + "Tableau…"]);
    const tbl = q<HTMLButtonElement>('[data-testid="pill-block-table"]')!;
    expect(items[7]).toBe(tbl);
    expect(tbl.hasAttribute("aria-pressed")).toBe(false);
    expect(tbl.getAttribute("aria-haspopup")).toBe("dialog");
    const down = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    tbl.dispatchEvent(down);
    expect(down.defaultPrevented).toBe(true);
    tbl.click();
    expect(onTable).toHaveBeenCalledTimes(1);
    expect(onDiagram).not.toHaveBeenCalled();
    expect(onBlock).not.toHaveBeenCalled();
  });

  it("lecture seule : entrées d'insertion désactivées", () => {
    const onDiagram = vi.fn();
    const onTable = vi.fn();
    const { q } = setupBlock("paragraph", false, undefined, onDiagram, { onTable, readOnly: true });
    const tbl = q<HTMLButtonElement>('[data-testid="pill-block-table"]')!;
    const diag = q<HTMLButtonElement>('[data-testid="pill-block-diagram"]')!;
    expect(tbl.disabled).toBe(true);
    expect(diag.disabled).toBe(true);
    tbl.click();
    diag.click();
    expect(onTable).not.toHaveBeenCalled();
    expect(onDiagram).not.toHaveBeenCalled();
  });

  it("curseur dans un bloc de code ou HTML (insertBlocked) : « Diagramme… » et « Tableau… » désactivées, types de bloc actifs", () => {
    const onDiagram = vi.fn();
    const onTable = vi.fn();
    const { q, onBlock } = setupBlock("code", false, undefined, onDiagram, { onTable, insertBlocked: true });
    const tbl = q<HTMLButtonElement>('[data-testid="pill-block-table"]')!;
    const diag = q<HTMLButtonElement>('[data-testid="pill-block-diagram"]')!;
    expect(tbl.disabled).toBe(true);
    expect(diag.disabled).toBe(true);
    expect(tbl.title).toContain("bloc de code");
    tbl.click();
    diag.click();
    expect(onTable).not.toHaveBeenCalled();
    expect(onDiagram).not.toHaveBeenCalled();
    const para = [...q('[data-testid="pill-block-menu"]')!.querySelectorAll<HTMLButtonElement>("button")][0];
    expect(para.disabled).toBe(false);
    para.click();
    expect(onBlock).toHaveBeenCalledWith("paragraph");
  });

  it("dans un tableau : sélecteur désactivé, pas d'entrée « Tableau… »", () => {
    const { q } = setupBlock("table", false, undefined, vi.fn(), { onTable: vi.fn() });
    expect(q('[data-testid="pill-block-table"]')).toBeNull();
  });

  it("sans onTable : pas d'entrée", () => {
    const { q } = setupBlock("paragraph", false, undefined, vi.fn());
    expect(q('[data-testid="pill-block-table"]')).toBeNull();
  });
});

describe("FormatPill : sélection dans un tableau (lot 6)", () => {
  it("sélecteur de type de bloc désactivé, sans liste ; listes désactivées ; formats en ligne actifs", () => {
    const { store, q, onLine } = setupBlock("table", false, undefined, vi.fn());
    const btn = q<HTMLButtonElement>('[data-testid="pill-block-button"]')!;
    expect(btn.disabled).toBe(true);
    expect(btn.getAttribute("aria-label")).toContain("Tableau");
    expect(q('[data-testid="pill-block-menu"]')).toBeNull();
    expect(q('[data-testid="pill-block-diagram"]')).toBeNull();
    const bullets = q<HTMLButtonElement>('[aria-label="Liste à puces"]')!;
    expect(bullets.disabled).toBe(true);
    bullets.click();
    expect(onLine).not.toHaveBeenCalled();
    expect(q<HTMLButtonElement>('[aria-label="Gras"]')!.disabled).toBe(false);
    store.set("block", "paragraph");
    flushSync();
    expect(btn.disabled).toBe(false);
    expect(q('[data-testid="pill-block-menu"]')).not.toBeNull();
    expect(bullets.disabled).toBe(false);
  });
});

describe("FormatPill : transitions entre les modes (mise en forme ↔ IA)", () => {
  it("l'orbe ouvre le mode IA en fondu, la pilule change de largeur en douceur ; Retour fait l'inverse", async () => {
    // Largeur mesurée (jsdom n'a pas de mise en page) : 30 px par bouton visible, 70 px par libellé.
    const desc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetWidth");
    Object.defineProperty(HTMLElement.prototype, "offsetWidth", {
      configurable: true,
      get(this: HTMLElement) {
        if (!this.matches('[data-testid="format-pill"]')) return 0;
        // Boutons du contenu dans le flux, hors du « ⋯ » replié.
        const btns = [...this.querySelectorAll(":scope > .stage:not([style*='absolute']) button")].filter((b) => !b.closest(".more, .menu"));
        return 8 + btns.reduce((w, b) => w + (b.classList.contains("txt") ? 70 : 30), 0);
      },
    });
    cleanup.push(() => desc && Object.defineProperty(HTMLElement.prototype, "offsetWidth", desc));
    const cmp = mount(FormatPill, {
      target: document.body,
      props: { x: 300, y: 200, active: NO_MARKS, onInline: vi.fn(), onLine: vi.fn(), onBlock: vi.fn(), onComment: vi.fn(), onAi: vi.fn() },
    });
    cleanup.push(() => unmount(cmp));
    flushSync();
    // Position posée (double requestAnimationFrame) : les changements suivants sont animés.
    await new Promise((r) => setTimeout(r, 60));
    const pill = document.querySelector<HTMLElement>('[data-testid="format-pill"]')!;
    const left0 = pill.style.left;
    frames = [];

    document.querySelector<HTMLButtonElement>('[data-testid="pill-ai"]')!.click();
    flushSync();
    // Contenu sortant retiré du flux (absolu) le temps de s'effacer ; nouveau contenu présent.
    const stages = [...pill.querySelectorAll<HTMLElement>(":scope > .stage")];
    expect(stages).toHaveLength(2);
    expect(stages[0].style.position).toBe("absolute");
    expect(stages[0].querySelector('[data-testid="pill-ai"]')).not.toBeNull();
    expect(stages[1].querySelector('[data-testid="pill-ai-menu"]')).not.toBeNull();
    // Morph : largeur de départ (mise en forme) → largeur d'arrivée (actions IA).
    const morph = frames.find((f) => f.length === 2 && "width" in f[0]);
    expect(morph).toBeDefined();
    expect(parseFloat(String(morph![0].width))).toBeLessThan(parseFloat(String(morph![1].width)));
    // Pas de saut : la pilule reste centrée au même endroit.
    expect(pill.style.left).toBe(left0);
    // Fin de l'effacement (animations simulées, terminées à la tâche suivante).
    await vi.waitFor(() => expect(pill.querySelectorAll(":scope > .stage")).toHaveLength(1));
    // Fondus (opacité) demandés pour la sortie et l'entrée.
    expect(frames.some((f) => f.some((k) => "opacity" in k))).toBe(true);
    expect(pill.querySelectorAll(":scope > .stage")).toHaveLength(1);
    expect(pill.style.overflow).toBe("");

    frames = [];
    document.querySelector<HTMLButtonElement>('[data-testid="pill-ai-back"]')!.click();
    flushSync();
    const back = frames.find((f) => f.length === 2 && "width" in f[0]);
    expect(back).toBeDefined();
    expect(parseFloat(String(back![0].width))).toBeGreaterThan(parseFloat(String(back![1].width)));
    await vi.waitFor(() => expect(document.querySelector('[data-testid="pill-ai-menu"]')).toBeNull());
    expect(document.querySelector('[data-testid="pill-ai"]')).not.toBeNull();
  });
});
