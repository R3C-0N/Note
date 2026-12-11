// Petites aides de synchronisation, testées à part.

/** Ne garder que la réponse de la dernière requête lancée (recherche, réglages en rafale). */
export function latestOnly() {
  let seq = 0;
  return {
    /** Nouvelle requête (ou invalidation des précédentes) : renvoie son numéro. */
    next: () => ++seq,
    isCurrent: (n: number) => n === seq,
  };
}

/**
 * Texte enregistré par un panneau, diffusé aux autres panneaux de la même page.
 * `seq` croît à chaque diffusion ; un panneau n'applique qu'une diffusion plus
 * récente que ce qu'il a déjà vu (chargement, rechargement ou diffusion), et
 * jamais la sienne.
 */
export interface LiveText {
  text: string;
  src: number;
  seq: number;
}

export function shouldApplyLive(live: LiveText | undefined, token: number, seen: number): live is LiveText {
  return !!live && live.src !== token && live.seq > seen;
}

/** Auteur affiché d'un commentaire (`null` ou vide ⇒ « Vous »). */
export function authorLabel(author: string | null | undefined): string {
  const a = (author ?? "").trim();
  return a || "Vous";
}

export const authorInitial = (author: string | null | undefined) => authorLabel(author).charAt(0).toUpperCase();
