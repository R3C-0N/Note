// Mesure des zones de la vue scindée dans le DOM, pour `splitTarget.ts`
// (géométrie pure) : rectangles des zones et de leurs en-têtes, milieux des
// onglets, partie visible de la rangée. Partagé par le glisser d'onglet
// (TabBar, `tabDrag.svelte.ts`) et le glisser depuis l'arbre (`treeDrag.svelte.ts`).
import type { DropPreview, DropTarget } from "./app.svelte";
import type { Box, SplitTarget, ZoneGeom } from "./splitTarget";

export interface ZonesMeasure {
  zones: ZoneGeom[];
  /** Identifiants des zones (`Group.id`), dans l'ordre de la rangée. */
  ids: string[];
  /** Partie visible de la rangée de zones (elle défile quand les zones ne tiennent pas). */
  view: Box;
}

const box = (r: DOMRect): Box => ({ left: r.left, right: r.right, top: r.top, bottom: r.bottom });

/** Zones affichées (`.zone[data-group]`), ou `null` s'il n'y en a pas. */
export function measureZones(): ZonesMeasure | null {
  const els = [...document.querySelectorAll<HTMLElement>(".zone[data-group]")];
  if (!els.length) return null;
  const ids = els.map((z) => z.dataset.group ?? "");
  const zones = els.map((z): ZoneGeom => {
    const zr = z.getBoundingClientRect();
    const head = z.querySelector<HTMLElement>(".titlebar");
    const hr = head?.getBoundingClientRect() ?? zr;
    const b = z.querySelector<HTMLElement>("[data-testid='tabbar']");
    const br = b?.getBoundingClientRect();
    const mids = b && br ? [...b.querySelectorAll<HTMLElement>(":scope > .tab[data-key]")].map((t) => br.left + t.offsetLeft - b.scrollLeft + t.offsetWidth / 2) : [];
    return { zone: box(zr), bar: box(hr), mids };
  });
  const vr = (els[0].parentElement ?? els[0]).getBoundingClientRect();
  return { zones, ids, view: box(vr) };
}

/** Rangée des zones (elle défile quand les zones ne tiennent pas). */
export const zoneRow = (): HTMLElement | null => document.querySelector<HTMLElement>(".zone[data-group]")?.parentElement ?? null;

/** Pas d'écartement par défaut d'un onglet à venir (barre vide ou non mesurable), en px. */
export const DEFAULT_TAB_STEP = 160;

/**
 * Pas d'écartement pour un nouvel onglet dans la barre de la zone `groupId` :
 * largeur moyenne de ses onglets plus l'écart entre onglets (même pas qu'un
 * onglet glissé d'une autre zone), sinon `DEFAULT_TAB_STEP`.
 */
export function tabStep(groupId: string): number {
  const b = [...document.querySelectorAll<HTMLElement>(".zone[data-group]")].find((z) => z.dataset.group === groupId)?.querySelector<HTMLElement>("[data-testid='tabbar']");
  const tabs = b ? [...b.querySelectorAll<HTMLElement>(":scope > .tab[data-key]")] : [];
  const mean = tabs.reduce((s, t) => s + t.offsetWidth, 0) / (tabs.length || 1);
  if (!(mean > 0)) return DEFAULT_TAB_STEP;
  const gap = tabs.length > 1 ? Math.max(0, tabs[1].offsetLeft - tabs[0].offsetLeft - tabs[0].offsetWidth) : 0;
  return mean + gap;
}

/** Cible de `splitTarget` (index de zone) en cible de l'app (identifiant de zone). */
export function byId(t: SplitTarget, ids: readonly string[]): DropTarget | { kind: "refuse"; groupId: string } {
  const groupId = ids[t.group] ?? "";
  if (t.kind === "bar") return { kind: "bar", groupId, index: t.index };
  if (t.kind === "edge") return { kind: "edge", groupId, side: t.side };
  if (t.kind === "center") return { kind: "center", groupId };
  return { kind: "refuse", groupId };
}

/** Deux aperçus équivalents (pour ne pas réaffecter `app.dropPreview` à chaque déplacement du pointeur). */
export const samePreview = (a: DropPreview | null, b: DropPreview | null): boolean =>
  a === b || (!!a && !!b && a.tabId === b.tabId && a.width === b.width && JSON.stringify(a.target) === JSON.stringify(b.target));
