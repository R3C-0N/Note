// Toast récapitulatif d'un import (décision 18, src-tauri/README.md, « Import
// de fichiers depuis l'Explorateur ») : seulement les échecs, les avertissements
// et l'annulation ; un import sans incident n'affiche rien.
//
// Types locaux PROVISOIRES, à remplacer par ceux des bindings (lot 4b) quand
// les commandes `import_files` / `attach_files` existeront.

export type ImportedKind = "page" | "attachment" | "folder";

export interface ImportedItem {
  id: string;
  /** Nom final (après suffixe de collision). */
  name: string;
  kind: ImportedKind;
  /** Ex. « source non supprimée » (Maj : copie réussie, source verrouillée). */
  warning: string | null;
}

export interface FailedItem {
  /** Nom source. */
  name: string;
  /** `ErrorKind` du backend (ex. `invalidImport`, `io`). */
  kind: string;
  message: string;
}

export interface ImportReport {
  imported: ImportedItem[];
  failed: FailedItem[];
  cancelled: boolean;
}

export interface ImportToast {
  /** Niveau du toast (`app.toast`) : `error` s'il y a un échec, sinon `warn` s'il y a un avertissement, sinon `info` (annulation seule). */
  level: "error" | "warn" | "info";
  text: string;
}

/** Noms cités au plus dans une liste ; au-delà : « et N autres ». */
const MAX_NAMES = 3;

const KIND_LABEL: Record<string, string> = {
  invalidImport: "source refusée",
  io: "erreur disque",
  pathTooLong: "chemin trop long",
  unsafeWrite: "écriture refusée",
  notFound: "introuvable",
};

const q = (name: string) => `« ${name} »`;
const plural = (n: number, one: string, many: string) => (n > 1 ? many : one);

function nameList(names: string[]): string {
  const shown = names.slice(0, MAX_NAMES).map(q).join(", ");
  const rest = names.length - MAX_NAMES;
  return rest > 0 ? `${shown} et ${rest} ${plural(rest, "autre", "autres")}` : shown;
}

function failureReason(f: FailedItem): string {
  const label = KIND_LABEL[f.kind];
  const msg = f.message.trim();
  if (label && msg) return `${label} : ${msg}`;
  return label || msg || "échec";
}

/** Texte du toast, ou `null` si rien à signaler. */
export function importReportToast(r: ImportReport): ImportToast | null {
  const lines: string[] = [];

  if (r.failed.length === 1) {
    const f = r.failed[0];
    lines.push(`${q(f.name)} non importé (${failureReason(f)}).`);
  } else if (r.failed.length > 1) {
    const shown = r.failed.slice(0, MAX_NAMES).map((f) => `${q(f.name)} (${failureReason(f)})`);
    const rest = r.failed.length - MAX_NAMES;
    const more = rest > 0 ? ` et ${rest} ${plural(rest, "autre", "autres")}` : "";
    lines.push(`${r.failed.length} fichiers non importés : ${shown.join(", ")}${more}.`);
  }

  // Avertissements regroupés par texte, dans l'ordre d'apparition.
  const byWarning = new Map<string, string[]>();
  for (const i of r.imported) {
    const w = i.warning?.trim();
    if (!w) continue;
    const names = byWarning.get(w) ?? [];
    names.push(i.name);
    byWarning.set(w, names);
  }
  for (const [w, names] of byWarning) {
    lines.push(
      names.length === 1
        ? `${q(names[0])} importé, ${w}.`
        : `${names.length} fichiers importés, ${w} : ${nameList(names)}.`,
    );
  }

  if (r.cancelled) {
    const n = r.imported.length;
    lines.push(n ? `Import annulé : ${n} ${plural(n, "élément importé conservé", "éléments importés conservés")}.` : "Import annulé.");
  }

  if (!lines.length) return null;
  const level = r.failed.length ? "error" : byWarning.size ? "warn" : "info";
  return { level, text: lines.join(" ") };
}

/** Texte seul du toast (voir `importReportToast`), ou `null`. */
export function importReportText(r: ImportReport): string | null {
  return importReportToast(r)?.text ?? null;
}
