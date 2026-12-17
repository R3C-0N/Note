// Image collée dans un `.md` ouvert hors espace (mode fichier simple,
// décisions du 16/12/2026 § 9) : commande `file_paste_image` à CORPS BINAIRE,
// hors des bindings générés (`tauri::ipc::Request` n'a pas de type specta),
// comme `paste_image` (voir `pasteTransport.ts`). En-tête `x-note-file` : id
// du fichier ouvert (Rust refuse tout autre id).
import { invoke } from "@tauri-apps/api/core";
import type { AppError, FilePasteReport } from "$bindings";

/** Nom IPC (`files::FILE_PASTE_IMAGE_COMMAND`). */
export const FILE_PASTE_IMAGE_COMMAND = "file_paste_image";

export type FilePasteResult = { status: "ok"; data: FilePasteReport } | { status: "error"; error: AppError };

const isAppError = (e: unknown): e is AppError =>
  !!e && typeof e === "object" && typeof (e as AppError).kind === "string" && typeof (e as AppError).message === "string";

/** Envoie l'image `bytes` collée dans le fichier ouvert `fileId`. */
export async function filePasteImage(fileId: string, bytes: Uint8Array | ArrayBuffer, confirmedLarge = false): Promise<FilePasteResult> {
  const headers: Record<string, string> = { "x-note-file": fileId };
  if (confirmedLarge) headers["x-note-confirmed-large"] = "1";
  const body = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  try {
    return { status: "ok", data: await invoke<FilePasteReport>(FILE_PASTE_IMAGE_COMMAND, body, { headers }) };
  } catch (e) {
    if (isAppError(e)) return { status: "error", error: e };
    throw e;
  }
}
