// @vitest-environment jsdom
// Sélecteur d'icône (EmojiPicker.svelte) monté dans jsdom : jeu complet chargé à
// la demande, grille virtualisée, recherche, teinte, choix renvoyé à `onPick`.
import { afterEach, describe, expect, it, vi } from "vitest";
import { flushSync, mount, unmount } from "svelte";
import EmojiPicker from "../../components/EmojiPicker.svelte";
import { loadEmojiCategories } from "../emoji";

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
  document.body.innerHTML = "";
  localStorage.clear();
});

async function setup() {
  const onPick = vi.fn();
  const cmp = mount(EmojiPicker, { target: document.body, props: { onPick, onRemove: vi.fn(), onClose: vi.fn() } });
  cleanup.push(() => unmount(cmp));
  await loadEmojiCategories();
  await Promise.resolve();
  flushSync();
  return { onPick };
}

const emojiButtons = () => [...document.querySelectorAll<HTMLButtonElement>("button[data-emoji]")];
const input = () => document.querySelector<HTMLInputElement>('input[type="search"]')!;
const scroller = () => document.querySelector<HTMLDivElement>('[data-testid="emoji-scroll"]')!;

function type(q: string) {
  input().value = q;
  input().dispatchEvent(new Event("input", { bubbles: true }));
  flushSync();
}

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

  it("Entrée choisit le premier résultat", async () => {
    const { onPick } = await setup();
    type("drapeau france");
    input().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    expect(onPick).toHaveBeenCalledWith("🇫🇷", expect.anything());
  });

  it("aucun résultat : message", async () => {
    await setup();
    type("zzqqxx");
    expect(emojiButtons().length).toBe(0);
    expect(document.body.textContent).toContain("Aucun résultat");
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
});
