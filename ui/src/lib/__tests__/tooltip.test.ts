// @vitest-environment jsdom
// Infobulle des noms tronqués (décisions du 27/11, § 1) : détection de la
// troncature, placement, délai, masquage (clic, glisser, sortie).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isTruncated, placeTip, TIP_DELAY, TIP_GAP, TIP_MARGIN, TIP_WATCH_MS, TruncTip } from "../tooltip.svelte";

describe("troncature et placement", () => {
  it("tronqué seulement si scrollWidth > clientWidth", () => {
    expect(isTruncated({ scrollWidth: 120, clientWidth: 100 })).toBe(true);
    expect(isTruncated({ scrollWidth: 100, clientWidth: 100 })).toBe(false);
    expect(isTruncated({ scrollWidth: 80, clientWidth: 100 })).toBe(false);
  });

  const view = { width: 1000, height: 600 };
  const anchor = { left: 20, top: 100, right: 240, bottom: 134 };

  it("à droite de l'ancre, centrée verticalement", () => {
    expect(placeTip(anchor, { width: 200, height: 24 }, view)).toEqual({ x: 240 + TIP_GAP, y: 105, side: "right" });
  });

  it("ne tient pas à droite ⇒ sous l'ancre, dans la fenêtre", () => {
    const p = placeTip({ left: 700, top: 100, right: 900, bottom: 134 }, { width: 300, height: 24 }, view);
    expect(p).toEqual({ x: 1000 - TIP_MARGIN - 300, y: 138, side: "below" });
  });

  it("bord bas de la fenêtre : remontée", () => {
    const p = placeTip({ left: 20, top: 590, right: 240, bottom: 600 }, { width: 100, height: 40 }, view);
    expect(p.y).toBe(600 - TIP_MARGIN - 40);
  });
});

describe("contrôleur (délégation)", () => {
  let blocked = false;
  let tip: TruncTip;

  function host(text: string, truncated: boolean): { host: HTMLElement; inner: HTMLElement } {
    const row = document.createElement("div");
    row.setAttribute("data-tip-anchor", "");
    row.getBoundingClientRect = () => ({ left: 0, top: 10, right: 250, bottom: 44, width: 250, height: 34, x: 0, y: 10, toJSON() {} }) as DOMRect;
    const h = document.createElement("button");
    h.setAttribute("data-tip-host", "");
    const t = document.createElement("span");
    t.setAttribute("data-trunc", "");
    t.textContent = text;
    Object.defineProperty(t, "scrollWidth", { value: truncated ? 300 : 100 });
    Object.defineProperty(t, "clientWidth", { value: 100 });
    h.appendChild(t);
    row.appendChild(h);
    document.body.appendChild(row);
    return { host: h, inner: t };
  }
  const over = (el: Element) => el.dispatchEvent(new PointerEvent("pointerover", { pointerType: "mouse", bubbles: true }));

  beforeEach(() => {
    vi.useFakeTimers();
    document.body.innerHTML = "";
    blocked = false;
    tip = new TruncTip(() => blocked);
    document.addEventListener("pointerover", tip.over);
  });
  afterEach(() => {
    document.removeEventListener("pointerover", tip.over);
    tip.destroy();
    vi.useRealTimers();
  });

  it("nom tronqué : bulle après le délai, ancrée sur la ligne", () => {
    const { inner } = host("Un très long nom de page", true);
    over(inner);
    vi.advanceTimersByTime(TIP_DELAY - 1);
    expect(tip.tip).toBeNull();
    vi.advanceTimersByTime(1);
    expect(tip.tip).toEqual({ text: "Un très long nom de page", anchor: { left: 0, top: 10, right: 250, bottom: 44 } });
  });

  it("nom entier visible : pas de bulle", () => {
    const { inner } = host("Court", false);
    over(inner);
    vi.advanceTimersByTime(TIP_DELAY);
    expect(tip.tip).toBeNull();
  });

  it("clic : masquée, pas réaffichée tant qu'on reste sur le même nom", () => {
    const { inner, host: h } = host("Long", true);
    over(inner);
    vi.advanceTimersByTime(TIP_DELAY);
    expect(tip.tip).not.toBeNull();
    tip.dismiss();
    expect(tip.tip).toBeNull();
    over(h);
    vi.advanceTimersByTime(TIP_DELAY);
    expect(tip.tip).toBeNull();
  });

  it("glisser en cours : rien ne s'affiche", () => {
    const { inner } = host("Long", true);
    blocked = true;
    over(inner);
    vi.advanceTimersByTime(TIP_DELAY);
    expect(tip.tip).toBeNull();
  });

  it("touche ou perte du focus de la fenêtre : masquée", () => {
    const { inner } = host("Long", true);
    over(inner);
    vi.advanceTimersByTime(TIP_DELAY);
    expect(tip.tip).not.toBeNull();
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "n", ctrlKey: true }));
    expect(tip.tip).toBeNull();

    const b = host("Autre long", true);
    over(b.inner);
    vi.advanceTimersByTime(TIP_DELAY);
    expect(tip.tip?.text).toBe("Autre long");
    window.dispatchEvent(new Event("blur"));
    expect(tip.tip).toBeNull();
  });

  it("touche pendant le délai : annulée", () => {
    const { inner } = host("Long", true);
    over(inner);
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "F2" }));
    vi.advanceTimersByTime(TIP_DELAY);
    expect(tip.tip).toBeNull();
  });

  it("hôte retiré du DOM avant l'affichage ou pendant : pas de bulle figée", () => {
    const a = host("Long A", true);
    over(a.inner);
    a.host.parentElement!.remove();
    vi.advanceTimersByTime(TIP_DELAY);
    expect(tip.tip).toBeNull();

    const b = host("Long B", true);
    over(b.inner);
    vi.advanceTimersByTime(TIP_DELAY);
    expect(tip.tip).not.toBeNull();
    b.host.parentElement!.remove();
    vi.advanceTimersByTime(TIP_WATCH_MS);
    expect(tip.tip).toBeNull();
  });

  it("destroy : écouteurs de la fenêtre retirés", () => {
    const remove = vi.spyOn(window, "removeEventListener");
    tip.destroy();
    expect(remove).toHaveBeenCalledWith("keydown", tip.dismiss, true);
    expect(remove).toHaveBeenCalledWith("blur", tip.dismiss);
    remove.mockRestore();
  });

  it("sortie du nom avant le délai : annulée", () => {
    const a = host("Long A", true);
    over(a.inner);
    vi.advanceTimersByTime(TIP_DELAY / 2);
    over(document.body);
    vi.advanceTimersByTime(TIP_DELAY);
    expect(tip.tip).toBeNull();
    tip.leave();
    expect(tip.tip).toBeNull();
  });
});
