// Destination d'un lien Markdown `[t](x)` vue comme un fichier (lot 5b) : sert à
// distinguer un lien vers une pièce jointe (absente ⇒ « Fichier introuvable »)
// d'un lien vers une page (absente ⇒ proposition de la créer).

/**
 * Nom du fichier visé par la destination `raw` d'un lien Markdown si elle a une
 * extension autre que `.md` (ex. `docs/Rapport%20final.pdf#p=2` ⇒
 * `Rapport final.pdf`) ; sinon `null` : lien wiki `[[…]]`, page `.md`, ou
 * destination sans extension (traitée comme un titre de page). L'extension est
 * alphanumérique (1 à 8 caractères, au moins une lettre) : `Dr. Martin` ou `Budget v1.2` restent des titres.
 */
export function linkedFileName(raw: string): string | null {
  let s = raw.trim();
  if (!s || s.startsWith("[[")) return null;
  if (s.startsWith("<") && s.endsWith(">")) s = s.slice(1, -1);
  s = s.split("#")[0].split("?")[0];
  try {
    s = decodeURIComponent(s);
  } catch {
    // séquence % invalide : nom laissé tel quel
  }
  const name = s.split(/[\\/]/).pop()?.trim() ?? "";
  const ext = /\.([A-Za-z0-9]{1,8})$/.exec(name)?.[1];
  // Extension purement numérique (`Budget v1.2`) : version dans un titre, pas un fichier.
  if (!ext || !/[A-Za-z]/.test(ext) || ext.toLowerCase() === "md") return null;
  return name;
}
