// @vitest-environment jsdom
// Redimensionnement du panneau latéral (décisions du 27/11, § 2) : calculs purs
// et contrôleur pointeur (clic = bascule, glisser = largeur ou repli, Échap).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  liveWidth,
  releaseOf,
  resizeHooks,
  type ResizeRelease,
  SIDEBAR_COLLAPSE_BELOW,
  SIDEBAR_DEFAULT,
  SIDEBAR_MAX,
  SIDEBAR_MIN,
  SIDEBAR_SPINE,
  SidebarResize,
  sidebarWidthOf,
  wouldCollapse,
} from "../sidebarResize.svelte";

describe("plage et seuils", () => {
  it("constantes de la spécification", () => {
    expect([SIDEBAR_MIN, SIDEBAR_MAX, SIDEBAR_COLLAPSE_BELOW, SIDEBAR_SPINE]).toEqual([200, 480, 160, 52]);
  });

  it("largeur de session : défaut si absente, ramenée dans 200–480", () => {
    expect(sidebarWidthOf(null)).toBe(SIDEBAR_DEFAULT);
    expect(sidebarWidthOf(undefined)).toBe(SIDEBAR_DEFAULT);
    expect(sidebarWidthOf(Number.NaN)).toBe(SIDEBAR_DEFAULT);
    expect(sidebarWidthOf(120)).toBe(200);
    expect(sidebarWidthOf(1200)).toBe(480);
    expect(sidebarWidthOf(311.6)).toBe(312);
  });

  it("relâcher : < 160 ⇒ repli ; 160–200 ⇒ 200 ; au-delà de 480 ⇒ 480", () => {
    expect(releaseOf(159.9)).toEqual({ kind: "collapse" });
    expect(releaseOf(40)).toEqual({ kind: "collapse" });
    expect(releaseOf(160)).toEqual({ kind: "width", width: 200 });
    expect(releaseOf(199)).toEqual({ kind: "width", width: 200 });
    expect(releaseOf(333)).toEqual({ kind: "width", width: 333 });
    expect(releaseOf(900)).toEqual({ kind: "width", width: 480 });
    expect(wouldCollapse(159)).toBe(true);
    expect(wouldCollapse(160)).toBe(false);
  });

  it("largeur montrée pendant le glisser : plancher 160 déplié, 52 depuis le dos", () => {
    expect(liveWidth(100, false)).toBe(160);
    expect(liveWidth(180, false)).toBe(180);
    expect(liveWidth(600, false)).toBe(480);
    expect(liveWidth(10, true)).toBe(52);
    expect(liveWidth(100, true)).toBe(100);
  });
});

