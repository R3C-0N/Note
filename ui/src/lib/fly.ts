// « Vols » de la maquette « Panneaux — stacked panes » : un fantôme (copie du texte
// ou de l'emoji) part d'un point et rejoint un élément cible en grossissant, avec
// ralentissement cubique (380 ms). Utilisé pour :
// - l'emoji choisi dans le sélecteur, qui vole jusqu'à l'icône de la page ;
// - le texte d'un lien, qui vole jusqu'au titre du panneau qu'il ouvre.
//
// Le fantôme est en `position: fixed`, coordonnées de la fenêtre : la cible est
// mesurée à chaque image (getBoundingClientRect), le vol suit donc un défilement,
// un redimensionnement ou un panneau qui s'élargit (paneIn) pendant le trajet.
// La cible peut n'exister qu'après quelques images (panneau en cours de montage) ;
// introuvable, le vol se termine. `done` est appelé une seule fois, toujours.

/** Ralentissement cubique de la maquette : 1 − (1 − t)³. */
export function easeOutCubic(t: number): number {
  const c = Math.min(1, Math.max(0, t));
  return 1 - Math.pow(1 - c, 3);
}

export type Point = { x: number; y: number };
export type Box = { left: number; top: number; width: number; height: number };

/** Point d'accroche d'une boîte : centre (`c`) ou coin haut-gauche (`tl`). */
export function anchorOf(b: Box, anchor: "c" | "tl"): Point {
  return anchor === "c" ? { x: b.left + b.width / 2, y: b.top + b.height / 2 } : { x: b.left, y: b.top };
}

/** Position et taille de police du fantôme à l'instant `t` (0…1) du vol. */
export function flyFrame(t: number, from: Point, to: Point, fs0: number, fs1: number): Point & { fontSize: number } {
  const e = easeOutCubic(t);
  return { x: from.x + (to.x - from.x) * e, y: from.y + (to.y - from.y) * e, fontSize: fs0 + (fs1 - fs0) * e };
}

export type FlyOptions = {
  /** Texte (ou emoji) qui vole. */
  text: string;
  kind: "text" | "emoji";
  /** Boîte de départ (coordonnées de la fenêtre). */
  from: Box;
  /** Élément d'arrivée, cherché à chaque image (peut apparaître en cours de vol). */
  target: () => HTMLElement | null;
  anchor: "c" | "tl";
  fs0: number;
  /** Taille d'arrivée ; par défaut celle de la cible (police calculée). */
  fs1?: number;
  /** Couleurs de départ et d'arrivée (par défaut : couleur de la cible). */
  c0?: string;
  c1?: string;
  /** Cible masquée pendant le vol (le fantôme la remplace). */
  hideTarget?: boolean;
  /**
   * Opération à attendre avant de rendre la cible (ex. l'enregistrement de l'icône,
   * lancé AVANT le vol) : à l'arrivée, le fantôme reste posé sur la cible masquée
   * jusqu'à ce qu'elle soit terminée, pour que la cible réapparaisse à jour.
   */
  hold?: Promise<unknown>;
  duration?: number;
  /** Animations coupées : rien ne vole, `done` tout de suite. */
  reduced?: boolean;
  done: () => void;
};

/** Images d'attente maximales d'une cible pas encore montée (≈ 330 ms à 60 i/s). */
const MAX_WAIT_FRAMES = 20;
/** Filet de sécurité du trajet (images suspendues, fenêtre masquée…) : vol terminé au plus tard après. */
export const SAFETY_MS = 4000;
/**
 * Attente maximale de `hold` une fois posé (enregistrement lent) : décomptée à
 * l'arrivée seulement, pour que la cible ne réapparaisse pas avec l'ancienne icône
 * tant que l'enregistrement a raisonnablement le temps de finir.
 */
export const HOLD_MAX_MS = 15000;

/**
 * Masque un élément pendant un vol. Plusieurs vols peuvent viser la même cible :
 * l'opacité d'origine est notée au premier seulement (attributs `data-fly-*`) et
 * rendue au dernier (`showAfterFly`).
 */
export function hideForFly(el: HTMLElement) {
  const n = Number(el.dataset.flyHidden ?? 0);
  if (n === 0) el.dataset.flyOpacity = el.style.opacity;
  el.dataset.flyHidden = String(n + 1);
  el.style.opacity = "0";
}

export function showAfterFly(el: HTMLElement) {
  const n = Number(el.dataset.flyHidden ?? 0);
  if (n > 1) {
    el.dataset.flyHidden = String(n - 1);
    return;
  }
  el.style.opacity = el.dataset.flyOpacity ?? "";
  delete el.dataset.flyHidden;
  delete el.dataset.flyOpacity;
}

