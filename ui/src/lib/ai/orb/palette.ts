// Palette de l'orbe WebGL (lot 6). Mêmes valeurs que les tokens CSS `--ai-*` d'app.css
// (orbe CSS, AiOrb.svelte) : sphère sombre « bille de verre » posée sur le fond clair,
// lumière teal + violet, rose seulement en reflet faible. Le thème sombre garde la même
// sphère et ne change que le liseré (teal plus lumineux) et la teinte d'erreur.
//
// Palette d'origine (prototype d'orbe, projet personnel) → palette de note-rs :
//   fond nuit #13093a            → aucun (alpha, fond transparent rogné en cercle)
//   corps #1a1649 / #162449      → #1b1640 (haut, violet) / #0b2a2e (bas, teal), bord #05080b
//   pétales rose #f24ce6         → violet #8a6cf0      (--ai-violet-2)
//           cyan #1cd9fa         → teal #2ec4c0        (--ai-teal)
//           menthe #4df2cc       → teal clair #5fd6cf  (--ai-teal-2)
//           pervenche #8080ff    → violet #7c5cff      (--ai-violet)
//           orchidée #e68cff     → retiré : le rose n'est plus qu'un reflet du verre
//                                    (#f29ac8 × 0,4, --ai-rose-glint), jamais un pétale
//           cyan #21dbf7         → teal profond #0f9e9a (--ai-teal-deep)
//   halo violet #8014f2          → supprimé
//   Fresnel #6b8fff              → #9a8cff
//   liseré #739eff               → #6fd6d0 (sombre : #8ff0e8, plus lumineux)
//   cœur #fff5ff, brume #f29eff  → #f3fffe, #9fe3df (--ai-mist)

export type OrbTheme = "light" | "dark";
export type Rgb = [number, number, number];

/** Tokens hexadécimaux (sRGB), alignés sur app.css. */
export const ORB_HEX = {
  bodyTop: "#1b1640",
  bodyBottom: "#0b2a2e",
  bodyEdge: "#05080b", // --ai-core-2
  violet: "#7c5cff", // --ai-violet
  violet2: "#8a6cf0", // --ai-violet-2
  teal: "#2ec4c0", // --ai-teal
  teal2: "#5fd6cf", // --ai-teal-2
  tealDeep: "#0f9e9a", // --ai-teal-deep
  rose: "#f29ac8", // --ai-rose-glint (rgba(242,154,200,.4))
  fresnel: "#9a8cff",
  core: "#f3fffe",
  mist: "#9fe3df", // --ai-mist
  specular: "#ffffff", // --ai-specular (rgba(255,255,255,.62))
} as const;

/** Poids du rose : jamais plus qu'un reflet (même 0,4 que --ai-rose-glint). */
export const ROSE_WEIGHT = 0.4;

/**
 * Variantes par thème : liseré (rim) et erreur, comme --ai-rim-light / --ai-error. En
 * sombre, le liseré n'est plus lumineux que par sa teinte (#8ff0e8) : un gain de 1,45 le
 * faisait passer au-dessus du seuil du bloom et la lueur voilait toute la sphère en lavande
 * pâle (+14 à +23 niveaux sRGB près du bord, mesuré sur la démo de l'orbe).
 */
export const ORB_THEME_HEX: Record<OrbTheme, { rim: string; rimGain: number; error: string }> = {
  light: { rim: "#6fd6d0", rimGain: 1, error: "#c2413b" },
  dark: { rim: "#8ff0e8", rimGain: 1, error: "#ef6b64" },
};

/**
 * Pétales coniques (ordre et géométrie du moteur d'origine, `makeOrbBands`, moins
 * l'orchidée : le rose reste STRICTEMENT un reflet, décision de l'utilisateur) :
 * couleur, gain, demi-angle du cône, balayage, vitesses de rotation, phase initiale.
 */
export type PetalSpec = {
  color: "violet" | "violet2" | "teal" | "teal2" | "tealDeep";
  gain: number;
  half: number;
  sweep: number;
  speed: Rgb;
  phase: Rgb;
};

export const PETALS: readonly PetalSpec[] = [
  { color: "violet2", gain: 1.65, half: 1.3, sweep: 2.6, speed: [1.24, 1.76, 0.83], phase: [0.4, 1.9, 0.3] },
  { color: "teal", gain: 1.15, half: 1.2, sweep: 4.6, speed: [-1.06, 1.35, -1.58], phase: [2.2, 0.6, 1.4] },
  { color: "teal2", gain: 0.75, half: 0.5, sweep: 5.6, speed: [1.67, -0.95, 1.19], phase: [1.1, 2.9, 2.4] },
  { color: "violet", gain: 0.78, half: 1.5, sweep: 4.4, speed: [-0.83, -1.49, 1.06], phase: [3, 1.2, 0.2] },
  { color: "tealDeep", gain: 0.9, half: 1.35, sweep: 2.6, speed: [-1.28, 0.79, 1.44], phase: [4.4, 2.3, 5.1] },
];

/** "#rrggbb" (ou "#rgb") → composantes sRGB 0..1 ; toute autre chaîne est refusée. */
export function hexToRgb(hex: string): Rgb {
  let h = hex.trim().replace(/^#/, "");
  if (/^[0-9a-f]{3}$/i.test(h)) h = h.replace(/./g, (c) => c + c);
  if (!/^[0-9a-f]{6}$/i.test(h)) throw new Error(`couleur invalide : ${hex}`);
  const n = parseInt(h, 16);
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}

/** sRGB → linéaire (gamma 2,2 comme le moteur d'origine), multiplié par `gain`. */
export function toLinear(c: Rgb, gain = 1): Rgb {
  return [c[0] ** 2.2 * gain, c[1] ** 2.2 * gain, c[2] ** 2.2 * gain];
}

export function hexLinear(hex: string, gain = 1): Rgb {
  return toLinear(hexToRgb(hex), gain);
}

/** Couleurs linéaires prêtes pour les uniforms des shaders. */
export type OrbColors = {
  bodyTop: Rgb;
  bodyBottom: Rgb;
  bodyEdge: Rgb;
  petals: { color: Rgb; tint: Rgb }[];
  fresnel: Rgb;
  rim: Rgb;
  core: Rgb;
  mist: Rgb;
  specular: Rgb;
  rose: Rgb;
  error: Rgb;
};

export function orbColors(theme: OrbTheme): OrbColors {
  const t = ORB_THEME_HEX[theme] ?? ORB_THEME_HEX.light;
  return {
    bodyTop: hexLinear(ORB_HEX.bodyTop),
    bodyBottom: hexLinear(ORB_HEX.bodyBottom),
    bodyEdge: hexLinear(ORB_HEX.bodyEdge),
    // `color` : couleur du pétale (avec son gain) ; `tint` : teinte apportée au liseré
    // quand l'arc du pétale approche du bord.
    petals: PETALS.map((p) => ({
      color: hexLinear(ORB_HEX[p.color], p.gain),
      tint: hexLinear(ORB_HEX[p.color]),
    })),
    fresnel: hexLinear(ORB_HEX.fresnel),
    rim: hexLinear(t.rim, t.rimGain),
    core: hexLinear(ORB_HEX.core),
    mist: hexLinear(ORB_HEX.mist),
    specular: hexLinear(ORB_HEX.specular),
    rose: hexLinear(ORB_HEX.rose, ROSE_WEIGHT),
    error: hexLinear(t.error),
  };
}
