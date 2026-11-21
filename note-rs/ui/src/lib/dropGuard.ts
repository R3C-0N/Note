// Garde contre les dépôts EXTERNES (fichiers de l'Explorateur, liens d'un
// navigateur) : rien ne se dépose depuis l'extérieur, éditeur compris
// (CodeMirror insérerait le texte des fichiers). Le glisser de texte interne
// (sélection dans l'éditeur ou un champ) n'est pas touché : CodeMirror ignore
// un `drop` déjà `defaultPrevented`, il ne faut donc bloquer que l'externe.
// `dragDropEnabled: false` (tauri.conf.json) laisse ces événements à la page.
// L'import de fichiers déposés depuis l'Explorateur est prévu plus tard.

/** Le glisser transporte-t-il des fichiers ou des liens externes ? */
export function isExternalDrag(dt: Pick<DataTransfer, "types"> | null | undefined): boolean {
  const types = dt?.types ?? [];
  return Array.from(types).some((t) => t === "Files" || t === "text/uri-list");
}

type DragLike = Event & { dataTransfer?: DataTransfer | null };

/** `dragover` / `drop` d'un glisser externe : refusé (`dropEffect = "none"`) et sans effet. */
export function guardExternalDrop(e: DragLike) {
  if (!isExternalDrag(e.dataTransfer)) return;
  e.preventDefault();
  if (e.type === "dragover" && e.dataTransfer) e.dataTransfer.dropEffect = "none";
}

/** Installe la garde en capture sur `target` ; renvoie la fonction qui la retire. */
export function installDropGuard(target: Pick<Window, "addEventListener" | "removeEventListener"> = window): () => void {
  target.addEventListener("dragover", guardExternalDrop, true);
  target.addEventListener("drop", guardExternalDrop, true);
  return () => {
    target.removeEventListener("dragover", guardExternalDrop, true);
    target.removeEventListener("drop", guardExternalDrop, true);
  };
}