/**
 * Enregistre d'abord, anime ensuite : `save` part tout de suite (une fermeture de
 * fenêtre pendant le vol ne perd rien) ; la cible reste masquée jusqu'à la fin de
 * l'enregistrement et réapparaît à jour.
 *
 * `save` renvoie `true` si l'enregistrement a réussi ; `done(saved)` ne reçoit `true`
 * que s'il a réussi avant la fin du vol (sinon : échec, rejet, cible disparue ou
 * attente dépassée), pour ne rebondir que sur une icône réellement enregistrée.
 * Un rejet de `save` est absorbé ici : jamais de rejet non géré, même si le vol
 * s'est terminé avant.
 */
export function saveThenFly(
  save: () => Promise<boolean>,
  o: Omit<FlyOptions, "hold" | "done"> & { done: (saved: boolean) => void },
): () => void {
  let saved = false;
  const hold = save().then(
    (ok) => {
      saved = ok === true;
    },
    () => {
      saved = false;
    },
  );
  return fly({ ...o, hold, done: () => o.done(saved) });
}

/** Lance un vol ; renvoie de quoi l'interrompre (`done` est alors appelé aussitôt). */
export function fly(o: FlyOptions): () => void {
  let finished = false;
  let raf = 0;
  let ghost: HTMLSpanElement | null = null;
  let hidden: HTMLElement | null = null;
  let safety: ReturnType<typeof setTimeout> | undefined;
  let holdLimit: ReturnType<typeof setTimeout> | undefined;
  let settle: ReturnType<typeof setTimeout> | undefined;
  const finish = () => {
    if (finished) return;
    finished = true;
    if (raf) cancelAnimationFrame(raf);
    clearTimeout(safety);
    clearTimeout(holdLimit);
    clearTimeout(settle);
    ghost?.remove();
    if (hidden) showAfterFly(hidden);
    o.done();
  };
  if (o.reduced || typeof document === "undefined" || typeof requestAnimationFrame !== "function") {
    finish();
    return finish;
  }
  const dur = o.duration ?? 380;
  safety = setTimeout(finish, dur + SAFETY_MS);
  const from = anchorOf(o.from, o.anchor);
  let start: number | null = null;
  let waited = 0;
  let fs1 = o.fs1 ?? o.fs0;

  /**
   * Arrivée : attendre `hold` (puis la mise à jour de l'interface) avant de rendre la
   * cible. Le filet du trajet s'arrête ici ; l'attente a sa propre borne, plus large.
   */
  const land = () => {
    clearTimeout(safety);
    if (!o.hold) return finish();
    holdLimit = setTimeout(finish, HOLD_MAX_MS);
    const after = () => {
      if (!finished) settle = setTimeout(finish, 0);
    };
    o.hold.then(after, after);
  };

  const step = (now: number) => {
    raf = 0;
    if (finished) return;
    const target = o.target();
    if (!target || !target.isConnected) {
      if (start === null && waited++ < MAX_WAIT_FRAMES) {
        raf = requestAnimationFrame(step);
        return;
      }
      finish(); // cible disparue (panneau refermé, page changée…)
      return;
    }
    if (start === null) {
      start = now;
      const cs = getComputedStyle(target);
      fs1 = o.fs1 ?? (parseFloat(cs.fontSize) || o.fs0);
      ghost = document.createElement("span");
      ghost.setAttribute("aria-hidden", "true");
      ghost.className = "fly-ghost" + (o.kind === "emoji" ? " ico" : "");
      ghost.textContent = o.text;
      const g = ghost.style;
      g.position = "fixed";
      g.zIndex = "1000";
      g.pointerEvents = "none";
      g.whiteSpace = "nowrap";
      g.margin = "0";
      g.lineHeight = o.kind === "emoji" ? "1" : "1.05";
      if (o.kind === "text") {
        g.fontWeight = "700";
        g.letterSpacing = "-0.02em";
      }
      g.fontSize = `${o.fs0}px`;
      g.transform = o.anchor === "c" ? "translate(-50%, -50%)" : "none";
      g.color = o.c0 ?? cs.color;
      g.transition = `color ${dur}ms ease`;
      g.left = `${from.x}px`;
      g.top = `${from.y}px`;
      document.body.appendChild(ghost);
      void ghost.offsetWidth; // couleur de départ prise en compte avant la transition
      g.color = o.c1 ?? cs.color;
      if (o.hideTarget) {
        hidden = target;
        hideForFly(target);
      }
    }
    const t = Math.min(1, (now - start) / dur);
    const to = anchorOf(target.getBoundingClientRect(), o.anchor);
    const f = flyFrame(t, from, to, o.fs0, fs1);
    if (ghost) {
      ghost.style.left = `${f.x}px`;
      ghost.style.top = `${f.y}px`;
      ghost.style.fontSize = `${f.fontSize}px`;
    }
    if (t < 1) raf = requestAnimationFrame(step);
    else land();
  };
  raf = requestAnimationFrame(step);
  return finish;
}
