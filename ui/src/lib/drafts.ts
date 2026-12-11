// Brouillons : texte non enregistré d'une page dont le panneau a été détruit
// (conflit, échec d'écriture). Logique pure, testée à part.
import type { ErrorKind } from "$bindings";

/** Texte local non enregistré d'une page dont le panneau a été détruit. */
export interface Draft {
  text: string;
  /** Conflit avec une modification externe : n'est envoyé qu'au choix « Garder ma version ». */
  conflict: boolean;
  error: string | null;
  /** Workspace de la page (un brouillon d'un autre workspace n'est jamais envoyé). */
  W: string;
}

export type Drafts = Record<string, Draft>;

/**
 * Retire les brouillons des pages qui n'existent plus (supprimées dans l'app ou
 * hors de l'app). Renvoie le même objet si rien ne change.
 */
export function pruneDrafts(drafts: Drafts, exists: (id: string) => boolean): Drafts {
  const gone = Object.keys(drafts).filter((id) => !exists(id));
  if (!gone.length) return drafts;
  const rest = { ...drafts };
  for (const id of gone) delete rest[id];
  return rest;
}

export function withoutDrafts(drafts: Drafts, ids: string[]): Drafts {
  return pruneDrafts(drafts, (id) => !ids.includes(id));
}

/**
 * Faut-il garder un brouillon quand le panneau est détruit ? Non si l'utilisateur
 * a choisi de l'abandonner ou si l'espace a changé. Une page en `notFound` est
 * gardée (F1 : l'absence peut être passagère) ; `needsCheck` dit qu'il faut alors
 * confirmer la disparition avant de purger (`DraftKeeper.check`).
 */
export function shouldKeepDraft(o: { hasText: boolean; abandoned: boolean; sameWorkspace: boolean; errorKind: ErrorKind | null }): boolean {
  return o.hasText && !o.abandoned && o.sameWorkspace;
}

export const needsCheck = (errorKind: ErrorKind | null) => errorKind === "notFound";

export interface DraftKeeperDeps {
  get: () => Drafts;
  set: (d: Drafts) => void;
  /** La page figure-t-elle dans le dernier arbre relu ? */
  inTree: (id: string) => boolean;
  /** Confirme auprès du backend que la page n'existe plus (`getPage` ⇒ `notFound`). */
  confirmGone: (id: string) => Promise<boolean>;
  /** Appelé quand la disparition d'une page est confirmée (fermer ses onglets…). */
  onGone?: (id: string) => void;
  /** Délai avant confirmation : plus long que le regroupement du watcher (250 ms). */
  delayMs?: number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (h: unknown) => void;
}

/**
 * Purge des brouillons de pages disparues, SANS perte sur une disparition
 * transitoire (outil externe qui supprime puis recrée le fichier : git checkout,
 * synchro, éditeur…) : une page absente d'un arbre relu n'est purgée qu'après
 * `delayMs`, si elle est toujours absente de l'arbre ET que le backend confirme
 * `notFound`. Réapparue entre-temps ⇒ le brouillon est gardé.
 */
export class DraftKeeper {
  private readonly pending = new Map<string, unknown>();
  private readonly delay: number;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (h: unknown) => void;

  constructor(private readonly deps: DraftKeeperDeps) {
    this.delay = deps.delayMs ?? 1500;
    this.setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = deps.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));
  }

  /**
   * À appeler après chaque relecture de l'arbre, avec les autres pages suivies
   * (onglets, panneaux, commentaires) : absentes ⇒ vérification, présentes ⇒ annulée.
   */
  reconcile(watched: string[] = []): void {
    for (const id of new Set([...Object.keys(this.deps.get()), ...watched])) {
      if (this.deps.inTree(id)) this.cancel(id);
      else this.check(id);
    }
  }

  /** Une vérification de disparition est-elle en cours pour cette page ? */
  isPending(id: string): boolean {
    return this.pending.has(id);
  }

  /** Programme la vérification d'une page (relecture d'arbre, ou envoi en `notFound`). */
  check(id: string): void {
    if (this.pending.has(id)) return;
    this.pending.set(
      id,
      this.setTimer(() => void this.confirm(id), this.delay),
    );
  }

  private async confirm(id: string): Promise<void> {
    if (this.deps.inTree(id)) {
      this.pending.delete(id);
      return;
    }
    let gone = false;
    try {
      gone = await this.deps.confirmGone(id);
    } catch {
      gone = false;
    }
    this.pending.delete(id);
    if (!gone || this.deps.inTree(id)) return;
    if (this.deps.get()[id]) this.deps.set(withoutDrafts(this.deps.get(), [id]));
    this.deps.onGone?.(id);
  }

  private cancel(id: string): void {
    const h = this.pending.get(id);
    if (h !== undefined) this.clearTimer(h);
    this.pending.delete(id);
  }

  /** Changement de workspace : plus aucune vérification en attente. */
  reset(): void {
    for (const id of [...this.pending.keys()]) this.cancel(id);
  }
}

/** Résultat d'un nouvel essai d'envoi d'un brouillon : garder (avec l'erreur) ou retirer. */
export function afterRetry(errorKind: ErrorKind | null): "saved" | "drop" | "keep" {
  if (errorKind === null) return "saved";
  return errorKind === "notFound" ? "drop" : "keep";
}
