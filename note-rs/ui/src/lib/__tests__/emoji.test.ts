// Données et logique du sélecteur d'emoji (emoji.ts / emojiData.ts).
import { describe, expect, it } from "vitest";
import { EMOJI_CATEGORIES } from "../emojiData";
import {
  HEAD_H,
  ROW_H,
  SUGGESTIONS,
  isRegionalFlag,
  layoutRows,
  normalize,
  parseCategory,
  scrollExtent,
  searchEmojis,
  visibleRange,
  withTone,
  type EmojiCategory,
} from "../emoji";

const all: EmojiCategory[] = EMOJI_CATEGORIES.map((c) => ({ ...c, emojis: parseCategory(c.data) }));
const flat = all.flatMap((c) => c.emojis);
const find = (e: string) => flat.find((x) => x.e === e)!;

describe("emojiData : jeu complet", () => {
  it("contient les 1870 emoji Unicode 15.0 (hors teintes), en 9 catégories", () => {
    expect(all.map((c) => c.id)).toEqual(["smileys", "people", "nature", "food", "travel", "activities", "objects", "symbols", "flags"]);
    expect(flat.length).toBe(1870);
    expect(new Set(flat.map((x) => x.e)).size).toBe(1870);
  });

  it("chaque emoji a un nom français", () => {
    expect(flat.every((x) => x.n.length > 0)).toBe(true);
    expect(find("😀").n).toBe("visage rieur");
    expect(find("🇫🇷").n).toBe("drapeau\u202F: France");
  });

  it("contient les suggestions de la maquette", () => {
    const set = new Set(flat.map((x) => x.e));
    expect(SUGGESTIONS.emojis.filter((x) => !set.has(x.e)).map((x) => x.e)).toEqual([]);
  });

  it("garde les séquences composées intactes (ZWJ, FE0F, drapeaux à tags)", () => {
    expect(find("🏳️‍🌈").e).toBe("\u{1F3F3}\uFE0F\u200D\u{1F308}");
    expect(find("👩‍💻")).toBeTruthy();
    expect(find("🏴󠁧󠁢󠁳󠁣󠁴󠁿")).toBeTruthy();
  });
});

describe("teintes de peau", () => {
  it("variante dérivée (modificateur après le 1er point de code, sans FE0F)", () => {
    expect(withTone(find("👍"), 3)).toBe("👍🏽");
    expect(withTone(find("☝️"), 1)).toBe("☝🏻");
    expect(withTone(find("👍"), 0)).toBe("👍");
  });

  it("variante explicite pour les séquences ZWJ", () => {
    expect(withTone(find("🧑‍🤝‍🧑"), 5)).toBe("🧑🏿‍🤝‍🧑🏿");
    expect(withTone(find("🏌️‍♂️"), 2)).toBe("🏌🏼‍♂️");
  });

  it("cheveux et barbe : variantes rattachées malgré leur libellé (« person: light skin tone, blond hair »)", () => {
    expect(withTone(find("👱"), 1)).toBe("👱🏻");
    expect(withTone(find("🧔"), 5)).toBe("🧔🏿");
    expect(withTone(find("🧔‍♂️"), 3)).toBe("🧔🏽‍♂️");
    expect(withTone(find("👱‍♀️"), 2)).toBe("👱🏼‍♀️");
    expect(withTone(find("👨‍🦰"), 4)).toBe("👨🏾‍🦰");
    expect(withTone(find("🧑‍🦲"), 1)).toBe("🧑🏻‍🦲");
  });

  it("les variantes de teinte ne sont pas des emoji à part dans la grille", () => {
    expect(flat.some((x) => /[\u{1F3FB}-\u{1F3FF}]/u.test(x.e))).toBe(false);
  });

  it("sans effet sur un emoji sans teinte", () => {
    expect(withTone(find("🐶"), 4)).toBe("🐶");
  });
});

