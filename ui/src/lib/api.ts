// Accès au backend : bindings générés (tauri-specta) + déballage des résultats.
import { commands, events } from "$bindings";
import type { AppError, ErrorKind } from "$bindings";

export { commands, events };
export type * from "$bindings";

/** Erreur typée renvoyée par une commande (`{status:"error", error:{kind,message}}`). */
export class ApiError extends Error {
  readonly kind: ErrorKind;
  constructor(err: AppError) {
    super(err.message);
    this.kind = err.kind;
    this.name = "ApiError";
  }
}

type Res<T> = { status: "ok"; data: T } | { status: "error"; error: AppError };

/** Déballe un résultat de commande : renvoie `data` ou lève une `ApiError`. */
export async function call<T>(p: Promise<Res<T>>): Promise<T> {
  const r = await p;
  if (r.status === "ok") return r.data;
  throw new ApiError(r.error);
}

export const isKind = (e: unknown, kind: ErrorKind): boolean => e instanceof ApiError && e.kind === kind;

/** Message lisible en français pour une erreur quelconque. */
export function errorText(e: unknown): string {
  if (e instanceof ApiError) {
    const prefix: Partial<Record<ErrorKind, string>> = {
      notFound: "Introuvable",
      unsafeWrite: "Écriture refusée",
      pathTooLong: "Chemin trop long",
      invalidPath: "Dossier refusé",
      invalidWorkspace: "Espace de travail invalide",
      workspaceMissing: "Dossier de l'espace introuvable",
      invalidMove: "Déplacement impossible",
      notAFolder: "Pas un dossier",
      invalidInput: "Valeur invalide",
      invalidImport: "Import refusé",
      io: "Erreur disque",
      indexLocked: "Index de recherche verrouillé",
    };
    const p = prefix[e.kind];
    return p ? `${p} : ${e.message}` : e.message;
  }
  return e instanceof Error ? e.message : String(e);
}

/** Les icônes par défaut du backend sont des glyphes Segoe (zone privée Unicode) : « pas d'icône choisie ». */
export function isDefaultIcon(icon: string | null | undefined): boolean {
  if (!icon) return true;
  const cp = icon.codePointAt(0) ?? 0;
  return cp >= 0xe000 && cp <= 0xf8ff;
}

/** Icône par défaut du backend (page / dossier), utilisée par « Retirer ». */
export const DEFAULT_PAGE_ICON = "\u{E8A5}";
export const DEFAULT_FOLDER_ICON = "\u{E8B7}";
