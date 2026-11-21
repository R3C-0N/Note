// @vitest-environment jsdom
// Garde contre les dépôts externes (main.ts → dropGuard.ts) : seuls les fichiers
// et liens externes sont bloqués ; le glisser de texte interne (CodeMirror,
// <input>) ne doit pas recevoir un `drop` déjà `defaultPrevented`.
import { afterEach, describe, expect, it } from "vitest";
import { installDropGuard, isExternalDrag } from "../dropGuard";

/** jsdom n'a ni DragEvent ni DataTransfer : un Event annulable porteur d'un faux `dataTransfer`. */
function dragEvent(type: "dragover" | "drop", types: string[]) {
  const e = new Event(type, { bubbles: true, cancelable: true });
  const dataTransfer = { types, dropEffect: "move" };
  Object.defineProperty(e, "dataTransfer", { value: dataTransfer });
  return { e, dataTransfer };
}

describe("dropGuard", () => {
  let uninstall: (() => void) | null = null;
  afterEach(() => {
    uninstall?.();
    uninstall = null;
    document.body.innerHTML = "";
  });

  it("isExternalDrag : Files ou text/uri-list seulement", () => {
    expect(isExternalDrag({ types: ["Files"] })).toBe(true);
    expect(isExternalDrag({ types: ["text/plain", "text/uri-list"] })).toBe(true);
    expect(isExternalDrag({ types: ["text/plain", "text/html"] })).toBe(false);
    expect(isExternalDrag(null)).toBe(false);
  });

  it("drop / dragover de fichiers ⇒ preventDefault (dropEffect = none)", () => {
    uninstall = installDropGuard(window);
    const input = document.body.appendChild(document.createElement("input"));
    const over = dragEvent("dragover", ["Files"]);
    input.dispatchEvent(over.e);
    expect(over.e.defaultPrevented).toBe(true);
    expect(over.dataTransfer.dropEffect).toBe("none");
    const drop = dragEvent("drop", ["text/uri-list"]);
    input.dispatchEvent(drop.e);
    expect(drop.e.defaultPrevented).toBe(true);
  });

  it("glisser de texte interne ⇒ drop laissé intact (CodeMirror et <input> le traitent)", () => {
    uninstall = installDropGuard(window);
    const el = document.body.appendChild(document.createElement("div"));
    let seenPrevented: boolean | null = null;
    el.addEventListener("drop", (e) => (seenPrevented = e.defaultPrevented));
    const over = dragEvent("dragover", ["text/plain"]);
    el.dispatchEvent(over.e);
    expect(over.e.defaultPrevented).toBe(false);
    expect(over.dataTransfer.dropEffect).toBe("move");
    const drop = dragEvent("drop", ["text/plain", "text/html"]);
    el.dispatchEvent(drop.e);
    expect(seenPrevented).toBe(false);
  });

  it("retirée ⇒ plus rien n'est bloqué", () => {
    installDropGuard(window)();
    const drop = dragEvent("drop", ["Files"]);
    document.body.dispatchEvent(drop.e);
    expect(drop.e.defaultPrevented).toBe(false);
  });
});
