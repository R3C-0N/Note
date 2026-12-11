// Moteur WebGL de l'orbe (three r187), porté du prototype d'orbe (projet personnel)
// (classe `Fm`) et réduit à l'orbe : corps de verre sombre, 6 pétales coniques additifs,
// cœur, liseré teinté par les pétales, verre Fresnel, bloom (UnrealBloomPass). Retirés :
// graphe des notes (layout, points, liens, étincelles), traînées d'agents, étiquettes,
// contrôles orbitaux, halo, fond nuit, nébuleuse (déjà invisible dans l'original).
//
// UN SEUL contexte WebGL pour toute l'app : ce module rend sur un canvas hors document,
// une fois par état distinct, et hub.ts copie l'image (drawImage) dans le canvas 2D de
// chaque OrbGl. Chargé par import dynamique (chunk séparé avec three).

import {
  AdditiveBlending,
  BackSide,
  FrontSide,
  DoubleSide,
  Group,
  LinearSRGBColorSpace,
  Mesh,
  NoToneMapping,
  PerspectiveCamera,
  PlaneGeometry,
  Scene,
  ShaderMaterial,
  SphereGeometry,
  Vector2,
  Vector3,
  WebGLRenderer,
  type IUniform,
} from "three";
import { EffectComposer } from "three/addons/postprocessing/EffectComposer.js";
import { RenderPass } from "three/addons/postprocessing/RenderPass.js";
import { ShaderPass } from "three/addons/postprocessing/ShaderPass.js";
import { UnrealBloomPass } from "three/addons/postprocessing/UnrealBloomPass.js";
import { PETALS, orbColors, type OrbColors, type OrbTheme, type Rgb } from "./palette";
import {
  RIM_SAMPLES,
  bodyFragment,
  coreFragment,
  finalFragment,
  finalVertex,
  glassFragment,
  petalFragment,
  petalVertex,
  quadVertex,
  rimFragment,
  sphereVertex,
} from "./shaders";
import type { OrbSim } from "./sim";

export type RenderOpts = { bloom: boolean };

export interface OrbBackend {
  /** Rend l'orbe pour `sim` dans un carré de `px` pixels et renvoie la source à copier. */
  render(sim: OrbSim, px: number, opts: RenderOpts): CanvasImageSource;
  setTheme(theme: OrbTheme): void;
  dispose(): void;
  /** Temps CPU moyen d'un rendu (ms), pour les mesures. */
  readonly stats: { renders: number; cpuMs: number };
}

/** Champ de vision et distance : la sphère (rayon 1) remplit 97 % du carré rendu. */
const FOV = 35;
const DISK = 0.97;
const TAN = Math.tan(((FOV / 2) * Math.PI) / 180);
const DIST = Math.sqrt(1 / (DISK * TAN) ** 2 + 1);

/**
 * Bloom. Original : force 0,6 × réglage 0,7, rayon 0,28, seuil 0,5, sur une vue où l'orbe
 * n'occupait qu'un tiers de l'image ; ici elle remplit le carré et ce réglage voilait
 * toute la sphère (+30 niveaux sRGB mesurés sur le corps). Réduit pour garder la bille
 * sombre : seuls le cœur, les pointes et le liseré rayonnent.
 */
const BLOOM = { strength: 0.6 * 0.7 * 0.55, radius: 0.12, threshold: 0.72 };

export class OrbUnavailable extends Error {}

type U = Record<string, IUniform>;

function v3(c: Rgb): Vector3 {
  return new Vector3(c[0], c[1], c[2]);
}

/**
 * Crée le moteur. Lève `OrbUnavailable` sans WebGL 2 (RDP, GPU bloqué, jsdom) ou si un
 * shader est refusé : l'appelant repasse alors toutes les orbes en CSS.
 */
