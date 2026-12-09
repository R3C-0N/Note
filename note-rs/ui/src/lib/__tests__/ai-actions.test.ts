// @vitest-environment jsdom
// Lot 7 : catalogue des actions de l'assistant (pilule, « / », extras, langues).
import { beforeEach, describe, expect, it } from "vitest";
import {
  ACTIONS,
  EXTRA_ACTIONS,
  LANGUAGES,
  PILL_ACTIONS,
  SLASH_ACTIONS,
  filterSlash,
  lastLanguage,
  orderedLanguages,
  rememberLanguage,
  resetLanguageMemory,
  surfaceOf,
} from "../ai/actions";

describe("catalogue", () => {
  it("pilule : Réécrire, Raccourcir, Développer, Traduire, Expliquer (Q14 : en français)", () => {
    expect(PILL_ACTIONS.map((a) => a.label)).toEqual(["Réécrire", "Raccourcir", "Développer", "Traduire", "Expliquer"]);
    expect(PILL_ACTIONS.every((a) => a.needsSelection)).toBe(true);
    expect(ACTIONS.translate.needsLanguage).toBe(true);
    expect(ACTIONS.explain.output).toBe("panel");
    expect(ACTIONS.rewrite.output).toBe("replace");
  });

  it("slash et extras", () => {
    expect(SLASH_ACTIONS.map((a) => a.id)).toEqual(["write", "continue", "summarize", "chart"]);
    expect(SLASH_ACTIONS.every((a) => a.output === "block")).toBe(true);
    expect(EXTRA_ACTIONS.map((a) => a.id)).toEqual(["write", "suggestEmoji"]);
  });

  it("surface (choix du modèle, Q2)", () => {
    expect(surfaceOf("chat")).toBe("panel");
    expect(surfaceOf("explain")).toBe("panel");
    expect(surfaceOf("rewrite")).toBe("pill");
    expect(surfaceOf("chart")).toBe("slash");
    expect(surfaceOf("suggestEmoji")).toBe("extra");
  });
});

describe("filterSlash (Q11)", () => {
  it("vide ⇒ tout", () => {
    expect(filterSlash("")).toHaveLength(SLASH_ACTIONS.length);
  });
  it("début de mot, sans accents ni casse", () => {
    expect(filterSlash("ecr").map((a) => a.id)).toEqual(["write", "continue"]);
    expect(filterSlash("RÉS").map((a) => a.id)).toEqual(["summarize"]);
    expect(filterSlash("graph").map((a) => a.id)).toEqual(["chart"]);
    expect(filterSlash("mermaid").map((a) => a.id)).toEqual(["chart"]);
  });
  it("aucune correspondance ⇒ liste vide (le menu se ferme)", () => {
    expect(filterSlash("2024")).toEqual([]);
    expect(filterSlash("zzz")).toEqual([]);
  });
  it("mot suivi d'un espace : permis tant qu'une entrée correspond (libellés à plusieurs mots)", () => {
    expect(filterSlash("faire ").map((a) => a.id)).toEqual(["chart"]);
    expect(filterSlash("faire un").map((a) => a.id)).toEqual(["chart"]);
    expect(filterSlash("ecrire avec").map((a) => a.id)).toEqual(["write"]);
    expect(filterSlash("faire x")).toEqual([]);
    expect(filterSlash("2024 ")).toEqual([]);
  });
  it("chart : consigne facultative (contrat)", () => {
    expect(ACTIONS.chart.needsInstruction).toBe(false);
    expect(ACTIONS.write.needsInstruction).toBe(true);
  });
  it("Espace juste après « / » ⇒ fermé", () => {
    expect(filterSlash(" ")).toEqual([]);
    expect(filterSlash(" ecrire")).toEqual([]);
  });
});

describe("langues (Q9)", () => {
  beforeEach(() => {
    localStorage.clear();
    resetLanguageMemory();
  });

  it("ordre de base FR, EN, ES, DE, IT", () => {
    expect(orderedLanguages(null).map((l) => l.code)).toEqual(["fr", "en", "es", "de", "it"]);
    expect(LANGUAGES).toHaveLength(5);
  });

  it("dernière langue en tête, les autres dans l'ordre", () => {
    rememberLanguage("de");
    expect(lastLanguage()).toBe("de");
    expect(orderedLanguages().map((l) => l.code)).toEqual(["de", "fr", "en", "es", "it"]);
  });

  it("relue depuis la préférence locale ; valeur invalide ignorée", () => {
    localStorage.setItem("note.ai.lastLang", "it");
    expect(lastLanguage()).toBe("it");
    resetLanguageMemory();
    localStorage.setItem("note.ai.lastLang", "<script>");
    expect(lastLanguage()).toBeNull();
    expect(orderedLanguages()[0].code).toBe("fr");
  });
});
