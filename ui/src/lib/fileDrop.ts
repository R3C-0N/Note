// Transport d'un dépôt de fichiers vers Rust (décision 9, src-tauri/README.md,
// « Import de fichiers depuis l'Explorateur ») : la page envoie
// `dataTransfer.files` par `chrome.webview.postMessageWithAdditionalObjects`
// sous un `dropId` généré ici ; Rust range les chemins sous cet id, puis la
// commande d'import le cite. Jamais de chemin venant de la page.

/** Forme acceptée pour un `dropId`. */
export const DROP_ID_RE = /^[A-Za-z0-9-]{1,64}$/;

/** Préfixe du message WebView2 (`note-drop:<id>`). */
export const DROP_MESSAGE_PREFIX = "note-drop:";

/** Nouvel identifiant de dépôt, à usage unique (`[A-Za-z0-9-]{1,64}`). */
export function newDropId(): string {
  const c = globalThis.crypto;
  if (c && typeof c.randomUUID === "function") return c.randomUUID();
  const bytes = new Uint8Array(16);
  if (c && typeof c.getRandomValues === "function") c.getRandomValues(bytes);
  else for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

interface WebView2Bridge {
  postMessageWithAdditionalObjects(message: unknown, objects: ArrayLike<unknown>): void;
}

/** Pont WebView2 de la page, s'il existe (absent hors WebView2 : navigateur, jsdom). */
function bridge(): WebView2Bridge | null {
  const wv = (globalThis as { chrome?: { webview?: Partial<WebView2Bridge> } }).chrome?.webview;
  return wv && typeof wv.postMessageWithAdditionalObjects === "function" ? (wv as WebView2Bridge) : null;
}

/**
 * Envoie les fichiers déposés à Rust sous `id`. `false` si l'id est invalide,
 * s'il n'y a aucun fichier, hors WebView2, ou si l'envoi lève une exception :
 * l'appelant n'appelle alors pas la commande d'import.
 */
export function postDroppedFiles(id: string, files: FileList | readonly File[] | null | undefined): boolean {
  if (!DROP_ID_RE.test(id) || !files || files.length === 0) return false;
  const wv = bridge();
  if (!wv) return false;
  try {
    wv.postMessageWithAdditionalObjects(DROP_MESSAGE_PREFIX + id, files);
    return true;
  } catch {
    return false;
  }
}

export type DropMode = "copy" | "move";

/** Copie par défaut ; Maj enfoncée au relâché = déplacer (lu sur le `drop`, jamais sur l'effet OLE). */
export function modeOf(e: Pick<MouseEvent, "shiftKey">): DropMode {
  return e.shiftKey ? "move" : "copy";
}