describe("contrôleur de la poignée", () => {
  const pe = (type: string, x: number, pointerId = 1, button = 0) =>
    new PointerEvent(type, { clientX: x, clientY: 10, pointerId, button, bubbles: true, cancelable: true });
  const move = (x: number, id = 1) => window.dispatchEvent(pe("pointermove", x, id));
  const up = (x: number, id = 1) => window.dispatchEvent(pe("pointerup", x, id));

  let toggle: ReturnType<typeof vi.fn<() => void>>;
  let commit: ReturnType<typeof vi.fn<(r: ResizeRelease, fromCollapsed: boolean) => void>>;
  let W: string;
  let r: SidebarResize;

  beforeEach(() => {
    toggle = vi.fn<() => void>();
    commit = vi.fn<(r: ResizeRelease, fromCollapsed: boolean) => void>();
    W = "W1";
    r = new SidebarResize({ toggle, commit, key: () => W });
  });
  afterEach(() => r.destroy());

  it("clic simple (sous le seuil de 4 px) ⇒ bascule, pas de largeur", () => {
    r.down(pe("pointerdown", 300), { width: 300, collapsed: false });
    move(302);
    expect(r.active).toBe(false);
    up(302);
    expect(toggle).toHaveBeenCalledOnce();
    expect(commit).not.toHaveBeenCalled();
  });

  it("glisser ⇒ largeur suivie en direct puis validée au relâché", () => {
    r.down(pe("pointerdown", 300), { width: 300, collapsed: false });
    move(360);
    expect(r.active).toBe(true);
    expect(r.live).toBe(360);
    const shield = document.querySelector<HTMLElement>('[data-testid="resize-shield"]');
    expect(shield?.style.cursor).toBe("col-resize");
    expect(shield?.style.position).toBe("fixed");
    up(360);
    expect(commit).toHaveBeenCalledWith({ kind: "width", width: 360 }, false);
    expect(toggle).not.toHaveBeenCalled();
    expect(r.live).toBeNull();
    expect(document.querySelector('[data-testid="resize-shield"]')).toBeNull();
  });

  it("sous 160 px : annonce du repli, puis repli au relâché", () => {
    r.down(pe("pointerdown", 264), { width: 264, collapsed: false });
    move(100);
    expect(r.live).toBe(160);
    expect(r.collapsing).toBe(true);
    up(100);
    expect(commit).toHaveBeenCalledWith({ kind: "collapse" }, false);
  });

  it("entre 160 et 200 px : la largeur revient à 200", () => {
    r.down(pe("pointerdown", 264), { width: 264, collapsed: false });
    move(180);
    expect(r.collapsing).toBe(false);
    up(180);
    expect(commit).toHaveBeenCalledWith({ kind: "width", width: 200 }, false);
  });

  it("depuis le dos : glisser vers la droite redéplie à la largeur relâchée", () => {
    r.down(pe("pointerdown", 52), { width: 52, collapsed: true });
    move(152);
    expect(r.live).toBe(152);
    move(352);
    up(352);
    expect(commit).toHaveBeenCalledWith({ kind: "width", width: 352 }, true);
  });

  it("dos imposé (canDrag: false) : le glisser ne fait rien, le clic bascule", () => {
    r.down(pe("pointerdown", 52), { width: 52, collapsed: true, canDrag: false });
    move(300);
    expect(r.active).toBe(false);
    up(52);
    expect(toggle).toHaveBeenCalledOnce();
    expect(commit).not.toHaveBeenCalled();
  });

  it("Échap pendant le glisser ⇒ annulé, rien n'est validé", () => {
    r.down(pe("pointerdown", 300), { width: 300, collapsed: false });
    move(400);
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
    expect(r.live).toBeNull();
    up(400);
    expect(commit).not.toHaveBeenCalled();
    expect(toggle).not.toHaveBeenCalled();
  });

  it("workspace changé pendant le glisser ⇒ annulé", () => {
    r.down(pe("pointerdown", 300), { width: 300, collapsed: false });
    move(400);
    W = "W2";
    up(400);
    expect(commit).not.toHaveBeenCalled();
    expect(toggle).not.toHaveBeenCalled();
  });

  it("workspace changé : annulé tout de suite (keyChanged), sans attendre de mouvement", () => {
    r.down(pe("pointerdown", 300), { width: 300, collapsed: false });
    move(400);
    r.keyChanged(); // même workspace : rien
    expect(r.live).toBe(400);
    W = "W2";
    r.keyChanged();
    expect(r.live).toBeNull();
    expect(document.querySelector('[data-testid="resize-shield"]')).toBeNull();
    up(400);
    expect(commit).not.toHaveBeenCalled();
    expect(toggle).not.toHaveBeenCalled();
  });

  it("autre pointeur et bouton droit ignorés", () => {
    r.down(pe("pointerdown", 300, 1, 2), { width: 300, collapsed: false });
    up(300);
    expect(toggle).not.toHaveBeenCalled();
    r.down(pe("pointerdown", 300, 1), { width: 300, collapsed: false });
    move(400, 2);
    expect(r.active).toBe(false);
    up(400, 2);
    expect(toggle).not.toHaveBeenCalled();
    up(300, 1);
    expect(toggle).toHaveBeenCalledOnce();
  });
});

describe("câblage de la poignée (resizeHooks)", () => {
  function host() {
    return { collapseSidebar: vi.fn<() => void>(), expandSidebar: vi.fn<() => unknown>(), setSidebarWidth: vi.fn<(w: number) => void>() };
  }

  it("clic : replie si ouvert, déplie si replié", () => {
    const h = host();
    let open = true;
    const hooks = resizeHooks(h, () => open);
    hooks.toggle();
    expect(h.collapseSidebar).toHaveBeenCalledOnce();
    open = false;
    hooks.toggle();
    expect(h.expandSidebar).toHaveBeenCalledOnce();
  });

  it("relâché sous le seuil : repli sans toucher la largeur mémorisée ; depuis le dos : rien", () => {
    const h = host();
    const hooks = resizeHooks(h, () => true);
    hooks.commit({ kind: "collapse" }, false);
    expect(h.collapseSidebar).toHaveBeenCalledOnce();
    expect(h.setSidebarWidth).not.toHaveBeenCalled();
    hooks.commit({ kind: "collapse" }, true);
    expect(h.collapseSidebar).toHaveBeenCalledOnce();
    expect(h.expandSidebar).not.toHaveBeenCalled();
  });

  it("relâché à une largeur : enregistrée ; depuis le dos, puis dépliage", () => {
    const h = host();
    const hooks = resizeHooks(h, () => true);
    hooks.commit({ kind: "width", width: 320 }, false);
    expect(h.setSidebarWidth).toHaveBeenLastCalledWith(320);
    expect(h.expandSidebar).not.toHaveBeenCalled();
    hooks.commit({ kind: "width", width: 250 }, true);
    expect(h.setSidebarWidth).toHaveBeenLastCalledWith(250);
    expect(h.expandSidebar).toHaveBeenCalledOnce();
  });
});
