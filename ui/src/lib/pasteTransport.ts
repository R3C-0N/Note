// Transport d'une image collée sans chemin (capture d'écran, « Copier
// l'image »…) vers Rust : commande `paste_image` à CORPS BINAIRE
// (`tauri::ipc::Request`, `InvokeBody::Raw`). `Request` n'ayant pas de type
// specta, la commande est hors des bindings générés : cette enveloppe est écrite
// à la main (src-tauri/src/paste.rs, `PASTE_IMAGE_COMMAND`, en-têtes `HEADER_*`).
// Aucun nom n'est envoyé : Rust lit le format dans la signature des octets et
// nomme le fichier « Image collée AAAA-MM-JJ HH-MM-SS.<ext> ».
import { invoke } from "@tauri-apps/api/core";
import type { AppError, PasteReport } from "$bindings";

/** Nom IPC (`PASTE_IMAGE_COMMAND`). */
export const PASTE_IMAGE_COMMAND = "paste_image";
/** Au-delà, demander confirmation à l'utilisateur (`CONFIRM_PASTE_BYTES`, 50 Mio). */
export const CONFIRM_PASTE_BYTES = 50 * 1024 * 1024;
/** Refusé par Rust au-delà (`MAX_PASTE_BYTES`, 256 Mio). */
export const MAX_PASTE_BYTES = 256 * 1024 * 1024;

/** Même forme que les résultats des bindings (`call` de `api.ts` les déballe). */
export type PasteResult = { status: "ok"; data: PasteReport } | { status: "error"; error: AppError };

const isAppError = (e: unknown): e is AppError =>
  !!e && typeof e === "object" && typeof (e as AppError).kind === "string" && typeof (e as AppError).message === "string";

/**
 * Envoie l'image `bytes` à coller sur la page `pageId` du workspace attendu
 * `expectedWorkspaceId`. `confirmedLarge` : l'utilisateur a confirmé un
 * collage de plus de 50 Mo (sinon Rust refuse en `invalidInput`).
 */
export async function pasteImage(
  expectedWorkspaceId: string,
  pageId: string,
  bytes: Uint8Array | ArrayBuffer,
  confirmedLarge = false,
): Promise<PasteResult> {
  const headers: Record<string, string> = { "x-note-workspace": expectedWorkspaceId, "x-note-page": pageId };
  if (confirmedLarge) headers["x-note-confirmed-large"] = "1";
  const body = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  try {
    return { status: "ok", data: await invoke<PasteReport>(PASTE_IMAGE_COMMAND, body, { headers }) };
  } catch (e) {
    if (isAppError(e)) return { status: "error", error: e };
    throw e;
  }
}