describe("recherche", () => {
  const cats = [SUGGESTIONS, ...all];

  it("en français, sans accents ni casse", () => {
    expect(normalize("Cœur Étoile")).toBe("coeur etoile");
    expect(normalize("drapeau\u202F: France")).toBe("drapeau : france");
    expect(searchEmojis(cats, "etoile").map((x) => x.e)).toContain("⭐");
    expect(searchEmojis(cats, "chien").map((x) => x.e)).toContain("🐶");
  });

  it("en anglais (nom Unicode)", () => {
    expect(searchEmojis(cats, "rocket").map((x) => x.e)).toContain("🚀");
  });

  it("tous les mots doivent correspondre ; nom commençant par la requête en tête", () => {
    const r = searchEmojis(cats, "drapeau france");
    expect(r[0].e).toBe("🇫🇷");
    expect(searchEmojis(cats, "chat")[0].n.startsWith("chat")).toBe(true);
  });

  it("sans doublon suggestion / catégorie", () => {
    const r = searchEmojis(cats, "fusée").map((x) => x.e);
    expect(r.filter((e) => e === "🚀").length).toBe(1);
  });

  it("emoji collé, avec ou sans FE0F", () => {
    expect(searchEmojis(cats, "❤")[0].e).toBe("❤️");
    expect(searchEmojis(cats, "❤️")[0].e).toBe("❤️");
    expect(searchEmojis(cats, "🐶")[0].e).toBe("🐶");
  });

  it("requête vide : aucun résultat ; requête inconnue : vide", () => {
    expect(searchEmojis(cats, "  ")).toEqual([]);
    expect(searchEmojis(cats, "zzqqxx")).toEqual([]);
  });
});

describe("drapeaux de pays", () => {
  it("repérés (indicateurs régionaux et tags), pas les autres drapeaux", () => {
    expect(isRegionalFlag("🇫🇷")).toBe(true);
    expect(isRegionalFlag("🏴󠁧󠁢󠁥󠁮󠁧󠁿")).toBe(true);
    expect(isRegionalFlag("🏁")).toBe(false);
    expect(isRegionalFlag("🏳️‍🌈")).toBe(false);
  });
});

describe("grille virtualisée", () => {
  const { rows, height } = layoutRows([SUGGESTIONS, ...all], 8);

  it("hauteur = titres + rangées de 8", () => {
    const n = 1 + all.length;
    const r = Math.ceil(32 / 8) + all.reduce((s, c) => s + Math.ceil(c.emojis.length / 8), 0);
    expect(height).toBe(n * HEAD_H + r * ROW_H);
    expect(rows.length).toBe(n + r);
  });

  it("hauteur défilable : la dernière catégorie, même courte, peut monter en haut", () => {
    const short = layoutRows([SUGGESTIONS, { id: "x", label: "X", icon: "", emojis: SUGGESTIONS.emojis.slice(0, 3) }], 8);
    const lastHead = short.rows.filter((r) => r.kind === "h").at(-1)!;
    expect(short.height - lastHead.top).toBeLessThan(288);
    expect(scrollExtent(short.rows, short.height, 288)).toBe(lastHead.top + 288);
    // Dernière catégorie déjà assez longue : pas de marge.
    const big = layoutRows([{ id: "y", label: "Y", icon: "", emojis: flat.slice(0, 200) }], 8);
    expect(scrollExtent(big.rows, big.height, 288)).toBe(big.height);
  });

  it("ne garde que les lignes proches de la zone visible", () => {
    const [a, b] = visibleRange(rows, 0, 288);
    expect(a).toBe(0);
    expect(b - a).toBeLessThan(20);
    const mid = height / 2;
    const [c, d] = visibleRange(rows, mid, 288);
    expect(rows[c].top).toBeLessThanOrEqual(mid);
    expect(rows[d - 1].top).toBeGreaterThanOrEqual(mid + 288);
    expect(d - c).toBeLessThan(20);
  });
});
