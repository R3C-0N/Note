// @vitest-environment jsdom
// TreeDrag (contrôleur pointeur) sous jsdom : `app` simulé, `elementFromPoint`
// simulé (jsdom ne fait pas de mise en page), minuteries factices.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

interface N { id: string; parentId: string | null; isFolder: boolean; title: string; icon: string; children: N[] }

const fake = vi.hoisted(() => ({
  app: {
    W: "W" as string | null,
    dropping: false,
    tree: [] as unknown[],
    index: new Map<string, unknown>(),
    expanded: [] as string[],
    expandFolder: (_id: string) => {},
    applyDrop: (_p: unknown) => Promise.resolve(true),
  },
}));
vi.mock("../app.svelte", () => ({ app: fake.app }));

import { TreeDrag } from "../treeDrag.svelte";

const n = (id: string, parentId: string | null, children: N[] = []): N => ({ id, parentId, isFolder: children.length > 0, title: id, icon: "", children });

let rows: Record<string, HTMLElement>;
let under: HTMLElement | null;
let drag: TreeDrag;

function row(id: string, top: number): HTMLElement {
  const el = document.createElement("div");
  el.dataset.id = id;
  el.getBoundingClientRect = () => ({ top, bottom: top + 30, left: 0, right: 200, height: 30, width: 200, x: 0, y: top, toJSON() {} }) as DOMRect;
  document.body.appendChild(el);
  return el;
}

const pe = (type: string, x: number, y: number, pointerId = 1) =>
  new PointerEvent(type, { clientX: x, clientY: y, pointerId, button: 0, bubbles: true, cancelable: true });

/** Appui sur la ligne `id` (au point x, y). */
function press(id: string, x = 10, y = 15, pointerId = 1) {
  drag.down(pe("pointerdown", x, y, pointerId), id);
}
const move = (x: number, y: number, pointerId = 1) => window.dispatchEvent(pe("pointermove", x, y, pointerId));
const up = (x: number, y: number, pointerId = 1) => window.dispatchEvent(pe("pointerup", x, y, pointerId));

beforeEach(() => {
  vi.useFakeTimers();
  document.body.innerHTML = "";
  const F = n("F", null, [n("F1", "F")]);
  const tree = [n("A", null), F, n("B", null)];
  fake.app.W = "W";
  fake.app.dropping = false;
  fake.app.tree = tree;
  fake.app.index = new Map<string, unknown>([["A", tree[0]], ["F", F], ["F1", F.children[0]], ["B", tree[2]]]);
  fake.app.expanded = [];
  fake.app.expandFolder = vi.fn();
  fake.app.applyDrop = vi.fn(() => Promise.resolve(true));
  rows = { A: row("A", 0), F: row("F", 30), B: row("B", 60) };
  under = null;
  document.elementFromPoint = () => under;
  drag = new TreeDrag(() => null);
});

afterEach(() => {
  drag.destroy();
  vi.useRealTimers();
});

