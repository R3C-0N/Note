// @vitest-environment jsdom
// Sélecteur d'icône (EmojiPicker.svelte) monté dans jsdom : jeu complet chargé à
// la demande, grille virtualisée, recherche, teinte, Échap, placement dans la
// fenêtre, choix renvoyé à `onPick`. Plus la détection des drapeaux (canvas simulé).
import { afterEach, describe, expect, it, vi } from "vitest";
import { flushSync, mount, unmount } from "svelte";
import EmojiPicker from "../../components/EmojiPicker.svelte";
import { flagsSupported, loadEmojiCategories } from "../emoji";

// Même contournement que format-toolbar.test.ts : version « browser » de Svelte (mount).
const { browserEntry } = vi.hoisted(() => ({
  async browserEntry(spec: "svelte") {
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

let cleanup: (() => void)[] = [];
afterEach(() => {
  cleanup.forEach((f) => f());
  cleanup = [];
  vi.restoreAllMocks();
  document.body.innerHTML = "";
  localStorage.clear();
});

async function setup() {
  const onPick = vi.fn();
  const onClose = vi.fn();
  const cmp = mount(EmojiPicker, { target: document.body, props: { onPick, onRemove: vi.fn(), onClose } });
  cleanup.push(() => unmount(cmp));
  await loadEmojiCategories();
  await Promise.resolve();
  flushSync();
  return { onPick, onClose };
}

const emojiButtons = () => [...document.querySelectorAll<HTMLButtonElement>("button[data-emoji]")];
const input = () => document.querySelector<HTMLInputElement>('input[type="search"]')!;
const scroller = () => document.querySelector<HTMLDivElement>('[data-testid="emoji-scroll"]')!;
const panel = () => document.querySelector<HTMLDivElement>('[data-testid="emoji-picker"]')!;

function type(q: string) {
  input().value = q;
  input().dispatchEvent(new Event("input", { bubbles: true }));
  flushSync();
}
function key(k: string) {
  input().dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true }));
  flushSync();
}
const rect = (top: number, h: number, x = 0) => ({ x, y: top, left: x, top, width: 300, height: h, right: x + 300, bottom: top + h, toJSON() {} }) as DOMRect;

describe("EmojiPicker", () => {
  it("affiche suggestions + 9 catégories, sans tout mettre dans le DOM", async () => {
    await setup();
    const tabs = document.querySelectorAll('[role="tab"]');
    expect(tabs.length).toBe(10);
    expect(tabs[0].getAttribute("aria-selected")).toBe("true");
    // ~1900 emoji au total, mais seules les lignes visibles sont rendues.
    const n = emojiButtons().length;
    expect(n).toBeGreaterThan(32);
    expect(n).toBeLessThan(150);
    expect(parseFloat(document.querySelector<HTMLElement>(".extent")!.style.height)).toBeGreaterThan(8000);
  });

  it("onglet : saute à la catégorie et rend ses emoji", async () => {
    await setup();
    document.querySelector<HTMLButtonElement>('[role="tab"][aria-label="Drapeaux"]')!.click();
    flushSync();
    expect(scroller().scrollTop).toBeGreaterThan(0);
    expect(document.querySelector('[role="tab"][aria-label="Drapeaux"]')!.getAttribute("aria-selected")).toBe("true");
    expect(emojiButtons().some((b) => b.dataset.emoji === "🏁")).toBe(true);
  });

  it("recherche française puis clic : renvoie l'emoji choisi", async () => {
    const { onPick } = await setup();
    type("chien");
    expect(document.querySelectorAll('[role="tab"]').length).toBe(0);
    const dog = emojiButtons().find((b) => b.dataset.emoji === "🐶")!;
    expect(dog.getAttribute("aria-label")).toBe("tête de chien");
    dog.click();
    expect(onPick).toHaveBeenCalledWith("🐶", expect.anything());
  });

  it("Entrée choisit le premier résultat, depuis la grille même si les teintes sont ouvertes", async () => {
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
      return rect(0, 34, (this as HTMLElement).dataset?.emoji === "🚀" ? 42 : 7);
    });
    const { onPick } = await setup();
    document.querySelector<HTMLButtonElement>('button[aria-label="Teinte de peau"]')!.click();
    flushSync();
    expect(document.querySelector(".tones .emo")).toBeTruthy();
    type("fusée");
    key("Enter");
    expect(onPick).toHaveBeenCalledTimes(1);
    const [e, from] = onPick.mock.calls[0];
    expect(e).toBe("🚀");
    // Point de départ de l'envol : le bouton 🚀 de la grille, pas un échantillon de teinte.
    expect(from.x).toBe(42);
  });

  it("aucun résultat : message", async () => {
    await setup();
    type("zzqqxx");
    expect(emojiButtons().length).toBe(0);
    expect(document.body.textContent).toContain("Aucun résultat");
  });

  it("Échap vide d'abord la recherche, puis ferme", async () => {
    const { onClose } = await setup();
    type("chien");
    key("Escape");
    expect(input().value).toBe("");
    expect(onClose).not.toHaveBeenCalled();
    expect(document.querySelectorAll('[role="tab"]').length).toBe(10);
    key("Escape");
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("démonté aussitôt : le clic extérieur n'est pas écouté (minuterie annulée)", async () => {
    const add = vi.spyOn(document, "addEventListener");
    const cmp = mount(EmojiPicker, { target: document.body, props: { onPick: vi.fn(), onRemove: vi.fn(), onClose: vi.fn() } });
    flushSync();
    unmount(cmp);
    await new Promise((r) => setTimeout(r, 5));
    expect(add.mock.calls.some(([t]) => t === "mousedown")).toBe(false);
  });

  it("teinte de peau : appliquée, mémorisée, renvoyée telle quelle (séquence ZWJ comprise)", async () => {
    const { onPick } = await setup();
    document.querySelector<HTMLButtonElement>('button[aria-label="Teinte de peau"]')!.click();
    flushSync();
    document.querySelector<HTMLButtonElement>('[role="radio"][aria-label="Teinte 4"]')!.click();
    flushSync();
    expect(localStorage.getItem("note.emojiTone")).toBe("4");
    type("se tenant la main");
    const b = emojiButtons().find((x) => x.dataset.emoji === "🧑🏾‍🤝‍🧑🏾")!;
    expect(b).toBeTruthy();
    b.click();
    expect(onPick).toHaveBeenCalledWith("🧑🏾‍🤝‍🧑🏾", expect.anything());
  });

  it("reste dans la fenêtre : remonte s'il dépasse en bas, sans passer au-dessus du haut", async () => {
    const H = 420;
    let naturalTop = 400;
    vi.spyOn(window, "innerHeight", "get").mockReturnValue(600);
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
      const el = this as HTMLElement;
      if (el.dataset?.testid !== "emoji-picker") return rect(0, 0);
      const top = naturalTop + (parseFloat(el.style.marginTop) || 0);
      return rect(top, H);
    });
    await setup();
    // bas naturel 820 > 600 - 8 : remonte de 228 px.
    expect(panel().style.marginTop).toBe("-228px");
    // Fenêtre trop basse pour tout montrer : collé à 8 px du haut, pas plus haut.
    naturalTop = 100;
    vi.spyOn(window, "innerHeight", "get").mockReturnValue(400);
    window.dispatchEvent(new Event("resize"));
    flushSync();
    expect(panel().style.marginTop).toBe("-92px");
    // Assez de place : aucun décalage.
    vi.spyOn(window, "innerHeight", "get").mockReturnValue(1000);
    window.dispatchEvent(new Event("resize"));
    flushSync();
    expect(panel().style.marginTop).toBe("");
  });
});

