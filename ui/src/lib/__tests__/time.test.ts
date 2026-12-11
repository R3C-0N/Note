import { describe, expect, it } from "vitest";
import { commentDate, editedLabel, shortAgo } from "../time";

const now = new Date(2026, 10, 20, 15, 30); // vendredi 20 nov. 2026, 15:30 (heure locale)
const iso = (y: number, mo: number, d: number, h = 0, mi = 0) => new Date(y, mo, d, h, mi).toISOString();

describe("dates relatives", () => {
  it("editedLabel", () => {
    expect(editedLabel(iso(2026, 10, 20, 14, 2), now)).toBe("Modifié aujourd'hui, 14:02");
    expect(editedLabel(iso(2026, 10, 19, 9, 5), now)).toBe("Modifié hier, 09:05");
    expect(editedLabel(iso(2026, 10, 17, 9, 5), now)).toBe("Modifié mardi");
    expect(editedLabel(iso(2026, 10, 12), now)).toBe("Modifié le 12 nov.");
    expect(editedLabel(iso(2025, 0, 3), now)).toBe("Modifié le 3 janv. 2025");
    expect(editedLabel("pas une date", now)).toBe("");
  });
  it("shortAgo", () => {
    expect(shortAgo(null, now)).toBe("");
    expect(shortAgo(iso(2026, 10, 20, 15, 29), now)).toBe("il y a 1 min");
    expect(shortAgo(iso(2026, 10, 20, 13, 0), now)).toBe("il y a 2 h");
    expect(shortAgo(iso(2026, 10, 19, 23, 0), now)).toBe("Hier");
    expect(shortAgo(iso(2026, 10, 17, 10, 0), now)).toBe("mardi");
    expect(shortAgo(iso(2026, 9, 2), now)).toBe("2 oct.");
  });
  it("commentDate", () => {
    expect(commentDate(iso(2026, 10, 20, 8, 7), now)).toBe("aujourd'hui 08:07");
    expect(commentDate(iso(2026, 10, 2, 8, 7), now)).toBe("2 nov. 08:07");
  });
});
