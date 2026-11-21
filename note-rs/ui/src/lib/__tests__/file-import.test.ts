// Import de fichiers, logique front pure (lot 4a) : transport (fileDrop.ts),
// toast récapitulatif (importReport.ts), URL d'aperçu (attachments.ts), icônes (fileIcon.ts).
import { afterEach, describe, expect, it, vi } from "vitest";
import { attachmentUrl, extensionOf, percentDecode, resolveAttachmentPath } from "../attachments";
import { DEFAULT_ATTACHMENT_ICON, fileIcon } from "../fileIcon";
import { DROP_ID_RE, modeOf, newDropId, postDroppedFiles } from "../fileDrop";
import { type ImportReport, importReportText, importReportToast } from "../importReport";
import type { ErrorKind } from "../api";

describe("fileDrop", () => {
  afterEach(() => {
    delete (globalThis as { chrome?: unknown }).chrome;
  });

  it("newDropId : [A-Za-z0-9-]{1,64}, différent à chaque appel", () => {
    const ids = new Set(Array.from({ length: 50 }, () => newDropId()));
    expect(ids.size).toBe(50);
    for (const id of ids) expect(id).toMatch(DROP_ID_RE);
  });

  it("postDroppedFiles : message « note-drop:<id> » + fichiers via WebView2", () => {
    const post = vi.fn();
    (globalThis as { chrome?: unknown }).chrome = { webview: { postMessageWithAdditionalObjects: post } };
    const files = [{ name: "a.png" }, { name: "b.md" }] as unknown as File[];
    expect(postDroppedFiles("abc-123", files)).toBe(true);
    expect(post).toHaveBeenCalledWith("note-drop:abc-123", files);
  });

  it("postDroppedFiles : false hors WebView2, id invalide, aucun fichier, ou exception", () => {
    const files = [{ name: "a.png" }] as unknown as File[];
    expect(postDroppedFiles("abc", files)).toBe(false); // pas de chrome.webview
    const post = vi.fn();
    (globalThis as { chrome?: unknown }).chrome = { webview: { postMessageWithAdditionalObjects: post } };
    expect(postDroppedFiles("a/b", files)).toBe(false);
    expect(postDroppedFiles("", files)).toBe(false);
    expect(postDroppedFiles("x".repeat(65), files)).toBe(false);
    expect(postDroppedFiles("abc", [])).toBe(false);
    expect(post).not.toHaveBeenCalled();
    (globalThis as { chrome?: unknown }).chrome = { webview: { postMessageWithAdditionalObjects: () => { throw new Error("x"); } } };
    expect(postDroppedFiles("abc", files)).toBe(false);
  });

  it("modeOf : Maj = déplacer, sinon copier", () => {
    expect(modeOf({ shiftKey: false })).toBe("copy");
    expect(modeOf({ shiftKey: true })).toBe("move");
  });
});

describe("importReport", () => {
  const ok = (name: string, warning: string | null = null) => ({ id: name, name, kind: "attachment" as const, warning });
  const ko = (name: string, kind: ErrorKind = "invalidImport", message = "déjà dans le workspace") => ({ name, kind, message });
  const rep = (p: Partial<ImportReport>): ImportReport => ({ imported: [], failed: [], cancelled: false, ...p });

  it("sans échec ni avertissement ⇒ rien à afficher", () => {
    expect(importReportToast(rep({ imported: [ok("a.png"), ok("b.md")] }))).toBeNull();
    expect(importReportText(rep({}))).toBeNull();
  });

  it("un échec", () => {
    expect(importReportToast(rep({ imported: [ok("a.png")], failed: [ko("lien.lnk")] }))).toEqual({
      level: "error",
      text: "« lien.lnk » non importé (source refusée : déjà dans le workspace).",
    });
  });

  it("plusieurs échecs, liste tronquée à 3", () => {
    const t = importReportText(rep({ failed: [ko("a"), ko("b", "io", "accès refusé"), ko("c"), ko("d"), ko("e")] }));
    expect(t).toBe(
      "5 fichiers non importés : « a » (source refusée : déjà dans le workspace), « b » (erreur disque : accès refusé), « c » (source refusée : déjà dans le workspace) et 2 autres.",
    );
  });

  it("avertissement « source non supprimée » : un, puis plusieurs regroupés", () => {
    expect(importReportToast(rep({ imported: [ok("a.pdf", "source non supprimée"), ok("b.png")] }))).toEqual({
      level: "warn",
      text: "« a.pdf » importé, source non supprimée.",
    });
    expect(importReportText(rep({ imported: [ok("a.pdf", "source non supprimée"), ok("b.png", "source non supprimée")] }))).toBe(
      "2 fichiers importés, source non supprimée : « a.pdf », « b.png ».",
    );
  });

  it("échec + avertissement + annulation dans un seul toast", () => {
    const t = importReportToast(rep({ imported: [ok("a.pdf", "source non supprimée")], failed: [ko("x", "internal", "")], cancelled: true }));
    expect(t?.level).toBe("error");
    expect(t?.text).toBe("« x » non importé (échec). « a.pdf » importé, source non supprimée. Import annulé : 1 élément importé conservé.");
    expect(importReportToast(rep({ cancelled: true }))).toEqual({ level: "info", text: "Import annulé." });
  });
});

