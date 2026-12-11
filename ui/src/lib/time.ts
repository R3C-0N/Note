// Dates relatives en français (« Modifié aujourd'hui, 14:02 », « il y a 2 h »).

const pad = (n: number) => String(n).padStart(2, "0");
const hm = (d: Date) => `${pad(d.getHours())}:${pad(d.getMinutes())}`;
const DAYS = ["dimanche", "lundi", "mardi", "mercredi", "jeudi", "vendredi", "samedi"];
const MONTHS = ["janv.", "févr.", "mars", "avr.", "mai", "juin", "juil.", "août", "sept.", "oct.", "nov.", "déc."];

function dayDiff(d: Date, now: Date): number {
  const a = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const b = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  return Math.round((b - a) / 86400000);
}

/** Libellé d'en-tête de page : « Modifié aujourd'hui, 14:02 », « Modifié hier, 09:10 », « Modifié mardi », « Modifié le 12 nov. ». */
export function editedLabel(iso: string, now = new Date()): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const diff = dayDiff(d, now);
  if (diff <= 0) return `Modifié aujourd'hui, ${hm(d)}`;
  if (diff === 1) return `Modifié hier, ${hm(d)}`;
  if (diff < 7) return `Modifié ${DAYS[d.getDay()]}`;
  const year = d.getFullYear() !== now.getFullYear() ? ` ${d.getFullYear()}` : "";
  return `Modifié le ${d.getDate()} ${MONTHS[d.getMonth()]}${year}`;
}

/** Méta courte des tuiles « Récents » : « à l'instant », « il y a 5 min », « il y a 2 h », « Hier », « mardi », « 12 nov. ». */
export function shortAgo(iso: string | null, now = new Date()): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const s = Math.max(0, (now.getTime() - d.getTime()) / 1000);
  if (s < 60) return "à l'instant";
  if (s < 3600) return `il y a ${Math.floor(s / 60)} min`;
  const diff = dayDiff(d, now);
  if (diff === 0) return `il y a ${Math.floor(s / 3600)} h`;
  if (diff === 1) return "Hier";
  if (diff < 7) return DAYS[d.getDay()];
  return `${d.getDate()} ${MONTHS[d.getMonth()]}`;
}

/** Date d'un commentaire : « aujourd'hui 14:02 », « 12 nov. 09:30 ». */
export function commentDate(iso: string, now = new Date()): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const diff = dayDiff(d, now);
  if (diff <= 0) return `aujourd'hui ${hm(d)}`;
  if (diff === 1) return `hier ${hm(d)}`;
  return `${d.getDate()} ${MONTHS[d.getMonth()]} ${hm(d)}`;
}
