// @vitest-environment jsdom
// Garde des dépôts externes (main.ts → dropGuard.ts) : fichiers bloqués hors
// des zones `[data-file-drop]`, acceptés en copie dedans ; `drop` externe
// toujours `defaultPrevented` (ni navigation, ni texte inséré) ; le glisser de
// texte interne (CodeMirror, <input>) n'est jamais touché.
import { afterEach, describe, expect, it } from "vitest";
import { fileDropZone, hasFiles, installDropGuard, isExternalDrag } from "../dropGuard";

/** jsdom n'a ni DragEvent ni DataTransfer : un Event annulable porteur d'un faux `dataTransfer`. */
function dragEvent(type: "dragenter" | "dragover" | "drop", types: string[]) {
  const e = new Event(type, { bubbles: true, cancelable: true });
  const dataTransfer = { types, dropEffect: "move" };
  Object.defineProperty(e, "dataTransfer", { value: dataTransfer });
  return { e, dataTransfer };
}

/** Zone `[data-file-drop]` avec un enfant (on survole l'enfant, comme une ligne de l'arbre). */
function zone(kind: "tree" | "editor") {
  const z = document.body.appendChild(document.createElement("div"));
  z.dataset.fileDrop = kind;
  const child = z.appendChild(document.createElement("span"));
  return { z, child };
}

describe("dropGuard", () => {
  let uninstall: (() => void) | null = null;
  afterEach(() => {
    uninstall?.();
    uninstall = null;
    document.body.innerHTML = "";
  });

  it("isExternalDrag : Files ou text/uri-list seulement ; hasFiles : Files seulement", () => {
    expect(isExternalDrag({ types: ["Files"] })).toBe(true);
    expect(isExternalDrag({ types: ["text/plain", "text/uri-list"] })).toBe(true);
    expect(isExternalDrag({ types: ["text/plain", "text/html"] })).toBe(false);
    expect(isExternalDrag(null)).toBe(false);
    expect(hasFiles({ types: ["Files"] })).toBe(true);
    expect(hasFiles({ types: ["text/uri-list"] })).toBe(false);
    expect(hasFiles(undefined)).toBe(false);
  });

  it("fileDropZone : zone la plus proche, sinon null", () => {
    const { child } = zone("tree");
    expect(fileDropZone(child)).toBe("tree");
    expect(fileDropZone(document.body)).toBeNull();
    expect(fileDropZone(child.appendChild(document.createTextNode("x")))).toBe("tree");
    expect(fileDropZone(null)).toBeNull();
  });

  it("fichiers hors zone ⇒ bloqués (dragenter / dragover : dropEffect = none ; drop : preventDefault)", () => {
    uninstall = installDropGuard(window);
    const input = document.body.appendChild(document.createElement("input"));
    for (const type of ["dragenter", "dragover"] as const) {
      const ev = dragEvent(type, ["Files"]);
      input.dispatchEvent(ev.e);
      expect(ev.e.defaultPrevented).toBe(true);
      expect(ev.dataTransfer.dropEffect).toBe("none");
    }
    const drop = dragEvent("drop", ["Files"]);
    input.dispatchEvent(drop.e);
    expect(drop.e.defaultPrevented).toBe(true);
  });

  it("fichiers dans une zone (arbre ou éditeur) ⇒ autorisés en copie ; drop quand même preventDefault (pas de navigation)", () => {
    uninstall = installDropGuard(window);
    for (const kind of ["tree", "editor"] as const) {
      const { child } = zone(kind);
      const over = dragEvent("dragover", ["Files"]);
      child.dispatchEvent(over.e);
      expect(over.e.defaultPrevented).toBe(true);
      expect(over.dataTransfer.dropEffect).toBe("copy");
      // La zone reçoit bien le drop (en bulle), déjà annulé : CodeMirror ne l'insère pas.
      let seen: boolean | null = null;
      child.addEventListener("drop", (e) => (seen = e.defaultPrevented));
      const drop = dragEvent("drop", ["Files"]);
      child.dispatchEvent(drop.e);
      expect(seen).toBe(true);
    }
  });

  it("text/uri-list sans Files ⇒ bloqué partout, zones comprises", () => {
    uninstall = installDropGuard(window);
    const { child } = zone("editor");
    const over = dragEvent("dragover", ["text/plain", "text/uri-list"]);
    child.dispatchEvent(over.e);
    expect(over.e.defaultPrevented).toBe(true);
    expect(over.dataTransfer.dropEffect).toBe("none");
    const drop = dragEvent("drop", ["text/uri-list"]);
    child.dispatchEvent(drop.e);
    expect(drop.e.defaultPrevented).toBe(true);
  });

  it("glisser de texte interne ⇒ laissé intact, dans une zone comme ailleurs (CodeMirror et <input> le traitent)", () => {
    uninstall = installDropGuard(window);
    const { child } = zone("editor");
    const plain = document.body.appendChild(document.createElement("div"));
    for (const el of [child, plain]) {
      let seenPrevented: boolean | null = null;
      el.addEventListener("drop", (e) => (seenPrevented = e.defaultPrevented));
      const over = dragEvent("dragover", ["text/plain"]);
      el.dispatchEvent(over.e);
      expect(over.e.defaultPrevented).toBe(false);
      expect(over.dataTransfer.dropEffect).toBe("move");
      const drop = dragEvent("drop", ["text/plain", "text/html"]);
      el.dispatchEvent(drop.e);
      expect(seenPrevented).toBe(false);
    }
  });

  it("retirée ⇒ plus rien n'est bloqué", () => {
    installDropGuard(window)();
    const drop = dragEvent("drop", ["Files"]);
    document.body.dispatchEvent(drop.e);
    expect(drop.e.defaultPrevented).toBe(false);
  });
});