describe("attachmentUrl", () => {
  it("chemin relatif au dossier du .md, chaque segment encodé", () => {
    expect(attachmentUrl("w1", "Notes/Page.md", "image.png")).toBe("http://noteatt.localhost/w1/Notes/image.png");
    expect(attachmentUrl("w1", "Page.md", "img/Mon image é.png")).toBe("http://noteatt.localhost/w1/img/Mon%20image%20%C3%A9.png");
  });

  it("dossier-page : relatif à dossier/ (à côté de _index.md)", () => {
    expect(attachmentUrl("w1", "Projet/_index.md", "schéma.svg")).toBe("http://noteatt.localhost/w1/Projet/sch%C3%A9ma.svg");
  });

  it("<…> retiré, %xx décodé (puis réencodé), « 100% » laissé tel quel", () => {
    expect(attachmentUrl("w1", "Page.md", "<Mon image.png>")).toBe("http://noteatt.localhost/w1/Mon%20image.png");
    expect(attachmentUrl("w1", "Page.md", "Mon%20image.png")).toBe("http://noteatt.localhost/w1/Mon%20image.png");
    expect(attachmentUrl("w1", "Page.md", "<100% sûr.jpg>")).toBe("http://noteatt.localhost/w1/100%25%20s%C3%BBr.jpg");
    expect(percentDecode("a%2")).toBe("a%2");
    expect(percentDecode("%E2%82%AC")).toBe("€");
  });

  it("caractères réservés encodés (#, ?, &)", () => {
    expect(attachmentUrl("w1", "Page.md", "<a#b&c?.png>")).toBe("http://noteatt.localhost/w1/a%23b%26c%3F.png");
    expect(attachmentUrl("w1", "Page.md", "<a#b&c.png>")).toBe("http://noteatt.localhost/w1/a%23b%26c.png");
  });

  it("`..` : autorisé tant qu'il reste dans la racine, refusé s'il en sort", () => {
    expect(attachmentUrl("w1", "A/B/Page.md", "../img.png")).toBe("http://noteatt.localhost/w1/A/img.png");
    expect(attachmentUrl("w1", "A/Page.md", "../img.png")).toBe("http://noteatt.localhost/w1/img.png");
    expect(attachmentUrl("w1", "Page.md", "../img.png")).toBeNull();
    expect(attachmentUrl("w1", "A/Page.md", "../../img.png")).toBeNull();
    expect(attachmentUrl("w1", "Page.md", "%2E%2E/img.png")).toBeNull(); // `..` encodé
    expect(attachmentUrl("w1", "Page.md", "a/../../img.png")).toBeNull();
    expect(attachmentUrl("w1", "Page.md", "..\\img.png")).toBeNull(); // séparateur Windows
  });

  it("externe ou absolu ⇒ refusé", () => {
    for (const d of ["https://exemple.fr/a.png", "file:///C:/a.png", "C:\\img\\a.png", "C:/a.png", "//serveur/a.png", "/a.png", "\\a.png", "data:image/png;base64,xx", "%2Fa.png"]) {
      expect(attachmentUrl("w1", "Page.md", d)).toBeNull();
    }
  });

  it("pas une image ⇒ refusé ; extension sans casse", () => {
    for (const d of ["doc.pdf", "page.md", "a.html", "sans-extension", "a.png.exe"]) expect(attachmentUrl("w1", "Page.md", d)).toBeNull();
    for (const ext of ["png", "jpg", "jpeg", "gif", "webp", "bmp", "avif", "svg", "PNG", "JpG"]) {
      expect(attachmentUrl("w1", "Page.md", `a.${ext}`)).toBe(`http://noteatt.localhost/w1/a.${ext}`);
    }
  });

  it(".note/, segment avec « : », workspace vide, destination vide ⇒ refusé", () => {
    expect(attachmentUrl("w1", "Page.md", ".note/x.png")).toBeNull();
    expect(attachmentUrl("w1", "Page.md", ".NOTE/x.png")).toBeNull();
    expect(attachmentUrl("w1", "Page.md", "a.png:flux")).toBeNull();
    expect(attachmentUrl("", "Page.md", "a.png")).toBeNull();
    expect(attachmentUrl("w1", "Page.md", "<>")).toBeNull();
    expect(attachmentUrl("w1", "Page.md", "  ")).toBeNull();
  });

  it(".note contourné par points / espaces finaux (Windows les ignore) ⇒ refusé", () => {
    expect(attachmentUrl("w1", "Page.md", ".note./x.png")).toBeNull();
    expect(attachmentUrl("w1", "Page.md", ".NOTE /x.png")).toBeNull();
    expect(attachmentUrl("w1", "Page.md", "<.note. ./x.png>")).toBeNull();
    expect(attachmentUrl("w1", "Sous/Page.md", "../.note./x.png")).toBeNull();
  });

  it("segment réduit à rien par Windows (`...`, `. `) ⇒ refusé", () => {
    expect(attachmentUrl("w1", "Page.md", ".../x.png")).toBeNull();
    expect(attachmentUrl("w1", "Page.md", "<. /x.png>")).toBeNull();
  });

  it("encodages piégés : double encodage littéral, « : » et « \\ » encodés", () => {
    // Décodé une seule fois : `%2e%2e` reste un nom littéral, pas une traversée.
    expect(attachmentUrl("w1", "Page.md", "%252e%252e/x.png")).toBe("http://noteatt.localhost/w1/%252e%252e/x.png");
    expect(resolveAttachmentPath("Page.md", "%252e%252e/x.png")).toEqual(["%2e%2e", "x.png"]);
    expect(attachmentUrl("w1", "Page.md", "C%3A/x.png")).toBeNull();
    expect(attachmentUrl("w1", "Page.md", "..%5Cx.png")).toBeNull();
    expect(attachmentUrl("w1", "Page.md", "x.PNG")).toBe("http://noteatt.localhost/w1/x.PNG");
  });

  it("resolveAttachmentPath : segments normalisés (./, //, \\)", () => {
    expect(resolveAttachmentPath("A\\Page.md", "./b//c\\d.png")).toEqual(["A", "b", "c", "d.png"]);
  });

  it("extensionOf : points et espaces finaux retirés, minuscules", () => {
    expect(extensionOf("Photo.JPG")).toBe("jpg");
    expect(extensionOf("photo.png. . ")).toBe("png");
    expect(extensionOf("sans")).toBe("");
    expect(extensionOf(".gitignore")).toBe("gitignore");
  });
});

describe("fileIcon", () => {
  it("icône selon l'extension, sans casse ; inconnue ⇒ trombone", () => {
    expect(fileIcon("photo.PNG")).toBe("🖼️");
    expect(fileIcon("rapport.pdf")).toBe("📕");
    expect(fileIcon("budget.xlsx")).toBe("📊");
    expect(fileIcon("son.mp3")).toBe("🎵");
    expect(fileIcon("setup.exe")).toBe("⚙️");
    expect(fileIcon("archive.zip")).toBe("🗜️");
    expect(fileIcon("bizarre.xyz")).toBe(DEFAULT_ATTACHMENT_ICON);
    expect(fileIcon("sans-extension")).toBe(DEFAULT_ATTACHMENT_ICON);
  });
});
