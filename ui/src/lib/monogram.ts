// Glyphes « Monogramme » : lettres A-Z et chiffres 0-9 dessinés dans le style de l'icône
// de l'application (src-tauri/icons/app-icon.svg) : carré #0A4F52 au rayon 230/1024,
// traits blancs de 116 aux bouts arrondis, un seul trait d'accent #7FD3D6 par glyphe.
//
// Repère : viewBox 0 0 1024 1024. Les traits sont décrits par leur ligne médiane
// (stroke-width 116, extrémités et jonctions rondes) : une ligne médiane de y 320 à 704
// donne une barre de y 262 à 762, exactement comme les jambages du N.

export const MONO_BG = "#0A4F52";
export const MONO_INK = "#FFFFFF";
export const MONO_ACCENT = "#7FD3D6";
export const MONO_RADIUS = 230;
export const MONO_STROKE = 116;

/** Une forme : trait (ligne médiane `d`) ou rectangle plein (pour le N, copie exacte de l'icône). */
export type MonoShape =
  | { kind: "stroke"; d: string; accent?: boolean }
  | { kind: "rect"; x: number; y: number; w: number; h: number; rx: number; transform?: string; accent?: boolean };

const s = (d: string, accent = false): MonoShape => ({ kind: "stroke", d, accent });
const a = (d: string): MonoShape => s(d, true);

// Repères usuels (lignes médianes).
// Haut 320, milieu 512, bas 704 ; jambages gauche 354, droit 670 (comme le N).

export const GLYPHS: Record<string, MonoShape[]> = {
  A: [s("M314 704 L512 320 L710 704"), a("M388 560 H636")],
  B: [s("M354 320 V704"), s("M354 320 H548 A96 96 0 0 1 548 512 H354"), a("M354 512 H566 A96 96 0 0 1 566 704 H354")],
  C: [s("M659 389 A192 192 0 0 0 320 512"), a("M320 512 A192 192 0 0 0 659 635")],
  D: [s("M354 320 H480 A192 192 0 0 1 480 704 H354"), a("M354 320 V704")],
  E: [s("M660 320 H354 V704 H660"), a("M354 512 H600")],
  F: [s("M660 320 H354 V704"), a("M354 512 H590")],
  G: [s("M659 389 A192 192 0 1 0 704 512"), a("M560 512 H704")],
  H: [s("M354 320 V704"), s("M670 320 V704"), a("M354 512 H670")],
  I: [s("M392 320 H632"), s("M392 704 H632"), a("M512 320 V704")],
  J: [s("M640 320 V560 A144 144 0 0 1 352 560"), a("M440 320 H640")],
  K: [s("M354 320 V704"), s("M480 470 L670 704"), a("M354 580 L670 320")],
  L: [s("M354 320 V704"), a("M354 704 H650")],
  M: [s("M314 704 V320"), s("M710 704 V320"), a("M314 320 L512 580 L710 320")],
  // N : copie exacte de app-icon.svg (rectangles, diagonale tournée de -31°).
  N: [
    { kind: "rect", x: 296, y: 262, w: 116, h: 500, rx: 58 },
    { kind: "rect", x: 612, y: 262, w: 116, h: 500, rx: 58 },
    { kind: "rect", x: 454, y: 232, w: 116, h: 560, rx: 58, transform: "rotate(-31 512 512)", accent: true },
  ],
  // O : cercle, moitié gauche blanche, moitié droite accent (le 0 est étroit et barré).
  O: [s("M512 320 A192 192 0 0 0 512 704"), a("M512 704 A192 192 0 0 0 512 320")],
  P: [s("M354 320 V704"), a("M354 320 H520 A112 112 0 0 1 520 544 H354")],
  Q: [s("M512 320 A192 192 0 1 0 512.1 320"), a("M590 590 L730 730")],
  R: [s("M354 704 V320 H520 A112 112 0 0 1 520 544 H354"), a("M500 544 L670 704")],
  S: [s("M640 366 A150 96 0 1 0 512 512"), a("M512 512 A150 96 0 1 1 384 658")],
  T: [s("M330 320 H694"), a("M512 320 V704")],
  U: [s("M354 320 V546 A158 158 0 0 0 670 546"), a("M670 546 V320")],
  V: [s("M314 320 L512 704"), a("M512 704 L710 320")],
  W: [s("M290 320 L400 704"), s("M624 704 L734 320"), a("M400 704 L512 440 L624 704")],
  X: [s("M330 320 L694 704"), a("M694 320 L330 704")],
  Y: [s("M330 320 L512 540 V704"), a("M694 320 L512 540")],
  Z: [s("M340 320 H684"), s("M340 704 H684"), a("M684 320 L340 704")],

  // Chiffres.
  "0": [s("M512 320 A150 192 0 1 0 512.1 320"), a("M596 404 L428 620")],
  "1": [s("M560 320 V704"), a("M560 320 L410 430")],
  "2": [s("M362 440 A150 120 0 0 1 662 440 L354 704"), a("M354 704 H670")],
  "3": [s("M370 320 H540 A96 96 0 0 1 540 512 H450"), a("M450 512 H560 A96 96 0 0 1 560 704 H370")],
  "4": [s("M600 704 V320 L340 590"), a("M340 590 H700")],
  "5": [s("M660 320 H380 V490"), a("M380 490 H520 A107 107 0 0 1 520 704 H360")],
  "6": [s("M640 330 C470 320 400 420 400 592"), a("M400 592 A112 112 0 1 0 400 591.9")],
  "7": [s("M354 320 H670"), a("M670 320 L450 704")],
  "8": [s("M512 320 A124 96 0 1 0 512.1 320"), a("M512 512 A144 96 0 1 0 512.1 512")],
  "9": [s("M624 432 C624 604 554 704 384 694"), a("M624 432 A112 112 0 1 0 624 432.1")],
};

/**
 * Initiale affichée pour un nom d'espace : premier caractère visible, accents retirés
 * (É → E, ç → C), en majuscule. « ? » si le nom est vide.
 */
export function monogramInitial(name: string): string {
  const first = Array.from(name.trim())[0];
  if (!first) return "?";
  const base = first.normalize("NFD").replace(/\p{M}/gu, "");
  return (base || first).toUpperCase();
}

/** Glyphe du caractère, ou `null` s'il n'en a pas (autre alphabet, symbole) : repli en texte. */
export function glyphFor(ch: string): MonoShape[] | null {
  return GLYPHS[ch] ?? null;
}
