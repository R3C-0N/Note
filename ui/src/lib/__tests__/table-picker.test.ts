// @vitest-environment jsdom
// Grille de taille de l'entrée « Tableau… » (lot 8) : survol, clavier, Échap,
// libellés et rôles ARIA ; ouverture pour un éditeur (`openTablePicker`).
import { afterEach, describe, expect, it, vi } from "vitest";
import { flushSync, mount, unmount } from "svelte";
import { EditorView } from "@codemirror/view";
import { EditorState } from "@codemirror/state";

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

import TableSizePicker, { PICKER_MAX, PICKER_SHOWN, PICKER_START } from "../../components/TableSizePicker.svelte";
import { openTablePicker } from "../markdown/table/picker";
import { closeWindows, openWindowCount } from "../markdown/mermaid/registry";

let cleanup: (() => void)[] = [];
afterEach(() => {
  cleanup.forEach((f) => f());
  cleanup = [];
  document.body.innerHTML = "";
});

const ANCHOR = { left: 100, right: 101, top: 100, bottom: 118 };

function setup() {
  const onPick = vi.fn();
  const onClose = vi.fn();
  const cmp = mount(TableSizePicker, { target: document.body, props: { anchor: ANCHOR, onPick, onClose } });
  cleanup.push(() => unmount(cmp));
  flushSync();
  const q = <T extends Element = HTMLElement>(sel: string) => document.querySelector<T & HTMLElement>(sel);
  const grid = q('[data-testid="table-size-grid"]')!;
  const label = () => q('[data-testid="table-size-label"]')!.textContent;
  const rows = () => grid.querySelectorAll('[role="row"]').length;
  const cols = () => grid.querySelector('[role="row"]')!.querySelectorAll('[role="gridcell"]').length;
  const cell = (r: number, c: number) => grid.querySelector<HTMLElement>(`[data-r="${r}"][data-c="${c}"]`)!;
  const active = () => document.getElementById(grid.getAttribute("aria-activedescendant")!)!;
  return { onPick, onClose, q, grid, label, rows, cols, cell, active };
}

function key(k: string, target: EventTarget = document.activeElement ?? document.body) {
  const e = new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true });
  target.dispatchEvent(e);
  flushSync();
  return e;
}

