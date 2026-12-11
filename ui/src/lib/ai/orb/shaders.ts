// Shaders GLSL de l'orbe, portés du moteur final du prototype d'orbe (projet personnel)
// (pétales coniques, liseré, cœur, verre Fresnel) SANS le graphe des notes ni les
// traînées d'agents (points, liens, étincelles, rubans, nébuleuse invisible) et sans le
// halo additif. Les couleurs codées en dur de l'original deviennent des uniforms
// (palette.ts, déjà en linéaire). Chaînes statiques : aucun eval / new Function.

/** Sphère : position, normale et point de vue en repère caméra. */
export const sphereVertex = /* glsl */ `
varying vec3 vNormalV;
varying vec3 vViewPos;
void main() {
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  vViewPos = mv.xyz;
  vNormalV = normalize(normalMatrix * normal);
  gl_Position = projectionMatrix * mv;
}
`;

/** Plan face caméra (cœur, liseré) : coordonnées -1..1. */
export const quadVertex = /* glsl */ `
varying vec2 vUv;
void main() {
  vUv = uv * 2.0 - 1.0;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`;

/**
 * Corps (face arrière) : verre sombre opaque, dégradé violet en haut → teal en bas
 * (original : bleu nuit), assombri vers la silhouette pour le volume de la bille.
 */
export const bodyFragment = /* glsl */ `
uniform vec3 uTop;
uniform vec3 uBottom;
uniform vec3 uEdge;
varying vec3 vNormalV;
varying vec3 vViewPos;
void main() {
  vec3 n = normalize(vNormalV);
  vec3 v = normalize(-vViewPos);
  vec3 c = mix(uTop, uBottom, smoothstep(0.1, -0.8, n.y));
  float facing = abs(dot(n, v));
  c = mix(c, uEdge, pow(1.0 - facing, 2.0) * 0.55);
  gl_FragColor = vec4(c, 1.0);
}
`;

/** Pétale conique : surface d'un cône ouvert (demi-angle uHalf, balayage uSweep). */
export const petalVertex = /* glsl */ `
uniform float uHalf;
uniform float uSweep;
uniform float uLen;
varying vec2 vUv;
varying vec3 vN;
varying vec3 vV;
void main() {
  vUv = uv;
  float phi = (uv.x - 0.5) * uSweep;
  float sa = sin(uHalf);
  float ca = cos(uHalf);
  vec3 dir = vec3(sa * cos(phi), sa * sin(phi), ca);
  vec3 nrm = vec3(ca * cos(phi), ca * sin(phi), -sa);
  vec4 mv = modelViewMatrix * vec4(dir * uv.y * uLen, 1.0);
  vV = -mv.xyz;
  vN = normalMatrix * nrm;
  gl_Position = projectionMatrix * mv;
}
`;

/** Pétale : voile translucide additif, bord d'attaque net, traîne en dégradé, pointe blanche. */
export const petalFragment = /* glsl */ `
uniform vec3 uColor;
uniform float uOpacity;
uniform float uFlow;
uniform float uDim;
varying vec2 vUv;
varying vec3 vN;
varying vec3 vV;
float hash12(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}
void main() {
  float s = vUv.y;
  float u = vUv.x;
  // Vu par la tranche : la surface translucide s'accumule et brille.
  float ndv = abs(dot(normalize(vN), normalize(vV)));
  float graze = min(1.0 / (ndv + 0.6), 1.4);
  // Plus lumineux vers l'arc extérieur, transparent vers la pointe.
  float fill = (0.75 - 0.1 * s) * smoothstep(0.0, 0.22, s);
  float arc = smoothstep(0.90, 1.0, s) * 0.55;
  // Bord d'attaque net, traîne en dégradé.
  float lead = (1.0 - smoothstep(0.0, 0.03, 1.0 - u)) * 0.22;
  float trail = smoothstep(0.0, 0.55, u) * smoothstep(0.0, 0.07, 1.0 - u);
  // Près du cœur, le bord d'attaque fond aussi en dégradé.
  float nearCore = 1.0 - smoothstep(0.12, 0.5, s);
  trail *= mix(1.0, smoothstep(0.0, 0.18, 1.0 - u), nearCore);
  lead *= 1.0 - nearCore;
  float grain = (hash12(gl_FragCoord.xy + floor(uFlow * 24.0) * 7.31) - 0.5) * 0.24;
  float a = uOpacity * ((fill + arc) * trail + lead * (0.3 + 0.7 * s)) * graze * (1.0 + grain);
  // Pointe blanche au cœur.
  float hot = pow(1.0 - s, 6.0) * 0.36 * uOpacity;
  vec3 tint = mix(vec3(0.92, 0.98, 1.0), uColor, smoothstep(0.03, 0.3, s));
  vec3 col = tint * a + vec3(1.0) * hot;
  // Erreur : lumière désaturée.
  float g = dot(col, vec3(0.30, 0.59, 0.11));
  col = mix(col, vec3(g), 0.7 * uDim);
  gl_FragColor = vec4(col, 1.0);
}
`;

