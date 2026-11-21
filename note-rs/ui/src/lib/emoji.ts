// Emojis proposés par le sélecteur d'icône (ceux de la maquette), avec des mots-clés
// français/anglais pour la recherche.
export const EMOJIS: { e: string; k: string }[] = [
  { e: "🎯", k: "cible objectif target goal" },
  { e: "📖", k: "livre lecture book read" },
  { e: "🎛️", k: "console mixage mixer audio" },
  { e: "🗒️", k: "note bloc notepad" },
  { e: "📓", k: "carnet journal notebook" },
  { e: "📁", k: "dossier folder" },
  { e: "💡", k: "idée ampoule idea" },
  { e: "📝", k: "mémo écrire memo write" },
  { e: "📌", k: "épingle punaise pin" },
  { e: "🗂️", k: "classeur intercalaires index" },
  { e: "🧭", k: "boussole compass" },
  { e: "🚀", k: "fusée lancement rocket launch" },
  { e: "🧪", k: "test expérience lab" },
  { e: "🛠️", k: "outils tools" },
  { e: "📊", k: "graphique stats chart" },
  { e: "📅", k: "calendrier date calendar" },
  { e: "✅", k: "fait coche done check" },
  { e: "🔖", k: "marque-page signet bookmark" },
  { e: "💬", k: "bulle discussion chat comment" },
  { e: "🎨", k: "palette art design" },
  { e: "🎵", k: "musique note music" },
  { e: "🌱", k: "pousse plante grow" },
  { e: "🔥", k: "feu fire" },
  { e: "⭐", k: "étoile star" },
  { e: "🧠", k: "cerveau brain" },
  { e: "📦", k: "paquet colis box" },
  { e: "🏠", k: "maison home" },
  { e: "✈️", k: "avion voyage travel" },
  { e: "🍳", k: "cuisine recette cook" },
  { e: "💼", k: "travail mallette work" },
  { e: "🔒", k: "cadenas privé lock" },
  { e: "❤️", k: "coeur cœur heart" },
];

export function filterEmojis(q: string) {
  const s = q.trim().toLowerCase();
  if (!s) return EMOJIS;
  return EMOJIS.filter((x) => x.k.includes(s) || x.e === s);
}
