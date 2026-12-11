// @vitest-environment jsdom
// Sélecteur d'icône d'un dossier de l'arbre (TreeItem monté dans jsdom) : un seul
// panneau flottant dans `body`, choix enregistré, aucun nœud orphelin après
// fermeture ou destruction de la ligne, clic sur l'icône = bascule (pas de double).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushSync, mount, unmount } from "svelte";
import type { TreeNode } from "../api";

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

const fake = vi.hoisted(() => ({
  app: {
    W: "W",
    expanded: [] as string[],
    setIcon: (_id: string, _e: string, _W?: string) => Promise.resolve(true),
    toggleExpanded: (_id: string) => {},
    openPage: () => {},
    activateAttachment: () => {},
  },
}));
vi.mock("../app.svelte", () => ({ app: fake.app, motionReduced: () => true }));

import TreeItem from "../../components/TreeItem.svelte";
import type { TreeDrag } from "../treeDrag.svelte";

const folder: TreeNode = {
  id: "F", title: "Dossier", icon: "📁", parentId: null, sortOrder: 0, createdAt: "", updatedAt: "",
  isFavorite: false, isFolder: true, relativePath: "Dossier", childCount: 0, children: [], attachment: null,
};
const drag = { dragId: null, hintFor: () => undefined, down: () => {} } as unknown as TreeDrag;

let cmp: ReturnType<typeof mount> | null = null;
let target: HTMLElement;
const pickers = () => document.body.querySelectorAll('[data-testid="emoji-picker"]');
const icon = () => target.querySelector<HTMLButtonElement>(".emobtn")!;

/** Clic réel sur l'icône : mousedown (écouté par le panneau ouvert) puis click. */
function clickIcon() {
  icon().dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
  icon().click();
  flushSync();
}

beforeEach(() => {
  document.body.innerHTML = "";
  fake.app.setIcon = vi.fn(() => Promise.resolve(true));
  target = document.createElement("div");
  document.body.appendChild(target);
  cmp = mount(TreeItem, { target, props: { node: folder, depth: 0, activeId: null, onMenu: () => {}, drag } });
  flushSync();
});
afterEach(() => {
  if (cmp) unmount(cmp);
  cmp = null;
  document.body.innerHTML = "";
});

describe("sélecteur d'icône d'un dossier de l'arbre", () => {
  it("clic sur l'icône : un seul panneau, flottant, hors de la ligne ; aria-expanded suit", async () => {
    expect(icon().getAttribute("aria-haspopup")).toBe("dialog");
    expect(icon().getAttribute("aria-expanded")).toBe("false");
    clickIcon();
    expect(pickers()).toHaveLength(1);
    const p = pickers()[0] as HTMLElement;
    expect(p.hasAttribute("data-floating")).toBe(true);
    expect(target.contains(p)).toBe(false);
    expect(icon().getAttribute("aria-expanded")).toBe("true");
  });

  it("second clic sur l'icône (panneau ouvert, clic extérieur armé) : refermé, pas rouvert ; pas de double montage", async () => {
    clickIcon();
    await new Promise((r) => setTimeout(r, 5)); // écouteur de clic extérieur posé
    clickIcon();
    expect(pickers()).toHaveLength(0);
    expect(document.body.children).toHaveLength(1);
    // Double clic rapide (clic extérieur pas encore armé) : ouvre puis referme, jamais deux.
    clickIcon();
    expect(pickers()).toHaveLength(1);
    clickIcon();
    expect(pickers()).toHaveLength(0);
    expect(document.body.children).toHaveLength(1);
  });

  it("choix d'un emoji : icône enregistrée, panneau retiré sans nœud orphelin, focus rendu à l'icône", async () => {
    clickIcon();
    const before = document.body.children.length;
    expect(before).toBe(2); // ligne + racine du panneau
    const btn = document.body.querySelector<HTMLButtonElement>("button[data-emoji]")!;
    btn.click();
    flushSync();
    expect(fake.app.setIcon).toHaveBeenCalledWith("F", btn.dataset.emoji, "W");
    expect(pickers()).toHaveLength(0);
    expect(document.body.children).toHaveLength(1);
    expect(document.activeElement).toBe(icon());
  });

  it("Échap : refermé, focus rendu à l'icône", async () => {
    icon().focus();
    clickIcon();
    expect(document.activeElement?.getAttribute("type")).toBe("search");
    document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    flushSync();
    expect(pickers()).toHaveLength(0);
    expect(document.activeElement).toBe(icon());
  });

  it("ligne détruite (repli du panneau, dossier supprimé) : panneau retiré, rien d'orphelin", async () => {
    clickIcon();
    expect(pickers()).toHaveLength(1);
    unmount(cmp!);
    cmp = null;
    flushSync();
    expect(pickers()).toHaveLength(0);
    expect(document.body.children).toHaveLength(1); // la cible vide
    expect(target.children).toHaveLength(0);
  });
});
