// Mise à jour installée depuis la fenêtre principale (mode fichier simple,
// décisions du 16/12/2026 § 5) : l'installateur ferme Note sans passer par
// `onCloseRequested`. Avant l'installation, la fenêtre principale demande à
// la fenêtre « Fichiers » de vider son tampon et attend sa réponse.
//
// Échange par événements Tauri adressés à une fenêtre (`emitTo`) :
// `files-flush` (id) → `files-flush-ack` (id, tout de suite) → `files-flushed`
// (id, résultat). Sans accusé de réception rapide, il n'y a pas de fenêtre
// « Fichiers » : rien à attendre.
import { emitTo, listen } from "@tauri-apps/api/event";

const FLUSH = "files-flush";
const ACK = "files-flush-ack";
const DONE = "files-flushed";

type Ask = { id: string };
type Done = { id: string; saved: boolean };

/** Délais : accusé de réception, puis fin de l'écriture. */
export const ACK_MS = 800;
export const DONE_MS = 5000;

/** Côté fenêtre principale : `true` si rien n'attend dans la fenêtre « Fichiers ». */
export async function flushFilesWindow(): Promise<boolean> {
  const id = crypto.randomUUID();
  const offs: (() => void)[] = [];
  try {
    let acked = false;
    let resolveAck!: () => void;
    const ack = new Promise<void>((r) => (resolveAck = r));
    let resolveDone!: (v: boolean) => void;
    const done = new Promise<boolean>((r) => (resolveDone = r));
    offs.push(await listen<Ask>(ACK, (e) => e.payload.id === id && ((acked = true), resolveAck())));
    offs.push(await listen<Done>(DONE, (e) => e.payload.id === id && resolveDone(e.payload.saved)));
    await emitTo("files", FLUSH, { id } satisfies Ask);
    await Promise.race([ack, new Promise((r) => setTimeout(r, ACK_MS))]);
    if (!acked) return true;
    return await Promise.race([done, new Promise<boolean>((r) => setTimeout(() => r(false), DONE_MS))]);
  } catch {
    return true; // hors de Tauri
  } finally {
    offs.forEach((off) => off());
  }
}

/** Côté fenêtre « Fichiers » : répond aux demandes avec `flushAll`. */
export async function serveFlushRequests(flushAll: () => Promise<boolean>): Promise<() => void> {
  return listen<Ask>(FLUSH, async (e) => {
    const { id } = e.payload;
    await emitTo("main", ACK, { id } satisfies Ask).catch(() => {});
    const saved = await flushAll().catch(() => false);
    await emitTo("main", DONE, { id, saved } satisfies Done).catch(() => {});
  });
}