/** Canvas 2D simulé : `pixels(texte)` donne la couleur des pixels dessinés pour ce texte. */
function fakeCanvas(pixels: (text: string) => [number, number, number] | null) {
  let last = "";
  const ctx = {
    font: "",
    textBaseline: "",
    fillStyle: "",
    clearRect() {
      last = "";
    },
    fillText(t: string) {
      last = t;
    },
    getImageData(_x: number, _y: number, w: number, h: number) {
      const data = new Uint8ClampedArray(w * h * 4);
      const c = pixels(last);
      if (c) for (let i = 0; i < 40; i++) data.set([...c, 255], (100 + i) * 4);
      return { data };
    },
  };
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(ctx as unknown as CanvasRenderingContext2D);
}

describe("flagsSupported (canvas simulé)", () => {
  const SMILE: [number, number, number] = [255, 200, 40];

  it("drapeau dessiné en couleur : pris en charge", () => {
    fakeCanvas((t) => (t === "😀" ? SMILE : [0, 85, 164]));
    expect(flagsSupported()).toBe(true);
  });

  it("drapeau en lettres « FR » monochromes (Windows) : non pris en charge", () => {
    fakeCanvas((t) => (t === "😀" ? SMILE : [0, 0, 0]));
    expect(flagsSupported()).toBe(false);
  });

  it("lettres grises anticrénelées : toujours non pris en charge", () => {
    fakeCanvas((t) => (t === "😀" ? SMILE : [120, 120, 120]));
    expect(flagsSupported()).toBe(false);
  });

  it("canvas sans emoji couleur (témoin 😀 monochrome) ou absent : on garde les drapeaux", () => {
    fakeCanvas(() => [0, 0, 0]);
    expect(flagsSupported()).toBe(true);
    vi.restoreAllMocks();
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    expect(flagsSupported()).toBe(true);
  });
});

