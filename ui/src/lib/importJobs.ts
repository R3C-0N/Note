// Imports en cours (lot 4b, décision 19, src-tauri/README.md, « Import de
// fichiers depuis l'Explorateur ») : un toast de progression par dépôt, avec
// le nom du fichier en cours, une barre et « Annuler ». La progression arrive
// par l'événement `import-progress`, filtrée par workspace ET `dropId`.
import type { ImportProgress } from "./api";

export interface ImportJob {
  /** Identifiant du dépôt (`newDropId`), cité par la commande et l'événement. */
  dropId: string;
  /** Workspace de la commande (celui du dépôt). */
  W: string;
  /** Arbre (`importFiles`) ou éditeur (`attachFiles`). */
  target: "tree" | "editor";
  /** Éléments déposés (fichiers et dossiers de premier niveau). */
  count: number;
  /** Fichier en cours de copie (nom source), `null` avant le premier événement. */
  file: string | null;
  /** Octets copiés / taille du fichier en cours (`null` : inconnus). */
  done: number | null;
  total: number | null;
  /** « Annuler » demandé : bouton désactivé en attendant le rapport partiel. */
  cancelling: boolean;
}

/** Nouvel import : rien de copié pour l'instant. */
export function newJob(dropId: string, W: string, target: ImportJob["target"], count: number): ImportJob {
  return { dropId, W, target, count, file: null, done: null, total: null, cancelling: false };
}

/**
 * Applique un événement `import-progress` à la liste : seulement à l'import du
 * même workspace et du même `dropId` (un événement d'un autre dépôt, ou d'un
 * import d'un autre workspace au `dropId` identique, est ignoré). Renvoie la
 * même liste si rien ne change.
 */
export function applyProgress(jobs: readonly ImportJob[], p: ImportProgress): readonly ImportJob[] {
  const i = jobs.findIndex((j) => j.dropId === p.dropId && j.W === p.workspaceId);
  if (i < 0) return jobs;
  const next = jobs.slice();
  next[i] = { ...jobs[i], file: p.file, done: p.done, total: p.total };
  return next;
}

/** Avancement du fichier en cours, de 0 à 100 ; `null` : indéterminé (taille inconnue ou nulle). */
export function jobPercent(j: Pick<ImportJob, "done" | "total">): number | null {
  if (j.total === null || j.done === null || !(j.total > 0)) return null;
  return Math.max(0, Math.min(100, Math.round((j.done / j.total) * 100)));
}

/** Texte du toast de progression. */
export function jobLabel(j: Pick<ImportJob, "file" | "count" | "cancelling">): string {
  if (j.cancelling) return "Annulation de l'import…";
  if (j.file) return `Import de « ${j.file} »`;
  return j.count > 1 ? `Import de ${j.count} éléments…` : "Import en cours…";
}
