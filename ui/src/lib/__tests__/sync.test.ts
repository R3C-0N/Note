import { describe, expect, it } from "vitest";
import { authorInitial, authorLabel, latestOnly, shouldApplyLive } from "../sync";

describe("latestOnly (réponses obsolètes ignorées)", () => {
  it("seule la dernière requête est courante ; next() sans requête invalide les précédentes", () => {
    const l = latestOnly();
    const a = l.next();
    const b = l.next();
    expect(l.isCurrent(a)).toBe(false);
    expect(l.isCurrent(b)).toBe(true);
    l.next(); // champ vidé : la requête b en vol ne doit plus s'afficher
    expect(l.isCurrent(b)).toBe(false);
  });
});

describe("B2 : diffusion du texte entre panneaux d'une même page", () => {
  it("un panneau recréé n'applique pas un texte diffusé avant son chargement", () => {
    const old = { text: "périmé", src: 1, seq: 3 };
    // nouveau panneau (token 2) qui a chargé après la diffusion n°3 : seen = 3
    expect(shouldApplyLive(old, 2, 3)).toBe(false);
    // diffusion suivante d'un autre panneau : appliquée
    expect(shouldApplyLive({ text: "neuf", src: 1, seq: 4 }, 2, 3)).toBe(true);
    // sa propre diffusion : jamais
    expect(shouldApplyLive({ text: "moi", src: 2, seq: 5 }, 2, 4)).toBe(false);
    expect(shouldApplyLive(undefined, 2, 0)).toBe(false);
  });
});

describe("auteur des commentaires", () => {
  it("null, vide ou blanc ⇒ « Vous », sans planter", () => {
    expect(authorLabel(null)).toBe("Vous");
    expect(authorLabel("")).toBe("Vous");
    expect(authorLabel("  ")).toBe("Vous");
    expect(authorInitial("")).toBe("V");
    expect(authorLabel("Camille")).toBe("Camille");
    expect(authorInitial("élise")).toBe("É");
  });
});