describe("TableSizePicker", () => {
  it("rôles et libellés : fenêtre, grille 8 × 8 focalisée, 3 × 3 au départ", () => {
    const { q, grid, label, rows, cols, active } = setup();
    expect(q('[role="dialog"]')!.getAttribute("aria-label")).toBe("Insérer un tableau");
    expect(grid.getAttribute("role")).toBe("grid");
    expect(grid.getAttribute("aria-label")).toContain("en-tête compris");
    expect(document.activeElement).toBe(grid);
    expect([rows(), cols()]).toEqual([PICKER_SHOWN, PICKER_SHOWN]);
    expect(PICKER_START).toEqual({ rows: 3, cols: 3 });
    expect(label()).toBe("3 × 3");
    expect(active().getAttribute("aria-label")).toBe("3 lignes × 3 colonnes");
    expect(active().getAttribute("aria-selected")).toBe("true");
    expect(grid.querySelectorAll(".cell.on")).toHaveLength(9);
    // Annonce unique : nom de la cellule courante ; libellé visible ni région live ni description.
    expect(q('[role="dialog"]')!.getAttribute("aria-modal")).toBe("true");
    expect(q('[data-testid="table-size-label"]')!.getAttribute("aria-hidden")).toBe("true");
    expect(q("[aria-live]")).toBeNull();
    expect(grid.hasAttribute("aria-describedby")).toBe(false);
    // Jamais masquée par `visibility` (le focus y échouerait) : au pire transparente avant placement.
    expect(q<HTMLElement>('[role="dialog"]')!.style.visibility).toBe("");
  });

  it("survol : taille et surbrillance suivent la souris ; clic : insertion de cette taille", () => {
    const { onPick, label, cell, grid } = setup();
    cell(2, 4).dispatchEvent(new MouseEvent("mouseenter"));
    flushSync();
    expect(label()).toBe("2 × 4");
    expect(grid.querySelectorAll(".cell.on")).toHaveLength(8);
    expect(cell(1, 1).getAttribute("aria-label")).toBe("1 ligne × 1 colonne");
    const down = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    cell(2, 4).dispatchEvent(down);
    expect(down.defaultPrevented).toBe(true); // focus gardé dans la grille
    cell(2, 4).click();
    expect(onPick).toHaveBeenCalledWith(2, 4);
  });

  it("bord approché : la grille s'étend d'une ligne / colonne, jusqu'à 10 × 10", () => {
    const { label, rows, cols, cell } = setup();
    cell(8, 8).dispatchEvent(new MouseEvent("mouseenter"));
    flushSync();
    expect([rows(), cols()]).toEqual([9, 9]);
    cell(9, 9).dispatchEvent(new MouseEvent("mouseenter"));
    flushSync();
    expect([rows(), cols()]).toEqual([PICKER_MAX, PICKER_MAX]);
    cell(10, 10).dispatchEvent(new MouseEvent("mouseenter"));
    flushSync();
    expect([rows(), cols()]).toEqual([PICKER_MAX, PICKER_MAX]);
    expect(label()).toBe("10 × 10");
  });

  it("clavier : flèches (bornées 1…10), Origine / Fin, Entrée insère", () => {
    const { onPick, label, active } = setup();
    expect(key("ArrowRight").defaultPrevented).toBe(true);
    expect(label()).toBe("3 × 4");
    key("ArrowDown");
    expect(label()).toBe("4 × 4");
    expect(active().getAttribute("aria-label")).toBe("4 lignes × 4 colonnes");
    for (let i = 0; i < 12; i++) key("ArrowUp");
    for (let i = 0; i < 12; i++) key("ArrowLeft");
    expect(label()).toBe("1 × 1");
    for (let i = 0; i < 12; i++) key("ArrowDown");
    expect(label()).toBe("10 × 1");
    key("End");
    expect(label()).toBe(`10 × ${PICKER_SHOWN}`);
    key("Home");
    expect(label()).toBe("10 × 1");
    key("Enter");
    expect(onPick).toHaveBeenCalledWith(10, 1);
  });

  it("Espace insère ; Tab reste dans la grille", () => {
    const { onPick, grid } = setup();
    expect(key("Tab").defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(grid);
    key(" ");
    expect(onPick).toHaveBeenCalledWith(3, 3);
  });

  it("Échap ou clic hors de la grille : fermeture, rien d'inséré", () => {
    const { onPick, onClose } = setup();
    const e = key("Escape");
    expect(e.defaultPrevented).toBe(true);
    expect(onClose).toHaveBeenCalledTimes(1);
    document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    expect(onClose).toHaveBeenCalledTimes(2);
    expect(onPick).not.toHaveBeenCalled();
  });
});

describe("openTablePicker", () => {
  function view() {
    const parent = document.body.appendChild(document.createElement("div"));
    const v = new EditorView({ parent, state: EditorState.create({ doc: "texte" }) });
    cleanup.push(() => v.destroy());
    return v;
  }

  it("monte la grille près du curseur ; Entrée : fermée puis taille rendue ; une seule à la fois", () => {
    const v = view();
    const onPick = vi.fn();
    const close = openTablePicker(v, onPick);
    flushSync();
    expect(close).not.toBeNull();
    expect(document.querySelectorAll('[data-testid="table-size-picker"]')).toHaveLength(1);
    expect(openTablePicker(v, vi.fn())).toBeNull(); // déjà ouverte
    expect(openWindowCount(v)).toBe(1);
    key("Enter");
    expect(onPick).toHaveBeenCalledWith(3, 3);
    expect(document.querySelector('[data-testid="table-size-picker"]')).toBeNull();
    expect(openWindowCount(v)).toBe(0);
  });

  it("Échap : fermée, focus rendu à l'éditeur ; éditeur détruit : fermée avec lui", () => {
    const v = view();
    const onPick = vi.fn();
    openTablePicker(v, onPick);
    flushSync();
    key("Escape");
    expect(document.querySelector('[data-testid="table-size-picker"]')).toBeNull();
    expect(v.hasFocus).toBe(true);
    openTablePicker(v, onPick);
    flushSync();
    closeWindows(v);
    expect(document.querySelector('[data-testid="table-size-picker"]')).toBeNull();
    expect(openTablePicker(v, onPick)).toBeNull(); // plus rien ne s'ouvre pour lui
    expect(onPick).not.toHaveBeenCalled();
  });
});