export function createOrbBackend(onLost: (e: unknown) => void, theme: OrbTheme = "light"): OrbBackend {
  if (typeof document === "undefined") throw new OrbUnavailable("pas de document");
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 64;
  let gl: WebGL2RenderingContext | null = null;
  try {
    gl = canvas.getContext("webgl2", {
      alpha: true,
      antialias: false,
      depth: true,
      stencil: false,
      premultipliedAlpha: true,
      preserveDrawingBuffer: false,
      powerPreference: "low-power",
    }) as WebGL2RenderingContext | null;
  } catch (e) {
    throw new OrbUnavailable(`WebGL 2 indisponible : ${String(e)}`);
  }
  if (!gl) throw new OrbUnavailable("WebGL 2 indisponible");
  return new Engine(canvas, gl, onLost, theme);
}

class Engine implements OrbBackend {
  private renderer: WebGLRenderer;
  private scene = new Scene();
  private camera = new PerspectiveCamera(FOV, 1, 0.1, 100);
  private root = new Group();
  private composer: EffectComposer;
  private bloom: UnrealBloomPass;
  private final: ShaderPass;
  private bodyU: U;
  private glassU: U;
  private coreU: U;
  private rimU: U;
  private rimQuad: Mesh;
  private core: Mesh;
  private petals: { mesh: Mesh; u: U; spec: (typeof PETALS)[number] }[] = [];
  private colors: OrbColors;
  private size = 0;
  private shaderError: string | null = null;
  private lost = false;
  private disposed = false;
  private tmp = new Vector3();
  readonly stats = { renders: 0, cpuMs: 0 };

