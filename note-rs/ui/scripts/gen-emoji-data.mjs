// Génère src/lib/emojiData.ts (données du sélecteur d'emoji, EmojiPicker.svelte).
//
// Sources (à télécharger dans un dossier vide, une seule fois ; rien n'est lu au
// lancement de l'app) :
//   emoji-test.txt   https://unicode.org/Public/emoji/15.0/emoji-test.txt
//   emoji-data.txt   https://unicode.org/Public/15.0.0/ucd/emoji/emoji-data.txt
//   fr.json          https://raw.githubusercontent.com/unicode-org/cldr-json/main/cldr-json/cldr-annotations-full/annotations/fr/annotations.json
//   frd.json         https://raw.githubusercontent.com/unicode-org/cldr-json/main/cldr-json/cldr-annotations-derived-full/annotationsDerived/fr/annotations.json
//
// Usage (depuis note-rs/ui) : node scripts/gen-emoji-data.mjs <dossier-sources> [src/lib/emojiData.ts]
import { readFileSync, writeFileSync } from "node:fs";

const [src, out = "src/lib/emojiData.ts"] = process.argv.slice(2);
if (!src) {
  console.error("usage : node scripts/gen-emoji-data.mjs <dossier-sources> [sortie]");
  process.exit(2);
}
const test = readFileSync(src + "/emoji-test.txt", "utf8");
const data = readFileSync(src + "/emoji-data.txt", "utf8");
const fr = JSON.parse(readFileSync(src + "/fr.json", "utf8")).annotations.annotations;
const frd = JSON.parse(readFileSync(src + "/frd.json", "utf8")).annotationsDerived.annotations;

const GROUPS = {
  "Smileys & Emotion": ["smileys", "Smileys et émotions", "😀"],
  "People & Body": ["people", "Personnes", "👋"],
  "Animals & Nature": ["nature", "Animaux et nature", "🐻"],
  "Food & Drink": ["food", "Nourriture et boissons", "🍔"],
  "Travel & Places": ["travel", "Voyages et lieux", "✈️"],
  "Activities": ["activities", "Activités", "⚽"],
  "Objects": ["objects", "Objets", "💡"],
  "Symbols": ["symbols", "Symboles", "❤️"],
  "Flags": ["flags", "Drapeaux", "🏁"],
};
const MOD = ["\u{1F3FB}", "\u{1F3FC}", "\u{1F3FD}", "\u{1F3FE}", "\u{1F3FF}"];
const MOD_RE = /[\u{1F3FB}-\u{1F3FF}]/gu;

// Emoji_Modifier_Base (pour le contrôle final uniquement).
const modBase = [];
for (const line of data.split("\n")) {
  const m = line.match(/^([0-9A-F]+)(?:\.\.([0-9A-F]+))?\s*;\s*Emoji_Modifier_Base\b/);
  if (m) modBase.push([parseInt(m[1], 16), parseInt(m[2] ?? m[1], 16)]);
}
const isModBase = (cp) => modBase.some(([a, b]) => cp >= a && cp <= b);

// Emoji « fully-qualified » des groupes retenus (hors « Component »).
const rows = [];
let group = null;
for (const line of test.split("\n")) {
  const g = line.match(/^# group: (.+)$/);
  if (g) {
    group = g[1].trim();
    continue;
  }
  const m = line.match(/^[0-9A-F ]+;\s*fully-qualified\s*# (\S+) E[\d.]+ (.+)$/);
  if (m && GROUPS[group]) rows.push({ e: m[1], en: m[2].trim(), group });
}

// Rattachement des variantes de teinte par les points de code (et non par les
// libellés, dont la forme varie : « person: light skin tone, blond hair ») :
// variante = base sans FE0F où chaque personne porte le même modificateur.
const key = (e) => e.replace(/️/g, "");
const bases = new Map(rows.filter((r) => !MOD_RE.test(r.e)).map((r) => [key(r.e), r]));
MOD_RE.lastIndex = 0;
const tones = new Map(); // clé de base -> [5 variantes]
const toneRows = new Set();
for (const r of rows) {
  const mods = r.e.match(MOD_RE);
  if (!mods) continue;
  toneRows.add(r);
  if (new Set(mods).size !== 1) continue; // teintes mélangées (🫱🏻‍🫲🏼) : non proposées
  const k = key(r.e).replace(MOD_RE, "");
  if (!bases.has(k)) continue;
  const t = tones.get(k) ?? new Array(5);
  t[MOD.indexOf(mods[0])] = r.e;
  tones.set(k, t);
}

const ann = (e) => fr[e] ?? fr[key(e)] ?? frd[e] ?? frd[key(e)];
const derive = (e, mod) => {
  const cps = [...key(e)];
  return cps[0] + mod + cps.slice(1).join("");
};

let total = 0, toneRule = 0, toneExplicit = 0, missingFr = 0;
const noTone = [];
const cats = Object.entries(GROUPS).map(([g, [id, label, icon]]) => {
  const lines = [];
  for (const r of rows.filter((r) => r.group === g && !toneRows.has(r))) {
    const a = ann(r.e);
    if (!a) missingFr++;
    const name = (a?.tts?.[0] ?? r.en).replace(/[\t\n]/g, " ");
    const lname = name.toLowerCase();
    const kw = new Set(
      [...(a?.default ?? []), ...r.en.replace(/[:,]/g, " ").split(/\s+/)]
        .map((s) => s.toLowerCase().trim())
        .filter((s) => s && !lname.includes(s)),
    );
    const vars = tones.get(key(r.e));
    let tone = "";
    if (vars && vars.every(Boolean)) {
      if (vars.every((v, i) => v === derive(r.e, MOD[i]))) {
        tone = "1";
        toneRule++;
      } else {
        tone = vars.join(" ");
        toneExplicit++;
      }
    } else if (isModBase(r.e.codePointAt(0))) {
      noTone.push(`${r.e} ${r.en}`);
    }
    lines.push([r.e, name, [...kw].join(" "), tone].join("\t").replace(/\t+$/, ""));
    total++;
  }
  return { id, label, icon, data: lines.join("\n") };
});

const body = `// Fichier GÉNÉRÉ par scripts/gen-emoji-data.mjs — ne pas éditer à la main.
// Source : Unicode emoji-test.txt 15.0 (emoji « fully-qualified », sans les variantes
// de teinte, hors groupe « Component ») + annotations CLDR françaises
// (cldr-annotations-full / cldr-annotations-derived-full, fr) pour les noms et mots-clés.
// ${total} emoji. Une ligne par emoji : emoji \t nom \t mots-clés \t teintes, où
// teintes = "1" (variante obtenue en insérant le modificateur après le 1er point de
// code, sans FE0F) ou les 5 variantes explicites séparées par des espaces.
export type EmojiCategoryData = { id: string; label: string; icon: string; data: string };
export const EMOJI_CATEGORIES: EmojiCategoryData[] = ${JSON.stringify(cats, null, 1)};
`;
writeFileSync(out, body);
console.log(JSON.stringify({ total, toneRule, toneExplicit, missingFr, bytes: Buffer.byteLength(body) }));
console.log(`Sans teinte malgré un Emoji_Modifier_Base en tête (${noTone.length}) :\n` + noTone.join("\n"));
