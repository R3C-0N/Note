// Autosave débouncé : `schedule(texte)` à chaque frappe, envoi `delay` ms après
// la dernière ; `flush()` force l'envoi immédiat (fermeture d'onglet, bascule de
// workspace, fermeture de fenêtre). Un seul envoi en vol à la fois : un texte
// planifié pendant un envoi part juste après, jamais en parallèle.
//
// Rien n'est jamais perdu en silence :
// - un envoi qui échoue remet son texte en file (sauf si un plus récent attend) :
//   `dirty` reste vrai, `flush()` réessaie une fois et renvoie `false` si ça échoue encore ;
// - `suspend()` (conflit avec une modification externe) garde le texte sans
//   l'envoyer ; seul `resume()` (« Garder ma version ») ou `discard()` (« Recharger ») en sort.

export type SaveFn = (text: string) => Promise<void>;

export interface AutosaverOptions {
  delay?: number;
  onError?: (e: unknown) => void;
  onStateChange?: (s: AutosaveState) => void;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (h: unknown) => void;
}

export type AutosaveState = "idle" | "pending" | "saving" | "error" | "suspended";

export class Autosaver {
  private timer: unknown = null;
  private queued: string | null = null;
  private inflight: Promise<boolean> | null = null;
  private suspended = false;
  /** Incrémenté par `discard()` : un envoi lancé avant ne remet pas son texte en file. */
  private generation = 0;
  private readonly delay: number;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (h: unknown) => void;
  state: AutosaveState = "idle";
  /** Identifiant libre (id de page) pour cibler un flush. */
  key: string | null = null;

  constructor(private readonly save: SaveFn, private readonly opts: AutosaverOptions = {}) {
    this.delay = opts.delay ?? 700;
    this.setTimer = opts.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = opts.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));
  }

  /** Vrai s'il reste un texte non enregistré (en attente, en échec, suspendu ou en cours d'envoi). */
  get dirty(): boolean {
    return this.queued !== null || this.inflight !== null;
  }

  get isSuspended(): boolean {
    return this.suspended;
  }

  private set(s: AutosaveState) {
    if (this.state !== s) {
      this.state = s;
      this.opts.onStateChange?.(s);
    }
  }

  private stopTimer() {
    if (this.timer !== null) this.clearTimer(this.timer);
    this.timer = null;
  }

  schedule(text: string): void {
    this.queued = text;
    if (this.suspended) return; // gardé, pas envoyé
    this.set("pending");
    this.stopTimer();
    this.timer = this.setTimer(() => {
      this.timer = null;
      void this.run();
    }, this.delay);
  }

  /** Conflit : plus aucun envoi jusqu'à `resume()` / `discard()` ; le texte en attente est gardé. */
  suspend(): void {
    this.suspended = true;
    this.stopTimer();
    this.set("suspended");
  }

  /** Sort de la suspension en envoyant `text` (la version locale choisie par l'utilisateur). */
  async resume(text?: string): Promise<boolean> {
    this.suspended = false;
    if (text !== undefined) this.queued = text;
    return this.flush();
  }

  /** Abandonne le texte en attente (l'utilisateur recharge la version du disque) et sort de la suspension. */
  discard(): void {
    this.stopTimer();
    this.generation++; // un envoi en vol qui échouerait ne remettra pas ce texte en file
    this.queued = null;
    this.suspended = false;
    if (!this.inflight) this.set("idle");
  }

  /** Attend la fin de l'envoi en vol (s'il y en a un), sans rien envoyer de plus. */
  async settled(): Promise<void> {
    while (this.inflight) await this.inflight;
  }

  /** @deprecated alias de `discard()`. */
  cancel(): void {
    this.discard();
  }

  /**
   * Envoie tout de suite le texte en attente et attend la fin des envois.
   * `true` : tout est enregistré ; `false` : échec (texte gardé) ou suspendu.
   */
  async flush(): Promise<boolean> {
    this.stopTimer();
    let retried = false;
    while (this.inflight || this.queued !== null) {
      if (this.inflight) {
        const ok = await this.inflight;
        if (!ok) {
          if (retried) return false;
          retried = true;
        }
        continue;
      }
      if (this.suspended) return false;
      const ok = await this.run();
      if (!ok) {
        if (retried) return false;
        retried = true;
      }
    }
    return true;
  }

  private run(): Promise<boolean> {
    if (this.inflight) return this.inflight; // repartira à la fin de l'envoi en cours
    const text = this.queued;
    if (text === null || this.suspended) return Promise.resolve(true);
    this.queued = null;
    this.set("saving");
    const gen = this.generation;
    const p = (async () => {
      await null; // `this.inflight = p` est posé avant que le corps ne s'exécute
      let ok = true;
      try {
        await this.save(text);
      } catch (e) {
        if (gen !== this.generation) {
          // texte abandonné entre-temps (« Recharger ») : ne surtout pas le remettre en file
        } else {
          ok = false;
          if (this.queued === null) this.queued = text; // remis en file : rien de perdu
          this.set("error");
          this.opts.onError?.(e);
        }
      }
      this.inflight = null;
      if (ok) {
        if (this.suspended) this.set("suspended");
        else if (this.queued === null) this.set("idle");
        else if (this.timer === null) return this.run(); // tapé pendant l'envoi
        else this.set("pending");
      }
      return ok;
    })();
    this.inflight = p;
    return p;
  }
}