  constructor(
    private canvas: HTMLCanvasElement,
    gl: WebGL2RenderingContext,
    private onLost: (e: unknown) => void,
    theme: OrbTheme,
  ) {
    this.colors = orbColors(theme);
    canvas.addEventListener("webglcontextlost", this.handleLost, false);
    this.renderer = new WebGLRenderer({ canvas, context: gl, alpha: true, antialias: false, premultipliedAlpha: true });
    this.renderer.debug.onShaderError = (_gl, _program, vs, fs) => {
      const log = (s: WebGLShader) => gl.getShaderInfoLog(s) ?? "";
      this.shaderError = `${log(vs)} ${log(fs)}`.trim() || "shader refusé";
    };
    this.renderer.setPixelRatio(1);
    this.renderer.toneMapping = NoToneMapping;
    this.renderer.outputColorSpace = LinearSRGBColorSpace;
    this.renderer.setClearColor(0x000000, 1);

    this.camera.position.set(0, 0, DIST);
    this.camera.lookAt(0, 0, 0);
    this.camera.updateMatrixWorld();
    this.scene.add(this.root);
    const c = this.colors;

    // Corps : face arrière de la sphère, verre sombre.
    const sphere = new SphereGeometry(1, 96, 64).rotateX(Math.PI / 2);
    this.bodyU = { uTop: { value: v3(c.bodyTop) }, uBottom: { value: v3(c.bodyBottom) }, uEdge: { value: v3(c.bodyEdge) } };
    const body = new Mesh(
      sphere,
      new ShaderMaterial({ vertexShader: sphereVertex, fragmentShader: bodyFragment, uniforms: this.bodyU, side: BackSide, depthWrite: false }),
    );
    body.renderOrder = 1;
    this.root.add(body);

    // Pétales coniques additifs.
    PETALS.forEach((spec, i) => {
      const u: U = {
        uColor: { value: v3(c.petals[i].color) },
        uOpacity: { value: 0.5 },
        uHalf: { value: spec.half },
        uSweep: { value: spec.sweep },
        uLen: { value: 0.9 },
        uFlow: { value: 0 },
        uDim: { value: 0 },
      };
      const mesh = new Mesh(
        new PlaneGeometry(1, 1, 96, 24),
        new ShaderMaterial({
          vertexShader: petalVertex,
          fragmentShader: petalFragment,
          uniforms: u,
          side: DoubleSide,
          transparent: true,
          blending: AdditiveBlending,
          depthWrite: false,
          depthTest: false,
        }),
      );
      mesh.renderOrder = 2;
      mesh.frustumCulled = false;
      this.root.add(mesh);
      this.petals.push({ mesh, u, spec });
    });

    // Cœur (plan face caméra).
    this.coreU = { uCore: { value: v3(c.core) }, uMist: { value: v3(c.mist) }, uLevel: { value: 0.32 }, uHaze: { value: 0.06 } };
    this.core = new Mesh(
      new PlaneGeometry(1.6, 1.6),
      new ShaderMaterial({
        vertexShader: quadVertex,
        fragmentShader: coreFragment,
        uniforms: this.coreU,
        transparent: true,
        blending: AdditiveBlending,
        depthWrite: false,
        depthTest: false,
      }),
    );
    this.core.renderOrder = 2;
    this.scene.add(this.core);

    // Verre : Fresnel + reflets (face avant).
    this.glassU = { uFresnel: { value: v3(c.fresnel) }, uSpec: { value: v3(c.specular) }, uRose: { value: v3(c.rose) }, uRim: { value: 1 } };
    const glass = new Mesh(
      sphere,
      new ShaderMaterial({
        vertexShader: sphereVertex,
        fragmentShader: glassFragment,
        uniforms: this.glassU,
        side: FrontSide,
        transparent: true,
        blending: AdditiveBlending,
        depthWrite: false,
      }),
    );
    glass.renderOrder = 7;
    this.root.add(glass);

    // Liseré (plan face caméra, au-dessus de tout).
    this.rimU = {
      uR: { value: DIST / Math.sqrt(DIST * DIST - 1) },
      uBase: { value: v3(c.rim) },
      uError: { value: v3(c.error) },
      uDim: { value: 0 },
      uSA: { value: new Float32Array(RIM_SAMPLES) },
      uSW: { value: new Float32Array(RIM_SAMPLES) },
      uSC: { value: Array.from({ length: RIM_SAMPLES }, () => new Vector3()) },
    };
    this.rimQuad = new Mesh(
      new PlaneGeometry(2.4, 2.4),
      new ShaderMaterial({
        vertexShader: quadVertex,
        fragmentShader: rimFragment,
        uniforms: this.rimU,
        transparent: true,
        blending: AdditiveBlending,
        depthWrite: false,
        depthTest: false,
      }),
    );
    this.rimQuad.renderOrder = 8;
    this.rimQuad.frustumCulled = false;
    this.scene.add(this.rimQuad);
    this.core.quaternion.copy(this.camera.quaternion);
    this.rimQuad.quaternion.copy(this.camera.quaternion);

    // Post-traitement : scène → bloom → passe finale (alpha, cercle, sRGB).
    this.composer = new EffectComposer(this.renderer);
    this.composer.setPixelRatio(1);
    this.composer.addPass(new RenderPass(this.scene, this.camera));
    this.bloom = new UnrealBloomPass(new Vector2(64, 64), BLOOM.strength, BLOOM.radius, BLOOM.threshold);
    this.composer.addPass(this.bloom);
    this.final = new ShaderPass(
      new ShaderMaterial({
        vertexShader: finalVertex,
        fragmentShader: finalFragment,
        uniforms: { tDiffuse: { value: null }, uDisk: { value: DISK }, uPx: { value: 1 / 32 } },
        depthTest: false,
        depthWrite: false,
      }),
    );
    this.composer.addPass(this.final);
    this.resize(64);

    // Compilation et premier rendu : un shader refusé ⇒ indisponible (repli CSS).
    this.composer.render();
    if (this.shaderError || gl.isContextLost()) {
      const why = this.shaderError ?? "contexte perdu";
      this.dispose();
      throw new OrbUnavailable(why);
    }
  }

  private handleLost = (e: Event) => {
    if (this.lost || this.disposed) return;
    this.lost = true;
    this.onLost(e);
  };