/**
 * Liseré : fin trait au bord exact de la silhouette (uR, rayon de la silhouette dans le
 * plan du quad), teinté par les pétales dont l'arc approche du bord (uSA angle, uSW
 * poids, uSC couleur ; 5 pétales × 5 échantillons).
 */
export const RIM_SAMPLES = 25;
export const rimFragment = /* glsl */ `
uniform float uR;
uniform vec3 uBase;
uniform vec3 uError;
uniform float uDim;
uniform float uSA[${RIM_SAMPLES}];
uniform float uSW[${RIM_SAMPLES}];
uniform vec3 uSC[${RIM_SAMPLES}];
varying vec2 vUv;
void main() {
  vec2 p = vUv * 1.2;
  float r = length(p);
  float d = r - uR;
  float w = fwidth(r);
  float ang = atan(p.y, p.x);
  vec3 base = mix(uBase, uError, 0.85 * uDim);
  vec3 tint = vec3(0.0);
  for (int i = 0; i < ${RIM_SAMPLES}; i++) {
    float da = abs(mod(ang - uSA[i] + 3.14159265, 6.2831853) - 3.14159265);
    tint += uSC[i] * uSW[i] * exp(-da * da / 0.09);
  }
  tint /= 1.0 + 0.5 * max(max(tint.r, tint.g), tint.b);
  tint *= 1.0 - 0.7 * uDim;
  float line = 1.0 - smoothstep(0.0, w * 1.5, abs(d + w * 0.9));
  float inner = d < 0.0 ? exp(d * 14.0) : 0.0;
  float outer = d > 0.0 ? exp(-d * 45.0) : 0.0;
  vec3 col = (base * 0.8 + tint * 1.4) * line
           + tint * (inner * 0.42 + outer * 0.18)
           + base * (inner * 0.035 + outer * 0.015);
  gl_FragColor = vec4(col, 1.0);
}
`;

/** Cœur : point chaud au centre et brume teal (original : blanc rosé / brume magenta). */
export const coreFragment = /* glsl */ `
uniform vec3 uCore;
uniform vec3 uMist;
uniform float uLevel;
uniform float uHaze;
varying vec2 vUv;
void main() {
  float r = length(vUv);
  float g = exp(-r * r * 220.0) + exp(-r * r * 40.0) * 0.12;
  float haze = exp(-r * r * 9.0) * uHaze;
  gl_FragColor = vec4(uCore * g * uLevel + uMist * haze, 1.0);
}
`;

/**
 * Verre (face avant) : épaisseur Fresnel, plus deux reflets de bille posée sur un fond
 * clair (spéculaire blanc en haut à gauche, reflet rose discret en bas à droite : la seule
 * place du rose dans l'orbe), comme --ai-specular / --ai-rose-glint de l'orbe CSS.
 */
export const glassFragment = /* glsl */ `
uniform vec3 uFresnel;
uniform vec3 uSpec;
uniform vec3 uRose;
uniform float uRim;
varying vec3 vNormalV;
varying vec3 vViewPos;
void main() {
  vec3 n = normalize(vNormalV);
  vec3 v = normalize(-vViewPos);
  float e = 1.0 - max(dot(n, v), 0.0);
  vec3 col = uFresnel * pow(e, 3.0) * 0.30 * uRim;
  vec3 l1 = normalize(vec3(-0.55, 0.65, 0.55));
  float spec = pow(max(dot(reflect(-l1, n), v), 0.0), 140.0);
  col += uSpec * spec * 0.55;
  vec3 l2 = normalize(vec3(0.6, -0.7, 0.45));
  float glint = pow(max(dot(reflect(-l2, n), v), 0.0), 70.0);
  col += uRose * glint * 0.35;
  gl_FragColor = vec4(col, 1.0);
}
`;

/**
 * Passe finale (remplace l'OutputPass) : la scène est rendue en RVB opaque sur fond noir ;
 * l'alpha est reconstruit ici — 1 dans le disque de la sphère, sinon la luminance de la
 * lueur — puis rogné en cercle. Sortie en sRGB, alpha prémultiplié (canvas alpha:true).
 */
export const finalVertex = /* glsl */ `
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`;

export const finalFragment = /* glsl */ `
uniform sampler2D tDiffuse;
uniform float uDisk;
uniform float uPx;
varying vec2 vUv;
vec3 toSrgb(vec3 c) {
  c = clamp(c, 0.0, 1.0);
  return mix(c * 12.92, 1.055 * pow(c, vec3(1.0 / 2.4)) - 0.055, step(0.0031308, c));
}
void main() {
  vec3 lin = texture2D(tDiffuse, vUv).rgb;
  float r = length(vUv * 2.0 - 1.0);
  float disk = 1.0 - smoothstep(uDisk - uPx, uDisk + uPx * 0.5, r);
  float glow = clamp(max(max(lin.r, lin.g), lin.b), 0.0, 1.0);
  float a = max(disk, glow);
  float crop = 1.0 - smoothstep(1.0 - uPx * 1.5, 1.0, r);
  a *= crop;
  vec3 c = a > 0.0 ? toSrgb(lin / max(max(disk, glow), 1e-4)) : vec3(0.0);
  gl_FragColor = vec4(c * a, a);
}
`;
