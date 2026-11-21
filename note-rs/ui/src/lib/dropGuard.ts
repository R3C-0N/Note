// Garde contre les dépôts EXTERNES (fichiers de l'Explorateur, liens d'un
// navigateur). `dragDropEnabled: false` (tauri.conf.json) laisse ces événements
// à la page ; installée par `main.ts`, en capture sur `window`.
//
// - `drop` externe (`Files` ou `text/uri-list`) : TOUJOURS `preventDefault()`
//   (ni navigation vers le fichier, ni texte du fichier inséré par CodeMirror,
//   qui ignore un `drop` déjà `defaultPrevented`). Le traitement (import) est
//   fait ensuite par la zone visée, qui reçoit l'événement en phase de bulle.
// - `dragover` avec `Files` dans une zone `[data-file-drop]` (arbre, éditeur) :
//   autorisé, `dropEffect = "copy"` (jamais « move » : l'Explorateur ne doit
//   pas supprimer la source ; le déplacement, Maj enfoncée, est fait par l'app
//   d'après `e.shiftKey`). Ailleurs, et `text/uri-list` sans `Files` partout :
//   refusé (`dropEffect = "none"`).
// - Le glisser de texte interne (sélection dans l'éditeur ou un champ) n'est
//   pas touché : seuls `Files` / `text/uri-list` sont concernés.
//
// Dans `dragenter` / `dragover`, `dataTransfer.files` est vide (Chromium) : la
// décision se prend sur `types`.

/** Le glisser transporte-t-il des fichiers ou des liens externes ? */
export function isExternalDrag(dt: Pick<DataTransfer, "types"> | null | undefined): boolean {
  const types = dt?.types ?? [];
  return Array.from(types).some((t) => t === "Files" || t === "text/uri-list");
}

/** Le glisser transporte-t-il des fichiers (Explorateur) ? */
export function hasFiles(dt: Pick<DataTransfer, "types"> | null | undefined): boolean {
  return Array.from(dt?.types ?? []).includes("Files");
}

/** Zone de dépôt de fichiers (`data-file-drop="tree" | "editor"`) contenant `target`, sinon `null`. */
export function fileDropZone(target: EventTarget | null): string | null {
  const el = target instanceof Element ? target : target instanceof Node ? target.parentElement : null;
  const zone = el?.closest<HTMLElement>("[data-file-drop]");
  return zone ? (zone.dataset.fileDrop ?? "") : null;
}

type DragLike = Event & { dataTransfer?: DataTransfer | null };

/** `dragenter` / `dragover` / `drop` d'un glisser externe (voir l'en-tête du fichier). */
export function guardExternalDrop(e: DragLike) {
  if (!isExternalDrag(e.dataTransfer)) return;
  e.preventDefault();
  if (e.type === "drop" || !e.dataTransfer) return;
  const allowed = hasFiles(e.dataTransfer) && fileDropZone(e.target) !== null;
  e.dataTransfer.dropEffect = allowed ? "copy" : "none";
}

const TYPES = ["dragenter", "dragover", "drop"] as const;

/** Installe la garde en capture sur `target` ; renvoie la fonction qui la retire. */
export function installDropGuard(target: Pick<Window, "addEventListener" | "removeEventListener"> = window): () => void {
  for (const t of TYPES) target.addEventListener(t, guardExternalDrop, true);
  return () => {
    for (const t of TYPES) target.removeEventListener(t, guardExternalDrop, true);
  };
}
