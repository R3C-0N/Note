// @vitest-environment jsdom
// Icône d'une page de l'arbre (TreeItem monté dans jsdom) : clic sur l'icône = sélecteur
// flottant sans ouvrir la note ; clic sur le nom = ouverture comme avant ; « Retirer »
// remet l'icône de page par défaut ; « Suggérer » seulement si l'assistant est activé ;
// « Changer l'icône… » du menu (openIconPicker) ouvre le même sélecteur.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushSync, mount, unmount } from "svelte";
import { DEFAULT_PAGE_ICON, type TreeNode } from "../api";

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
    openPage: (_id: string, _o?: unknown) => {},
    activateAttachment: () => {},
  },
  ai: {
    inlineAvailable: true,
    ensureConsent: () => Promise.resolve(true),
    run: (_req: unknown, _h: unknown) => ({ requestId: "r", cancel: () => {} }),
  },
}));
vi.mock("../app.svelte", () => ({ app: fake.app, motionReduced: () => true }));
vi.mock("../ai/service.svelte", () => ({ ai: fake.ai }));

import TreeItem, { openIconPicker } from "../../components/TreeItem.svelte";
import type { TreeDrag } from "../treeDrag.svelte";

const page: TreeNode = {
  id: "P", title: "Recette", icon: "📄", parentId: null, sortOrder: 0, createdAt: "", updatedAt: "",
  isFavorite: false, isFolder: false, relativePath: "Recette.md", childCount: 0, children: [], attachment: null,
};
const drag = { dragId: null, hintFor: () => undefined, down: () => {} } as unknown as TreeDrag;

let cmp: ReturnType<typeof mount> | null = null;
let target: HTMLElement;
const pickers = () => document.body.querySelectorAll('[data-testid="emoji-picker"]');
const icon = () => target.querySelector<HTMLButtonElement>(".picbtn")!;
const nameBtn = () => target.querySelector<HTMLButtonElement>(".pagebtn")!;

function setup(node: TreeNode = page) {
  target = document.createElement("div");
  document.body.appendChild(target);
  cmp = mount(TreeItem, { target, props: { node, depth: 1, activeId: null, onMenu: () => {}, drag } });
  flushSync();
}

beforeEach(() => {
  document.body.innerHTML = "";
  fake.app.setIcon = vi.fn(() => Promise.resolve(true));
  fake.app.openPage = vi.fn();
  fake.ai.inlineAvailable = true;
});
afterEach(() => {
  if (cmp) unmount(cmp);
  cmp = null;
  document.body.innerHTML = "";
});

describe("icône d'une page de l'arbre", () => {
  it("bouton accessible, distinct du nom", () => {
    setup();
    expect(icon().getAttribute("aria-label")).toBe("Changer l'icône de Recette");
    expect(icon().getAttribute("aria-haspopup")).toBe("dialog");
    expect(icon().getAttribute("aria-expanded")).toBe("false");
    expect(nameBtn().contains(icon())).toBe(false);
  });

  it("clic sur l'icône : sélecteur flottant hors de la ligne, la note n'est pas ouverte", () => {
    setup();
    icon().click();
    flushSync();
    expect(pickers()).toHaveLength(1);
    const p = pickers()[0] as HTMLElement;
    expect(p.hasAttribute("data-floating")).toBe(true);
    expect(target.contains(p)).toBe(false);
    expect(icon().getAttribute("aria-expanded")).toBe("true");
    expect(fake.app.openPage).not.toHaveBeenCalled();
  });

  it("clic sur le nom : ouvre la note, pas de sélecteur", () => {
    setup();
    nameBtn().click();
    flushSync();
    expect(fake.app.openPage).toHaveBeenCalledWith("P", { newTab: undefined });
    expect(pickers()).toHaveLength(0);
  });

  it("choix d'un emoji : icône de la page enregistrée, panneau refermé", () => {
    setup();
    icon().click();
    flushSync();
    const btn = document.body.querySelector<HTMLButtonElement>("button[data-emoji]")!;
    btn.click();
    flushSync();
    expect(fake.app.setIcon).toHaveBeenCalledWith("P", btn.dataset.emoji, "W");
    expect(pickers()).toHaveLength(0);
  });

  it("« Retirer » : icône de page par défaut (pas celle d'un dossier)", () => {
    setup();
    icon().click();
    flushSync();
    const retirer = [...document.body.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.trim() === "Retirer")!;
    retirer.click();
    flushSync();
    expect(fake.app.setIcon).toHaveBeenCalledWith("P", DEFAULT_PAGE_ICON);
  });

  it("« Suggérer » : présent si l'assistant est disponible, absent sinon", () => {
    setup();
    icon().click();
    flushSync();
    expect(document.body.querySelector('[data-testid="emoji-suggest"]')).not.toBeNull();
    icon().click();
    flushSync();
    fake.ai.inlineAvailable = false;
    icon().click();
    flushSync();
    expect(pickers()).toHaveLength(1);
    expect(document.body.querySelector('[data-testid="emoji-suggest"]')).toBeNull();
  });

  it("menu « Changer l'icône… » (openIconPicker) : ouvre le sélecteur de cette ligne seulement", () => {
    setup();
    openIconPicker("autre");
    flushSync();
    expect(pickers()).toHaveLength(0);
    openIconPicker("P");
    flushSync();
    expect(pickers()).toHaveLength(1);
    expect(icon().getAttribute("aria-expanded")).toBe("true");
  });
});
