import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { GLYPHS, glyphFor, MONO_ACCENT, MONO_BG, monogramInitial } from "../monogram";

describe("monogramInitial", () => {
  it("prend la première lettre en majuscule", () => {
    expect(monogramInitial("notes")).toBe("N");
    expect(monogramInitial("  projets ")).toBe("P");
  });
  it("retire les accents", () => {
    expect(monogramInitial("École")).toBe("E");
    expect(monogramInitial("ça va")).toBe("C");
    expect(monogramInitial("über")).toBe("U");
  });
  it("garde les caractères sans équivalent latin, « ? » si vide", () => {
    expect(monogramInitial("日本")).toBe("日");
    expect(monogramInitial("   ")).toBe("?");
    expect(monogramInitial("")).toBe("?");
  });
});

describe("GLYPHS", () => {
  const expected = [..."ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789"];

  it("couvre A-Z et 0-9, avec exactement un accent par glyphe", () => {
    expect(Object.keys(GLYPHS).sort()).toEqual([...expected].sort());
    for (const ch of expected) {
      const g = GLYPHS[ch];
      expect(g.filter((x) => x.accent).length, ch).toBe(1);
      expect(g.filter((x) => !x.accent).length, ch).toBeGreaterThan(0);
    }
  });

  it("n'a pas de glyphe pour les autres caractères", () => {
    expect(glyphFor("日")).toBeNull();
    expect(glyphFor("?")).toBeNull();
  });

  it("dessine le N exactement comme app-icon.svg", () => {
    const svg = readFileSync(resolve(__dirname, "../../../../src-tauri/icons/app-icon.svg"), "utf8");
    expect(svg).toContain(`fill="${MONO_BG}"`);
    expect(svg).toContain(`fill="${MONO_ACCENT}"`);
    for (const r of GLYPHS.N) {
      if (r.kind !== "rect") throw new Error("le N doit être fait de rectangles");
      const tag = `<rect x="${r.x}" y="${r.y}" width="${r.w}" height="${r.h}" rx="${r.rx}"`;
      expect(svg, tag).toContain(tag);
      if (r.transform) expect(svg).toContain(`transform="${r.transform}"`);
    }
  });
});
