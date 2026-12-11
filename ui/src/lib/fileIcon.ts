// Icône d'une pièce jointe dans l'arbre, d'après son extension (décision
// « Autre fichier déposé dans l'arbre ⇒ pièce jointe »). Emoji : `PageIcon`
// affiche tel quel une icône qui n'est pas un glyphe Segoe par défaut.
import { extensionOf } from "./attachments";

const ICONS: ReadonlyArray<readonly [string, readonly string[]]> = [
  ["🖼️", ["png", "jpg", "jpeg", "gif", "webp", "bmp", "avif", "svg", "ico", "tif", "tiff", "heic"]],
  ["📕", ["pdf"]],
  ["📝", ["doc", "docx", "docm", "odt", "rtf"]],
  ["📊", ["xls", "xlsx", "xlsm", "ods", "csv"]],
  ["📽️", ["ppt", "pptx", "pptm", "odp"]],
  ["📄", ["txt", "log", "md"]],
  ["🎵", ["mp3", "wav", "m4a", "flac", "ogg", "aac", "wma"]],
  ["🎬", ["mp4", "webm", "mkv", "mov", "avi", "wmv"]],
  ["🗜️", ["zip", "7z", "rar", "tar", "gz", "bz2", "xz"]],
  ["⚙️", ["exe", "msi", "bat", "cmd", "ps1", "vbs", "lnk", "dll", "com", "scr"]],
  ["💻", ["js", "ts", "rs", "py", "cs", "json", "xml", "html", "htm", "css", "yml", "yaml", "toml", "sh", "c", "cpp", "h", "java"]],
];

const BY_EXT = new Map<string, string>(ICONS.flatMap(([icon, exts]) => exts.map((e) => [e, icon] as const)));

/** Icône par défaut d'une pièce jointe d'extension inconnue. */
export const DEFAULT_ATTACHMENT_ICON = "📎";

/** Icône d'une pièce jointe d'après son nom (extension sans casse). */
export function fileIcon(name: string): string {
  return BY_EXT.get(extensionOf(name)) ?? DEFAULT_ATTACHMENT_ICON;
}
