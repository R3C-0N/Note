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
    dropPreview: null as unknown,
    rowRoom: () => Infinity,
    isAttachment: (_id: string): boolean => false,
    openPageAt: (_id: string, _t: unknown): boolean => true,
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
  fake.app.dropPreview = null;
  fake.app.rowRoom = () => Infinity;
  fake.app.isAttachment = () => false;
  fake.app.openPageAt = vi.fn(() => true);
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

describe("TreeDrag : page glissée hors de l'arbre vers les zones (lot 7)", () => {
  const rect = (left: number, right: number, top: number, bottom: number) =>
    ({ left, right, top, bottom, width: right - left, height: bottom - top, x: left, y: top, toJSON() {} }) as DOMRect;
  let zones: Record<string, HTMLElement>;
  let rowEl: HTMLElement;
  /** Défilement horizontal simulé de la rangée (décale les zones vers la gauche). */
  let scrolled = 0;

  /** Zone `id` (x de `left` à `right`, hauteur 600, en-tête de 40 px) avec des onglets de 150 px tous les 160 px. */
  function zone(parent: HTMLElement, id: string, left: number, right: number, tabs: number): HTMLElement {
    const z = parent.appendChild(document.createElement("div"));
    z.className = "zone";
    z.dataset.group = id;
    z.getBoundingClientRect = () => rect(left - scrolled, right - scrolled, 0, 600);
    const head = z.appendChild(document.createElement("header"));
    head.className = "titlebar";
    head.getBoundingClientRect = () => rect(left - scrolled, right - scrolled, 0, 40);
    const bar = head.appendChild(document.createElement("div"));
    bar.dataset.testid = "tabbar";
    bar.getBoundingClientRect = () => rect(left - scrolled, right - 100 - scrolled, 0, 40);
    for (let i = 0; i < tabs; i++) {
      const t = bar.appendChild(document.createElement("div"));
      t.className = "tab";
      t.dataset.key = `${id}-t${i}`;
      Object.defineProperty(t, "offsetLeft", { value: i * 160 });
      Object.defineProperty(t, "offsetWidth", { value: 150 });
    }
    return z;
  }

  beforeEach(() => {
    scrolled = 0;
    rowEl = document.body.appendChild(document.createElement("div"));
    rowEl.getBoundingClientRect = () => rect(300, 1300, 0, 600);
    zones = { g1: zone(rowEl, "g1", 300, 800, 2), g2: zone(rowEl, "g2", 800, 1300, 1) };
  });

  const refusing = () => document.documentElement.classList.contains("drag-refuse");
  const esc = () => window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));

  it("barre d'une zone : plan open à l'index visé, onglets écartés d'un pas (onglet + écart) ; relâché ⇒ openPageAt, aucun rangement", () => {
    press("A", 10, 15);
    under = zones.g1;
    move(560, 20); // milieux des onglets de g1 : 375 et 535 ⇒ index 2
    expect(drag.currentPlan).toEqual({ kind: "open", target: { kind: "bar", groupId: "g1", index: 2 }, W: "W" });
    expect(fake.app.dropPreview).toEqual({ tabId: null, width: 160, target: { kind: "bar", groupId: "g1", index: 2 } });
    expect(drag.hint).toBeNull();
    move(400, 20); // entre les deux onglets ⇒ index 1
    expect(drag.currentPlan).toMatchObject({ kind: "open", target: { kind: "bar", groupId: "g1", index: 1 } });
    up(400, 20);
    expect(fake.app.openPageAt).toHaveBeenCalledWith("A", { kind: "bar", groupId: "g1", index: 1 });
    expect(fake.app.applyDrop).not.toHaveBeenCalled();
    expect(fake.app.dropPreview).toBeNull();
    expect(drag.active).toBe(false);
  });

  it("bord droit d'une zone ⇒ nouvelle colonne ; centre ⇒ ouverte dans la zone", () => {
    press("A", 10, 15);
    under = zones.g2;
    move(1250, 300); // bande de bord : 120 px
    expect(drag.currentPlan).toMatchObject({ kind: "open", target: { kind: "edge", groupId: "g2", side: "right" } });
    expect(fake.app.dropPreview).toMatchObject({ tabId: null, target: { kind: "edge", groupId: "g2", side: "right" } });
    under = zones.g1;
    move(550, 300);
    expect(drag.currentPlan).toMatchObject({ kind: "open", target: { kind: "center", groupId: "g1" } });
    expect(refusing()).toBe(false);
    up(550, 300);
    expect(fake.app.openPageAt).toHaveBeenCalledWith("A", { kind: "center", groupId: "g1" });
    expect(fake.app.applyDrop).not.toHaveBeenCalled();
  });

  it("bord, place insuffisante ⇒ refus (curseur), aperçu de refus ; relâché ⇒ rien", () => {
    fake.app.rowRoom = () => 900; // 3 zones de 320 px ne tiennent pas
    press("A", 10, 15);
    under = zones.g2;
    move(1250, 300);
    expect(drag.currentPlan).toMatchObject({ kind: "refuse-open", reason: "narrow" });
    expect(refusing()).toBe(true);
    expect(fake.app.dropPreview).toMatchObject({ target: { kind: "refuse", groupId: "g2" } });
    up(1250, 300);
    expect(fake.app.openPageAt).not.toHaveBeenCalled();
    expect(fake.app.applyDrop).not.toHaveBeenCalled();
    expect(refusing()).toBe(false);
  });

  it("pièce jointe hors de l'arbre ⇒ refusée (curseur), sans aperçu ; relâché ⇒ rien", () => {
    fake.app.isAttachment = (id) => id === "A";
    press("A", 10, 15);
    under = zones.g1;
    move(560, 20);
    expect(drag.currentPlan).toMatchObject({ kind: "refuse-open", reason: "attachment" });
    expect(refusing()).toBe(true);
    expect(fake.app.dropPreview).toBeNull();
    up(560, 20);
    expect(fake.app.openPageAt).not.toHaveBeenCalled();
    expect(fake.app.applyDrop).not.toHaveBeenCalled();
  });

  it("Échap hors de l'arbre ⇒ annulé, aperçu effacé, rien d'ouvert", () => {
    press("A", 10, 15);
    under = zones.g1;
    move(550, 300);
    expect(fake.app.dropPreview).not.toBeNull();
    esc();
    expect(drag.active).toBe(false);
    expect(fake.app.dropPreview).toBeNull();
    up(550, 300);
    expect(fake.app.openPageAt).not.toHaveBeenCalled();
    expect(document.documentElement.classList.contains("dragging")).toBe(false);
  });

  it("retour sur l'arbre ⇒ redevient un rangement (aperçu effacé, indication, applyDrop)", () => {
    fake.app.rowRoom = () => 900;
    press("A", 10, 15);
    under = zones.g2;
    move(1250, 300); // refus : curseur interdit
    expect(refusing()).toBe(true);
    under = rows.B;
    move(10, 80);
    expect(drag.currentPlan).toMatchObject({ kind: "reorder" });
    expect(drag.hintFor("B")).toBe("after");
    expect(fake.app.dropPreview).toBeNull();
    expect(refusing()).toBe(false);
    up(10, 80);
    expect(fake.app.applyDrop).toHaveBeenCalledWith(expect.objectContaining({ kind: "reorder", W: "W" }));
    expect(fake.app.openPageAt).not.toHaveBeenCalled();
  });

  it("au-dessus du panneau latéral hors des lignes, ou hors des zones ⇒ aucune cible, rien au relâché", () => {
    const side = document.body.appendChild(document.createElement("nav"));
    side.dataset.testid = "sidebar";
    const blank = side.appendChild(document.createElement("div"));
    press("A", 10, 15);
    under = blank;
    move(550, 300); // même au-dessus d'une zone en coordonnées, le panneau latéral prime
    expect(drag.currentPlan.kind).toBe("noop");
    expect(fake.app.dropPreview).toBeNull();
    under = null;
    move(1500, 300); // à droite de la rangée
    expect(drag.currentPlan.kind).toBe("noop");
    up(1500, 300);
    expect(fake.app.openPageAt).not.toHaveBeenCalled();
    expect(fake.app.applyDrop).not.toHaveBeenCalled();
  });

  it("rangée défilée (molette) pendant le glisser, pointeur immobile ⇒ cible recalculée ; plus écoutée après le relâché", () => {
    press("A", 10, 15);
    under = zones.g1;
    move(550, 300);
    expect(drag.currentPlan).toMatchObject({ kind: "open", target: { kind: "center", groupId: "g1" } });
    scrolled = 400; // g1 : -100..400 (hors vue), g2 : 400..900
    rowEl.dispatchEvent(new Event("scroll"));
    expect(drag.currentPlan).toMatchObject({ kind: "open", target: { kind: "center", groupId: "g2" } });
    expect(fake.app.dropPreview).toMatchObject({ target: { kind: "center", groupId: "g2" } });
    up(550, 300);
    expect(fake.app.openPageAt).toHaveBeenCalledWith("A", { kind: "center", groupId: "g2" });
    fake.app.dropPreview = null;
    scrolled = 0;
    rowEl.dispatchEvent(new Event("scroll"));
    expect(fake.app.dropPreview).toBeNull();
  });

  /** Panneau latéral (`nav[data-testid=sidebar]`) dans sa couche ; `leave` : en train de se replier (inerte). */
  function sidebar(leave: boolean, r = rect(0, 280, 0, 600)): HTMLElement {
    const layer = document.body.appendChild(document.createElement("div"));
    layer.className = leave ? "navlayer leave" : "navlayer";
    if (leave) layer.inert = true;
    const side = layer.appendChild(document.createElement("nav"));
    side.dataset.testid = "sidebar";
    side.getBoundingClientRect = () => r;
    return side;
  }

  it("panneau latéral en repli (inerte, traversé par elementFromPoint) ⇒ plan noop, même au-dessus d'une zone", () => {
    sidebar(true);
    press("A", 10, 15);
    under = zones.g1; // le panneau inerte est traversé : la zone est « sous » le pointeur
    move(550, 300);
    expect(drag.currentPlan.kind).toBe("noop");
    expect(fake.app.dropPreview).toBeNull();
    up(550, 300);
    expect(fake.app.openPageAt).not.toHaveBeenCalled();
  });

  it("point dans l'emprise du panneau latéral ⇒ plan noop ; hors de son emprise ⇒ ouvrir", () => {
    sidebar(false, rect(0, 600, 0, 600)); // panneau large qui couvre le début de g1
    press("A", 10, 15);
    under = zones.g1;
    move(550, 300);
    expect(drag.currentPlan.kind).toBe("noop");
    move(650, 300);
    expect(drag.currentPlan).toMatchObject({ kind: "open", target: { kind: "center", groupId: "g1" } });
  });

  it("panneau replié sous un pointeur immobile (recalcul par minuterie) ⇒ jamais de plan « ouvrir » sans déplacement", () => {
    const side = sidebar(false);
    press("A", 10, 15);
    under = rows.F;
    move(10, 45); // dedans F : dépliage armé
    expect(drag.hintFor("F")).toBe("inside");
    // Le panneau se replie (inerte) ; elementFromPoint vise désormais la zone en dessous.
    side.parentElement!.classList.add("leave");
    side.parentElement!.inert = true;
    under = zones.g1;
    vi.advanceTimersByTime(800); // dépliage (400 ms) puis remesure à la fin de l'animation
    expect(drag.currentPlan.kind).toBe("noop");
    expect(fake.app.dropPreview).toBeNull();
    // Panneau parti, puis le pointeur bouge au-dessus de la zone : ouvrir.
    side.parentElement!.remove();
    move(550, 300);
    expect(drag.currentPlan).toMatchObject({ kind: "open", target: { kind: "center", groupId: "g1" } });
  });

  it("un aperçu venu d'ailleurs (glisser d'onglet) n'est pas effacé par un glisser de l'arbre resté dans l'arbre", () => {
    const other = { tabId: "t", width: 100, target: null };
    fake.app.dropPreview = other;
    press("A", 10, 15);
    under = rows.B;
    move(10, 80);
    up(10, 80);
    expect(fake.app.dropPreview).toBe(other);
  });
});