describe("TreeDrag", () => {
  it("seuil de 4 px : en deçà rien ne commence, au-delà le glisser démarre", () => {
    press("A", 10, 15);
    move(12, 17); // ≈ 2,8 px
    expect(drag.active).toBe(false);
    move(13, 19); // 5 px
    expect(drag.active).toBe(true);
    expect(drag.dragId).toBe("A");
    expect(drag.ghost?.title).toBe("A");
    expect(document.documentElement.classList.contains("dragging")).toBe(true);
  });

  it("relâché sur une cible ⇒ applyDrop avec le W du début du glisser", () => {
    press("A", 10, 15);
    under = rows.B;
    move(10, 80); // bas de B ⇒ après B
    expect(drag.hintFor("B")).toBe("after");
    up(10, 80);
    expect(fake.app.applyDrop).toHaveBeenCalledWith(expect.objectContaining({ kind: "reorder", W: "W" }));
    expect(drag.active).toBe(false);
  });

  it("Échap puis relâché sur la ligne de départ : le click qui suit est piégé, même plus tard", () => {
    const clicked = vi.fn();
    rows.A.addEventListener("click", clicked);
    press("A", 10, 15);
    under = rows.B;
    move(10, 80);
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    expect(drag.active).toBe(false);
    vi.advanceTimersByTime(1000); // le bouton reste enfoncé : le piège tient
    rows.A.dispatchEvent(pe("pointerup", 10, 15));
    rows.A.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    expect(clicked).not.toHaveBeenCalled();
    expect(fake.app.applyDrop).not.toHaveBeenCalled();
    // Le clic suivant (nouvel appui) passe normalement.
    rows.A.dispatchEvent(pe("pointerdown", 10, 15));
    rows.A.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    expect(clicked).toHaveBeenCalledTimes(1);
  });

  it("relâché sans click qui suive : piège retiré ~300 ms après", () => {
    const clicked = vi.fn();
    rows.A.addEventListener("click", clicked);
    press("A", 10, 15);
    under = null;
    move(10, 200);
    up(10, 200);
    vi.advanceTimersByTime(350);
    rows.A.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    expect(clicked).toHaveBeenCalledTimes(1);
  });

  it("pointercancel ⇒ glisser annulé, rien d'envoyé, classes de <html> retirées", () => {
    press("A", 10, 15);
    under = rows.B;
    move(10, 80);
    window.dispatchEvent(pe("pointercancel", 10, 80));
    expect(drag.active).toBe(false);
    expect(drag.hint).toBeNull();
    up(10, 80);
    expect(fake.app.applyDrop).not.toHaveBeenCalled();
    expect(document.documentElement.classList.contains("dragging")).toBe(false);
  });

  it("autre pointerId ignoré (pointermove / pointerup)", () => {
    press("A", 10, 15, 1);
    move(10, 80, 2);
    expect(drag.active).toBe(false);
    move(10, 80, 1);
    under = rows.B;
    move(10, 81, 1);
    up(10, 81, 2);
    expect(drag.active).toBe(true);
    up(10, 81, 1);
    expect(fake.app.applyDrop).toHaveBeenCalledTimes(1);
  });

  it("dépliage au survol : après 400 ms ; minuterie annulée si la cible change", () => {
    press("A", 10, 15);
    under = rows.F;
    move(10, 45); // milieu de F ⇒ dedans
    expect(drag.hintFor("F")).toBe("inside");
    vi.advanceTimersByTime(300);
    under = rows.B;
    move(10, 70); // ailleurs avant 400 ms
    vi.advanceTimersByTime(500);
    expect(fake.app.expandFolder).not.toHaveBeenCalled();
    under = rows.F;
    move(10, 45);
    vi.advanceTimersByTime(399);
    expect(fake.app.expandFolder).not.toHaveBeenCalled();
    vi.advanceTimersByTime(2);
    expect(fake.app.expandFolder).toHaveBeenCalledWith("F");
  });

  it("refus puis aucune cible ⇒ curseur interdit retiré", () => {
    fake.app.expanded = ["F"];
    rows.F1 = row("F1", 60);
    press("F", 10, 45);
    under = rows.F1;
    move(10, 65); // F sur son enfant ⇒ refus
    expect(drag.hintFor("F1")).toBe("refuse");
    expect(document.documentElement.classList.contains("drag-refuse")).toBe(true);
    under = null;
    move(10, 300);
    expect(drag.hint).toBeNull();
    expect(document.documentElement.classList.contains("drag-refuse")).toBe(false);
  });

  it("déplacement en cours (app.dropping) ⇒ pas de nouveau glisser", () => {
    fake.app.dropping = true;
    press("A", 10, 15);
    move(10, 80);
    expect(drag.active).toBe(false);
  });

  it("bascule de workspace pendant le glisser ⇒ annulé, rien d'envoyé", () => {
    press("A", 10, 15);
    under = rows.B;
    move(10, 80);
    fake.app.W = "W2";
    drag.workspaceChanged("W2");
    expect(drag.active).toBe(false);
    up(10, 80);
    expect(fake.app.applyDrop).not.toHaveBeenCalled();
  });
});