  private resize(px: number) {
    if (px === this.size) return;
    this.size = px;
    this.renderer.setSize(px, px, false);
    this.composer.setSize(px, px);
    this.final.uniforms.uPx.value = 2 / px;
  }

  setTheme(theme: OrbTheme) {
    const c = (this.colors = orbColors(theme));
    this.rimU.uBase.value.set(...c.rim);
    this.rimU.uError.value.set(...c.error);
  }

  render(sim: OrbSim, px: number, opts: RenderOpts): CanvasImageSource {
    if (this.disposed || this.lost) throw new OrbUnavailable("moteur arrêté");
    const t0 = performance.now();
    this.resize(px);
    const e = sim.energy;
    const dim = sim.dim;
    this.root.rotation.y = sim.spin;
    const flow = sim.flow * 0.25;
    for (const p of this.petals) {
      const s = p.spec;
      p.mesh.rotation.set(s.phase[0] + flow * s.speed[0], s.phase[1] + flow * s.speed[1], s.phase[2] + flow * s.speed[2]);
      p.u.uFlow.value = flow;
      p.u.uDim.value = dim;
      // Original : 0,5·(0,85 + 0,3·energy) sur fond nuit. Sur fond clair la bille doit rester
      // sombre : voile plus léger au repos, qui monte avec l'énergie.
      p.u.uOpacity.value = (0.14 + 0.26 * e) * (1 - 0.55 * dim);
    }
    this.coreU.uLevel.value = (0.32 + 0.1 * e + 0.6 * sim.flash) * (1 - 0.6 * dim);
    this.coreU.uHaze.value = (0.035 + 0.05 * e + 0.12 * sim.flash) * (1 - 0.5 * dim);
    this.glassU.uRim.value = 1 + 0.2 * e;
    this.rimU.uDim.value = dim;
    this.root.updateMatrixWorld();
    this.rimTint();
    this.bloom.enabled = opts.bloom;
    this.composer.render();
    this.stats.renders++;
    this.stats.cpuMs += performance.now() - t0;
    return this.canvas;
  }

  /** Teinte du liseré : 5 points de l'arc de chaque pétale, poids selon leur distance au bord. */
  private rimTint() {
    const sa = this.rimU.uSA.value as Float32Array;
    const sw = this.rimU.uSW.value as Float32Array;
    const sc = this.rimU.uSC.value as Vector3[];
    const T = 1 / Math.sqrt(DIST * DIST - 1);
    const v = this.tmp;
    let k = 0;
    this.petals.forEach((p, i) => {
      const h = p.u.uHalf.value as number;
      const sweep = p.u.uSweep.value as number;
      const len = p.u.uLen.value as number;
      const a = Math.sin(h);
      const c = Math.cos(h);
      const tint = this.colors.petals[i].tint;
      for (let j = 0; j < 5 && k < RIM_SAMPLES; j++) {
        const f = (j / 4 - 0.5) * sweep * 0.9;
        v.set(a * Math.cos(f) * len, a * Math.sin(f) * len, c * len)
          .applyMatrix4(p.mesh.matrixWorld)
          .applyMatrix4(this.camera.matrixWorldInverse);
        const r = Math.hypot(v.x, v.y) / Math.max(-v.z, 0.01) / T;
        let w = Math.min(Math.max((r - 0.62) / 0.33, 0), 1);
        w = w * w * (3 - 2 * w);
        sa[k] = Math.atan2(v.y, v.x);
        sw[k] = w;
        sc[k].set(tint[0], tint[1], tint[2]);
        k++;
      }
    });
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.canvas.removeEventListener("webglcontextlost", this.handleLost, false);
    this.scene.traverse((o) => {
      const m = o as Mesh;
      m.geometry?.dispose();
      const mat = m.material;
      if (Array.isArray(mat)) mat.forEach((x) => x.dispose());
      else mat?.dispose();
    });
    this.final.material.dispose();
    this.composer.dispose();
    this.renderer.dispose();
    if (!this.lost) this.renderer.forceContextLoss();
  }
}
