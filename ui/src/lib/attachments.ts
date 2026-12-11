// Pièces jointes : URL d'aperçu servie par le protocole interne `noteatt`
// (décision 16, src-tauri/README.md, « Import de fichiers depuis
// l'Explorateur ») : `http://noteatt.localhost/<workspaceId>/<chemin>`, chemin
// relatif à la racine du workspace, chaque segment encodé. Rust revérifie tout
// (workspace actif, chemin canonisé sous la racine, `.note/`, extension) :
// ce filtre-ci évite seulement de demander ce qui serait refusé.

/** Origine du protocole (WebView2 sert un schéma personnalisé en `http://<schéma>.localhost`). */
export const ATTACHMENT_ORIGIN = "http://noteatt.localhost";

/** Images affichées en mode « Riche » (décision 20). */
export const IMAGE_EXTENSIONS: ReadonlySet<string> = new Set(["png", "jpg", "jpeg", "gif", "webp", "bmp", "avif", "svg"]);

/** Extension en minuscules (points et espaces finaux retirés, comme Windows), `""` si aucune. */
export function extensionOf(name: string): string {
  const n = name.replace(/[. ]+$/, "");
  const m = /\.([^./\\]+)$/.exec(n);
  return m ? m[1].toLowerCase() : "";
}

/** Décode les suites `%xx` valides ; laisse intact ce qui ne se décode pas (ex. « 100% »). */
export function percentDecode(s: string): string {
  return s.replace(/(?:%[0-9a-fA-F]{2})+/g, (m) => {
    try {
      return decodeURIComponent(m);
    } catch {
      return m;
    }
  });
}

/** Nom tel que Windows le compare : points et espaces finaux retirés, minuscules. */
function winName(seg: string): string {
  return seg.replace(/[. ]+$/, "").toLowerCase();
}

/** Destination de lien externe (`https:`, `mailto:`, `C:`, `//hôte`…) ou absolue. */
function isExternalOrAbsolute(dest: string): boolean {
  return /^[a-z][a-z0-9+.-]*:/i.test(dest) || /^[/\\]/.test(dest);
}

/**
 * Chemin relatif au workspace (segments) d'une destination de lien écrite dans
 * la page `pageRel` (`PageMeta.relativePath`, ex. `Dossier/Page.md` ou
 * `Dossier/_index.md`), ou `null` : destination vide, externe ou absolue, `..`
 * qui sort de la racine, segment invalide (`:`, caractère de contrôle, réduit
 * à rien sans ses points et espaces finaux, ex. `...`), ou visant `.note/`
 * (comparé comme Windows : `.note.`, `.NOTE ` compris).
 */
export function resolveAttachmentPath(pageRel: string, dest: string): string[] | null {
  let d = dest.trim();
  if (d.startsWith("<") && d.endsWith(">")) d = d.slice(1, -1);
  if (!d || isExternalOrAbsolute(d)) return null;
  d = percentDecode(d);
  if (isExternalOrAbsolute(d)) return null;
  const base = pageRel.split(/[/\\]/).slice(0, -1);
  const out: string[] = [];
  for (const seg of [...base, ...d.split(/[/\\]/)]) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      if (!out.length) return null; // sortirait de la racine
      out.pop();
      continue;
    }
    // eslint-disable-next-line no-control-regex
    if (/[:\u0000-\u001f]/.test(seg)) return null;
    // Windows ignore points et espaces finaux : `...` ou `. ` ne désigneraient rien de sûr.
    if (!winName(seg)) return null;
    out.push(seg);
  }
  if (!out.length) return null;
  if (winName(out[0]) === ".note") return null; // aussi `.note.`, `.NOTE `
  return out;
}

/**
 * URL d'aperçu de l'image `dest` (destination brute d'un `![…](dest)`, avec
 * ou sans `<…>`, `%xx` décodé) écrite dans la page `pageRel` du workspace
 * `W` ; `null` si refusée (voir `resolveAttachmentPath`) ou pas une image.
 */
export function attachmentUrl(W: string, pageRel: string, dest: string): string | null {
  if (!W) return null;
  const segs = resolveAttachmentPath(pageRel, dest);
  if (!segs || !IMAGE_EXTENSIONS.has(extensionOf(segs[segs.length - 1]))) return null;
  return `${ATTACHMENT_ORIGIN}/${encodeURIComponent(W)}/${segs.map(encodeURIComponent).join("/")}`;
}
