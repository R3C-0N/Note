// Dépôt de fichiers de l'Explorateur sur l'éditeur (lot 4b, décisions de base
// « Déposé sur l'éditeur », 10 et 11, src-tauri/README.md, « Import de fichiers
// depuis l'Explorateur ») : position du dépôt suivie pendant la copie, liens
// insérés à cette position en une transaction. Séparé de `PagePane.svelte`
// pour être testé sans composant. Lot L6 (décisions du 27/11/2026, section 8) :
// `insertImported`, cœur commun avec le collage (`app.pasteIntoPage`) ; en
// copie, liens insérés avec leurs jetons d'annulation (Ctrl+Z met les fichiers
// de côté, Ctrl+Y les remet) ; en déplacement (Maj), Ctrl+Z ne retire que le lien.
import type { DropMode } from "./fileDrop";
import { modeOf } from "./fileDrop";
import type { TrackedPos } from "./markdown/editor";

/**
 * Éditeur qui reçoit les liens d'un import (dépôt ou collage) : cœur commun
 * `insertImported`. `PagePane` le fournit autour de `MarkdownEditor`.
 */
export interface EditorLinkTarget {
  /**
   * Page affichée MAINTENANT par cet éditeur ; `null` : panneau détruit,
   * éditeur remplacé, workspace changé. Comparée avant / après l'import : deux
   * pages au texte identique ne rendent pas la position périmée.
   */
  currentPageId(): string | null;
  /** Éditeur en lecture seule (bascule de workspace en cours…). */
  readOnly(): boolean;
  /**
   * `insertLinks` de l'éditeur, avec les jetons d'annulation de l'import (Ctrl+Z
   * met les fichiers de côté, Ctrl+Y les remet) ; `false` : position périmée
   * (document remplacé), lecture seule, rien à insérer.
   */
  insertLinks(at: TrackedPos, links: readonly string[], tokens: readonly string[]): boolean;
}

/** Pourquoi des liens importés n'ont pas été insérés (`insertImported`). */
export type NotInsertedReason = "pageChanged" | "readOnly" | "stale";

/**
 * Cœur commun au dépôt et au collage dans l'éditeur (décisions du 27/11/2026,
 * section 8) : UNE insertion de tous les liens, avec leurs jetons, à la
 * position suivie `at`, si l'éditeur montre toujours `pageId` et n'est pas en
 * lecture seule. Sinon les jetons sont relâchés (`release` : les fichiers
 * restent, plus rien ne les met de côté) et le motif est rendu. Le suivi `at`
 * n'est pas relâché ici (l'appelant le relâche dans tous les cas).
 */
export function insertImported(
  target: EditorLinkTarget,
  pageId: string,
  at: TrackedPos,
  links: readonly string[],
  tokens: readonly string[],
  release: (tokens: readonly string[]) => void,
): "inserted" | NotInsertedReason {
  const same = target.currentPageId() === pageId;
  const ro = same && target.readOnly();
  if (same && !ro && target.insertLinks(at, links, tokens)) return "inserted";
  if (tokens.length) release(tokens);
  return !same ? "pageChanged" : ro ? "readOnly" : "stale";
}

/** Éditeur visé, vu du dépôt (`PagePane` le fournit autour de `MarkdownEditor`). */
export interface EditorDropTarget extends EditorLinkTarget {
  dropPos(e: { clientX: number; clientY: number }): number;
  trackPos(pos: number): TrackedPos;
}

/** Liens d'un import à insérer, et leurs jetons d'annulation (copie seulement). */
export interface AttachedLinks {
  links: string[];
  tokens: string[];
}

export interface EditorDropDeps<F> {
  /**
   * Transmet les fichiers (synchrone, avant tout `await`) puis les importe à
   * côté de la page : liens à insérer et jetons (aucun en déplacement), ou
   * `null` (erreur déjà signalée).
   */
  attach(pageId: string, files: F, mode: DropMode): Promise<AttachedLinks | null>;
  /** Jetons d'un import dont les liens n'ont pas été insérés (`app.releasePasteTokens`). */
  release(tokens: readonly string[]): void;
  toast(kind: "info" | "warn" | "error", text: string): void;
  /** Copie dans le presse-papiers ; `false` si impossible. */
  copy?(text: string): Promise<boolean>;
}

export interface EditorDropEvent<F> {
  clientX: number;
  clientY: number;
  shiftKey: boolean;
  /** Fichiers déposés (`DataTransfer.files`). */
  files: F | null | undefined;
}

export type EditorDropResult = "inserted" | "refused" | "failed" | "empty" | "notInserted";

export const READ_ONLY_REFUSAL = "Dépôt refusé : la page est en lecture seule.";
export const PAGE_CHANGED = "la page a changé";

/** Liens cités au plus dans le toast « non insérés ». */
const MAX_LINKS = 3;

/**
 * Traite un dépôt de fichiers sur l'éditeur. Synchrone jusqu'à l'appel de
 * `attach` (qui transmet les fichiers pendant l'événement). Refusé (sans
 * appel) si l'éditeur est en lecture seule. Après la copie, liens insérés à la
 * position suivie (`TrackedPos`, jamais `t.pos` figé) avec leurs jetons (en
 * copie : Ctrl+Z met les fichiers de côté, comme pour un collage ; en
 * déplacement, aucun jeton : Ctrl+Z ne retire que le lien) ; sinon (page
 * changée, position périmée, lecture seule entre-temps) jetons relâchés et
 * toast avec les liens, copiés dans le presse-papiers si possible. Suivi
 * toujours relâché.
 */
export async function dropOnEditor<F extends { length: number }>(
  target: EditorDropTarget,
  e: EditorDropEvent<F>,
  deps: EditorDropDeps<F>,
): Promise<EditorDropResult> {
  const files = e.files;
  if (!files || files.length === 0) return "refused";
  const pageId = target.currentPageId();
  if (!pageId) return "refused";
  if (target.readOnly()) {
    deps.toast("warn", READ_ONLY_REFUSAL);
    return "refused";
  }
  const t = target.trackPos(target.dropPos(e));
  try {
    const got = await deps.attach(pageId, files, modeOf(e));
    if (!got) return "failed";
    const { links, tokens } = got;
    if (!links.length) {
      if (tokens.length) deps.release(tokens);
      return "empty";
    }
    const r = insertImported(target, pageId, t, links, tokens, (tk) => deps.release(tk));
    if (r === "inserted") return "inserted";
    await notInserted(links, r === "readOnly" ? "la page est en lecture seule" : PAGE_CHANGED, deps);
    return "notInserted";
  } finally {
    t.release();
  }
}

async function notInserted<F>(links: string[], reason: string, deps: EditorDropDeps<F>) {
  let copied = false;
  if (deps.copy) {
    try {
      copied = await deps.copy(links.join("\n"));
    } catch {
      copied = false;
    }
  }
  const shown = links.slice(0, MAX_LINKS).join(" ");
  const rest = links.length - MAX_LINKS;
  const more = rest > 0 ? ` et ${rest} ${rest > 1 ? "autres" : "autre"}` : "";
  deps.toast("warn", `Liens non insérés (${reason}${copied ? ", copiés dans le presse-papiers" : ""}) : ${shown}${more}`);
}

/** Copie via `navigator.clipboard` ; `false` si indisponible ou refusé. */
export async function copyToClipboard(text: string): Promise<boolean> {
  try {
    const c = globalThis.navigator?.clipboard;
    if (!c?.writeText) return false;
    await c.writeText(text);
    return true;
  } catch {
    return false;
  }
}
