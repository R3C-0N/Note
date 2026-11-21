// Dépôt de fichiers de l'Explorateur sur l'éditeur (lot 4b, décisions de base
// « Déposé sur l'éditeur », 10 et 11, src-tauri/README.md, « Import de fichiers
// depuis l'Explorateur ») : position du dépôt suivie pendant la copie, liens
// insérés à cette position en une transaction. Séparé de `PagePane.svelte`
// pour être testé sans composant.
import type { DropMode } from "./fileDrop";
import { modeOf } from "./fileDrop";
import type { TrackedPos } from "./markdown/editor";

/** Éditeur visé, vu du dépôt (`PagePane` le fournit autour de `MarkdownEditor`). */
export interface EditorDropTarget {
  /**
   * Page affichée MAINTENANT par cet éditeur ; `null` : panneau détruit,
   * éditeur remplacé, workspace changé. Comparée avant / après la copie : deux
   * pages au texte identique ne rendent pas la position périmée.
   */
  currentPageId(): string | null;
  /** Éditeur en lecture seule (bascule de workspace en cours…). */
  readOnly(): boolean;
  dropPos(e: { clientX: number; clientY: number }): number;
  trackPos(pos: number): TrackedPos;
  /** `false` : position périmée (document remplacé), lecture seule, rien à insérer. */
  insertLinks(at: TrackedPos, links: readonly string[]): boolean;
}

export interface EditorDropDeps<F> {
  /**
   * Transmet les fichiers (synchrone, avant tout `await`) puis les importe à
   * côté de la page : liens à insérer, ou `null` (erreur déjà signalée).
   */
  attach(pageId: string, files: F, mode: DropMode): Promise<string[] | null>;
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
 * position suivie (`TrackedPos`, jamais `t.pos` figé), sinon (page changée,
 * position périmée, lecture seule entre-temps) toast avec les liens, copiés
 * dans le presse-papiers si possible. Suivi toujours relâché.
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
    const links = await deps.attach(pageId, files, modeOf(e));
    if (!links) return "failed";
    if (!links.length) return "empty";
    const same = target.currentPageId() === pageId;
    if (same && !target.readOnly() && target.insertLinks(t, links)) return "inserted";
    await notInserted(links, same && target.readOnly() ? "la page est en lecture seule" : PAGE_CHANGED, deps);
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