describe("EmojiPicker ancré (arbre)", () => {
  async function anchored(anchorEl: () => Element | null) {
    const onClose = vi.fn();
    const cmp = mount(EmojiPicker, { target: document.body, props: { onPick: vi.fn(), onRemove: vi.fn(), onClose, anchor: anchorEl } });
    cleanup.push(() => unmount(cmp));
    flushSync();
    return { onClose };
  }
  function iconAt(top: number) {
    const b = document.createElement("button");
    b.getBoundingClientRect = () => rect(top, 28, 30);
    document.body.appendChild(b);
    return b;
  }

  it("flottant (fixed) dans la fenêtre, marqué data-floating, sous l'icône", async () => {
    const b = iconAt(100);
    await anchored(() => b);
    const p = panel();
    expect(p.classList.contains("floating")).toBe(true);
    expect(p.hasAttribute("data-floating")).toBe(true);
    expect(p.dataset.side).toBe("below");
    expect(p.style.left).toBe("30px");
    expect(p.style.visibility).toBe("");
  });

  it("défilement : refermé seulement pour un conteneur de l'ancre (arbre) ou le document", async () => {
    const tree = document.createElement("div");
    document.body.appendChild(tree);
    const b = iconAt(100);
    tree.appendChild(b);
    const { onClose } = await anchored(() => b);
    scroller().dispatchEvent(new Event("scroll")); // sa propre grille
    const editor = document.createElement("div"); // éditeur, barre d'onglets…
    document.body.appendChild(editor);
    editor.dispatchEvent(new Event("scroll"));
    expect(onClose).not.toHaveBeenCalled();
    tree.dispatchEvent(new Event("scroll"));
    expect(onClose).toHaveBeenCalledTimes(1);
    document.dispatchEvent(new Event("scroll"));
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it("focus : dans la recherche après placement, rendu à l'icône à la fermeture", async () => {
    const b = iconAt(100);
    b.focus();
    const onClose = vi.fn();
    const cmp = mount(EmojiPicker, { target: document.body, props: { onPick: vi.fn(), onRemove: vi.fn(), onClose, anchor: () => b } });
    flushSync();
    expect(document.activeElement).toBe(input());
    key("Escape");
    expect(onClose).toHaveBeenCalledTimes(1);
    unmount(cmp);
    flushSync();
    expect(document.activeElement).toBe(b);
  });

  it("focus parti ailleurs avant la fermeture : laissé où il est", async () => {
    const b = iconAt(100);
    const other = document.createElement("button");
    document.body.appendChild(other);
    const cmp = mount(EmojiPicker, { target: document.body, props: { onPick: vi.fn(), onRemove: vi.fn(), onClose: vi.fn(), anchor: () => b } });
    flushSync();
    other.focus();
    unmount(cmp);
    flushSync();
    expect(document.activeElement).toBe(other);
  });

  it("appui sur l'ancre : pas de fermeture par le clic extérieur (le clic de l'icône s'en charge)", async () => {
    const b = iconAt(100);
    const { onClose } = await anchored(() => b);
    await new Promise((r) => setTimeout(r, 5));
    b.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    expect(onClose).not.toHaveBeenCalled();
    document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("ancré : pas d'écouteur resize (placement suivi par image)", async () => {
    const add = vi.spyOn(window, "addEventListener");
    const b = iconAt(100);
    await anchored(() => b);
    expect(add.mock.calls.some(([t]) => t === "resize")).toBe(false);
  });

  it("ancre retirée du DOM : refermé", async () => {
    const b = iconAt(100);
    const { onClose } = await anchored(() => b);
    b.remove();
    await new Promise((r) => requestAnimationFrame(() => r(null)));
    expect(onClose).toHaveBeenCalled();
  });

  it("sans ancre : focus dans la recherche dès le montage", async () => {
    await setup();
    expect(document.activeElement).toBe(input());
  });

  it("sans ancre : placement par style comme avant (pas flottant)", async () => {
    await setup();
    expect(panel().classList.contains("floating")).toBe(false);
    expect(panel().hasAttribute("data-floating")).toBe(false);
  });
});