describe("TreeDrag : fichiers de l'Explorateur (mode « cible seule »)", () => {
  /** jsdom n'a pas de DragEvent : un MouseEvent porteur d'un faux `dataTransfer`. */
  const de = (type: string, x: number, y: number, types: string[] = ["Files"], init: MouseEventInit = {}) => {
    const e = new MouseEvent(type, { clientX: x, clientY: y, bubbles: true, cancelable: true, ...init });
    Object.defineProperty(e, "dataTransfer", { value: { types, files: [], dropEffect: "none" } });
    return e as unknown as DragEvent;
  };

  it("survol d'une ligne ⇒ indication sans glisser interne ; dépôt ⇒ emplacement + W, état nettoyé, rien d'envoyé", () => {
    under = rows.B;
    drag.externalOver(de("dragover", 10, 80)); // bas de B ⇒ après B
    expect(drag.externalActive).toBe(true);
    expect(drag.active).toBe(false);
    expect(drag.hintFor("B")).toBe("after");
    expect(document.documentElement.classList.contains("dragging")).toBe(false);
    under = rows.A;
    const t = drag.externalDrop(de("drop", 10, 5)); // haut de A ⇒ avant A
    expect(t).toEqual({ parentId: null, index: 0, W: "W" });
    expect(drag.externalActive).toBe(false);
    expect(drag.hint).toBeNull();
    expect(fake.app.applyDrop).not.toHaveBeenCalled();
  });

  it("dedans un dossier replié : dépliage à 400 ms, puis dépôt en dernier dans ce dossier", () => {
    under = rows.F;
    drag.externalOver(de("dragover", 10, 45)); // milieu de F ⇒ dedans
    expect(drag.hintFor("F")).toBe("inside");
    vi.advanceTimersByTime(399);
    expect(fake.app.expandFolder).not.toHaveBeenCalled();
    drag.externalOver(de("dragover", 10, 45)); // dragover répété au même endroit : la minuterie continue
    vi.advanceTimersByTime(2);
    expect(fake.app.expandFolder).toHaveBeenCalledWith("F");
    expect(drag.externalDrop(de("drop", 10, 45))).toEqual({ parentId: "F", index: 1, W: "W" });
  });

  it("dépliage annulé si le survol quitte le dossier avant 400 ms", () => {
    under = rows.F;
    drag.externalOver(de("dragover", 10, 45));
    vi.advanceTimersByTime(300);
    under = rows.B;
    drag.externalOver(de("dragover", 10, 70));
    vi.advanceTimersByTime(500);
    expect(fake.app.expandFolder).not.toHaveBeenCalled();
  });

  it("sortie de la zone ⇒ nettoyé ; passage d'un enfant à l'autre de la zone ⇒ rien", () => {
    const zone = document.body.appendChild(document.createElement("div"));
    const a = zone.appendChild(document.createElement("div"));
    const b = zone.appendChild(document.createElement("div"));
    zone.addEventListener("dragleave", (e) => drag.externalLeave(e as DragEvent));
    under = rows.F;
    drag.externalOver(de("dragover", 10, 45));
    a.dispatchEvent(de("dragleave", 10, 45, ["Files"], { relatedTarget: b }));
    expect(drag.externalActive).toBe(true);
    zone.dispatchEvent(de("dragleave", 10, 45, ["Files"], { relatedTarget: null }));
    expect(drag.externalActive).toBe(false);
    expect(drag.hint).toBeNull();
    vi.advanceTimersByTime(500); // minuterie de dépliage annulée par le nettoyage
    expect(fake.app.expandFolder).not.toHaveBeenCalled();
  });

  it("dragleave sans relatedTarget (WebView2, enfant → enfant) : pointeur dans la zone ⇒ rien ; hors zone ⇒ nettoyé", () => {
    const zone = document.body.appendChild(document.createElement("div"));
    zone.getBoundingClientRect = () => ({ top: 0, bottom: 90, left: 0, right: 200, height: 90, width: 200, x: 0, y: 0, toJSON() {} }) as DOMRect;
    const a = zone.appendChild(document.createElement("div"));
    zone.addEventListener("dragleave", (e) => drag.externalLeave(e as DragEvent));
    under = rows.F;
    drag.externalOver(de("dragover", 10, 45)); // dedans F : minuterie de dépliage armée
    a.dispatchEvent(de("dragleave", 10, 45, ["Files"], { relatedTarget: null }));
    expect(drag.externalActive).toBe(true);
    expect(drag.hintFor("F")).toBe("inside");
    vi.advanceTimersByTime(401); // minuterie conservée
    expect(fake.app.expandFolder).toHaveBeenCalledWith("F");
    a.dispatchEvent(de("dragleave", 250, 45, ["Files"], { relatedTarget: null })); // à droite de la zone
    expect(drag.externalActive).toBe(false);
    expect(drag.hint).toBeNull();
  });

  it("dragleave sans relatedTarget, pointeur hors zone ⇒ minuterie de dépliage annulée", () => {
    const zone = document.body.appendChild(document.createElement("div"));
    zone.getBoundingClientRect = () => ({ top: 0, bottom: 90, left: 0, right: 200, height: 90, width: 200, x: 0, y: 0, toJSON() {} }) as DOMRect;
    zone.addEventListener("dragleave", (e) => drag.externalLeave(e as DragEvent));
    under = rows.F;
    drag.externalOver(de("dragover", 10, 45));
    zone.dispatchEvent(de("dragleave", 10, 95, ["Files"], { relatedTarget: null })); // sous la zone
    expect(drag.externalActive).toBe(false);
    vi.advanceTimersByTime(500);
    expect(fake.app.expandFolder).not.toHaveBeenCalled();
  });

  it("fin de racine et aucune cible", () => {
    const end = document.body.appendChild(document.createElement("div"));
    end.dataset.dropEnd = "";
    under = end;
    drag.externalOver(de("dragover", 10, 120));
    expect(drag.hintFor(null)).toBe("after");
    expect(drag.externalDrop(de("drop", 10, 120))).toEqual({ parentId: null, index: 3, W: "W" });
    under = null;
    drag.externalOver(de("dragover", 10, 300));
    expect(drag.hint).toBeNull();
    expect(drag.externalDrop(de("drop", 10, 300))).toBeNull();
  });

  it("sans fichiers (texte, lien) ⇒ ignoré", () => {
    under = rows.B;
    drag.externalOver(de("dragover", 10, 80, ["text/uri-list"]));
    expect(drag.externalActive).toBe(false);
    expect(drag.externalDrop(de("drop", 10, 80, ["text/plain"]))).toBeNull();
  });

  it("bascule de workspace pendant le survol ⇒ nettoyé, dépôt refusé", () => {
    under = rows.B;
    drag.externalOver(de("dragover", 10, 80));
    fake.app.W = "W2";
    expect(drag.externalDrop(de("drop", 10, 80))).toBeNull();
    expect(drag.externalActive).toBe(false);
    fake.app.W = "W";
    drag.externalOver(de("dragover", 10, 80));
    drag.workspaceChanged("W2");
    expect(drag.externalActive).toBe(false);
  });

  it("un glisser interne juste après un dépôt externe reste correct (seuil, plan, Échap, nettoyage)", () => {
    under = rows.F;
    drag.externalOver(de("dragover", 10, 45));
    drag.externalDrop(de("drop", 10, 45));
    // Glisser interne normal.
    press("A", 10, 15);
    move(12, 17);
    expect(drag.active).toBe(false);
    under = rows.B;
    move(10, 80);
    expect(drag.active).toBe(true);
    expect(drag.hintFor("B")).toBe("after");
    up(10, 80);
    expect(fake.app.applyDrop).toHaveBeenCalledWith(expect.objectContaining({ kind: "reorder", orderedIds: ["F", "B", "A"], W: "W" }));
    // Puis un autre, annulé par Échap.
    press("B", 10, 75);
    under = rows.A;
    move(10, 5);
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    expect(drag.active).toBe(false);
    expect(drag.hint).toBeNull();
    expect(fake.app.applyDrop).toHaveBeenCalledTimes(1);
  });

  it("survol externe ignoré pendant un appui interne", () => {
    press("A", 10, 15);
    under = rows.B;
    drag.externalOver(de("dragover", 10, 80));
    expect(drag.externalActive).toBe(false);
  });
});
