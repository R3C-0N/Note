// Pièces jointes : présélection du nom, changement d'extension, noms refusés, message de suppression.
import { describe, expect, it } from "vitest";
import { attachmentNameError, countLabel, deleteDetails, extOf, extensionChange, extensionWarning, stemEnd } from "../attachmentName";

describe("stemEnd / extOf (présélection sans l'extension)", () => {
  it.each([
    ["rapport.pdf", "rapport", "pdf"],
    ["archive.tar.gz", "archive.tar", "gz"],
    ["LISEZMOI", "LISEZMOI", ""],
    [".env", ".env", ""],
    ["point final.", "point final.", ""],
    ["a.pdf.", "a", "pdf"],
    ["a.pdf ", "a", "pdf"],
    ["a.pdf. .", "a", "pdf"],
  ])("%s ⇒ présélection « %s », extension « %s »", (name, stem, ext) => {
    expect(name.slice(0, stemEnd(name))).toBe(stem);
    expect(extOf(name)).toBe(ext);
  });
});

describe("extensionChange", () => {
  it("même extension (casse ignorée) ⇒ null", () => {
    expect(extensionChange("photo.png", "vacances.png")).toBeNull();
    expect(extensionChange("photo.PNG", "photo.png")).toBeNull();
    expect(extensionChange("LISEZMOI", "README")).toBeNull();
  });
  it("points et espaces finaux ignorés (comme Windows et le backend) ⇒ pas d'avertissement", () => {
    expect(extensionChange("a.pdf", "a.pdf.")).toBeNull();
    expect(extensionChange("a.pdf", "a.pdf ")).toBeNull();
    expect(extensionChange("a.pdf", "a.pdf. .")).toBeNull();
    expect(extensionChange("a.pdf", "b.PDF..")).toBeNull();
  });
  it("extension changée, retirée ou ajoutée", () => {
    expect(extensionChange("a.pdf", "a.txt")).toEqual({ from: "pdf", to: "txt" });
    expect(extensionChange("a.pdf", "a")).toEqual({ from: "pdf", to: "" });
    expect(extensionChange("a", "a.zip")).toEqual({ from: "", to: "zip" });
    expect(extensionChange("a.pdf", "  a.doc  ")).toEqual({ from: "pdf", to: "doc" });
  });
  it("avertissement en français selon le cas", () => {
    expect(extensionWarning({ from: "pdf", to: "txt" })).toContain("remplacer l'extension « .pdf » par « .txt »");
    expect(extensionWarning({ from: "pdf", to: "" })).toContain("retirer l'extension « .pdf »");
    expect(extensionWarning({ from: "", to: "zip" })).toContain("ajouter l'extension « .zip »");
  });
});

describe("attachmentNameError (noms refusés avant tout avertissement)", () => {
  it.each(["notes.md", "NOTES.MD", "_index.md", "_INDEX.md", "a.md.", "a.md . ", ".md"])("« %s » ⇒ refusé (.md réservé aux pages)", (name) => {
    expect(attachmentNameError(name)).toMatch(/extension « \.md »/);
  });
  it.each([".", " . ", "..."])("« %s » ⇒ refusé (vide après normalisation)", (name) => {
    expect(attachmentNameError(name)).toBe("Le nom du fichier ne peut pas être vide.");
  });
  it.each(["rapport.pdf", "a.md.pdf", "md", "notes.mdx", "LISEZMOI"])("« %s » ⇒ accepté", (name) => {
    expect(attachmentNameError(name)).toBeNull();
  });
});

describe("countLabel / deleteDetails (accords)", () => {
  it.each([
    [1, 0, "1 page"],
    [3, 0, "3 pages"],
    [1, 1, "1 page et 1 pièce jointe"],
    [4, 1, "4 pages et 1 pièce jointe"],
    [3, 2, "3 pages et 2 pièces jointes"],
    [0, 2, "2 pièces jointes"],
    [0, 0, "0 page"],
  ])("%i page(s), %i pièce(s) jointe(s) ⇒ « %s »", (p, a, s) => {
    expect(countLabel(p, a)).toBe(s);
  });

  it("dossier : pages et pièces jointes à part ; autres fichiers seulement si otherFiles > 0", () => {
    const p = { pages: ["F", "p1", "img", "p2", "pdf"], attachments: ["img", "pdf"], otherFiles: 0 };
    expect(deleteDetails(p, true)).toEqual(["3 pages et 2 pièces jointes (le dossier et son contenu)"]);
    const withOther = deleteDetails({ ...p, otherFiles: 1 }, true);
    expect(withOther[1]).toMatch(/^1 autre fichier du dossier, non affiché dans l'arbre/);
    expect(deleteDetails({ ...p, otherFiles: 3 }, true)[1]).toMatch(/^3 autres fichiers du dossier, non affichés dans l'arbre/);
  });

  it("page simple : pas de décompte", () => {
    expect(deleteDetails({ pages: ["p"], attachments: [], otherFiles: 0 }, false)).toEqual([]);
  });

  it("cas E2E « Journal » : 4 pages et 1 pièce jointe, aucun « autre fichier »", () => {
    // `pages` = tout (dossier compris) ; `attachments` = la pièce jointe seule.
    const lines = deleteDetails({ pages: ["J", "a", "b", "c", "photo"], attachments: ["photo"], otherFiles: 0 }, true).join("\n");
    expect(lines).toMatch(/4 pages et 1 pièce jointe/);
    expect(lines).not.toMatch(/autre fichier/);
  });
});
