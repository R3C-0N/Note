// Traduction des états de l'assistant en grandeurs continues du moteur d'origine
// (energy, flow…). Le moteur de test n'avait pas d'états nommés : `energy` y venait
// de l'activité des agents (1 − e^(−activité/6), lissée sur 700 ms) et `flow`
// avançait de dt·(1 + 1,6·energy). Ici l'énergie cible est fixée par l'état.
// Module pur (aucun import de three) : testé sans WebGL.

export type OrbState = "idle" | "listen" | "search" | "write" | "done" | "error";

export const ORB_STATES: readonly OrbState[] = ["idle", "listen", "search", "write", "done", "error"];

/** Cibles par état : `energy` (luminosité, vitesse), `dim` (erreur : éteint et désature). */
export const STATE_TARGETS: Record<OrbState, { energy: number; dim: number }> = {
  idle: { energy: 0.08, dim: 0 },
  listen: { energy: 0.4, dim: 0 },
  search: { energy: 0.7, dim: 0 },
  write: { energy: 1, dim: 0 },
  done: { energy: 0.25, dim: 0 },
  error: { energy: 0, dim: 1 },
};

/** États animés à pleine vitesse ; les autres « respirent » lentement (REST_PACE). */
export function isActive(state: OrbState): boolean {
  return state === "listen" || state === "search" || state === "write";
}

export function normState(s: unknown): OrbState {
  return (ORB_STATES as readonly unknown[]).includes(s) ? (s as OrbState) : "idle";
}

/** Vitesse relative de l'animation au repos (idle, done, error). */
export const REST_PACE = 0.4;

/** Valeurs de `flow` et de rotation figées sous mouvement réduit (moteur d'origine : flow = 20). */
export const REDUCED_FLOW = 20;

export type OrbSim = {
  energy: number;
  dim: number;
  /** Éclair du cœur à l'entrée en « done » (1 → 0). */
  flash: number;
  /** Temps d'animation des pétales (s), accéléré par l'énergie. */
  flow: number;
  /** Rotation lente de l'ensemble autour de y (rad). */
  spin: number;
};

export function newSim(state: OrbState, from?: OrbSim | null): OrbSim {
  const t = STATE_TARGETS[state];
  const sim: OrbSim = from
    ? { ...from }
    : { energy: t.energy, dim: t.dim, flash: 0, flow: 7.3, spin: 0 };
  if (state === "done" && from) sim.flash = 1;
  return sim;
}

/** Avance la simulation de `dtMs` (borné à 100 ms comme l'original). */
export function stepSim(sim: OrbSim, state: OrbState, dtMs: number, reduced: boolean): void {
  const t = STATE_TARGETS[state];
  if (reduced) {
    sim.energy = t.energy;
    sim.dim = t.dim;
    sim.flash = 0;
    sim.flow = REDUCED_FLOW;
    sim.spin = 0;
    return;
  }
  const dt = Math.min(Math.max(dtMs, 0), 100);
  sim.energy += (t.energy - sim.energy) * (1 - Math.exp(-dt / 700));
  sim.dim += (t.dim - sim.dim) * (1 - Math.exp(-dt / 500));
  sim.flash *= Math.exp(-dt / 600);
  if (sim.flash < 0.002) sim.flash = 0;
  // Repos : « respiration lente », pétales et rotation au ralenti.
  const pace = isActive(state) ? 1 : REST_PACE;
  sim.flow += (dt / 1000) * (1 + 1.6 * sim.energy) * (1 - 0.7 * sim.dim) * pace;
  sim.spin += dt * 5e-5 * pace;
}

/** Transition terminée : un état au repos peut passer à la cadence lente. */
export function settled(sim: OrbSim, state: OrbState): boolean {
  const t = STATE_TARGETS[state];
  return Math.abs(sim.energy - t.energy) < 0.004 && Math.abs(sim.dim - t.dim) < 0.004 && sim.flash === 0;
}
