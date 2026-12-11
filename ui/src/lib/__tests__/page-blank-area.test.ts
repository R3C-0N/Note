// Page au moins aussi haute que la fenêtre, blanc sous le texte cliquable
// (retour utilisateur du 09/12) : jsdom n'a pas de mise en page, on vérifie donc
// les règles qui la portent (le relais du clic lui-même : page-click.test.ts).
// - l'article s'étire jusqu'au bas de `.scroll` ; un bouche-trou final
//   (`article::after`, cible = l'article, relayée par `blankDown`) prend le reste,
//   curseur de texte au survol ;
// - les encadrés restent sous le texte : ni `.editor` ni `.cm-editor` étirés ;
// - « Écrire avec l'IA » n'est plus étiré sur toute la largeur (il interceptait
//   les clics sous le texte).
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const pane = readFileSync(fileURLToPath(new URL("../../components/PagePane.svelte", import.meta.url)), "utf8").replace(/\r\n/g, "\n");
const appCss = readFileSync(fileURLToPath(new URL("../../app.css", import.meta.url)), "utf8").replace(/\r\n/g, "\n");
const style = pane.slice(pane.lastIndexOf("<style>"));
/** Corps de la première règle dont le sélecteur est exactement `sel`. */
const rule = (css: string, sel: string) => {
  const m = new RegExp(`(?:^|\\n)\\s*${sel.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*\\{([^}]*)\\}`).exec(css);
  return m ? m[1] : null;
};

describe("page : blanc sous le texte", () => {
  it("`.scroll` en colonne, l'article s'étire, bouche-trou final au curseur de texte", () => {
    expect(rule(style, ".scroll")).toMatch(/flex-direction:\s*column/);
    expect(rule(style, "article")).toMatch(/flex:\s*1 0 auto/);
    const after = rule(style, "article::after")!;
    expect(after).toMatch(/content:\s*""/);
    expect(after).toMatch(/flex:\s*1 0 auto/);
    expect(after).toMatch(/cursor:\s*text/);
    // La marge basse est portée par le bouche-trou (sinon une bande sans curseur de texte).
    expect(rule(style, "article")).toMatch(/padding:\s*12px 40px 0;/);
  });

  it("encadrés juste sous le texte : l'éditeur n'est pas étiré", () => {
    for (const css of [style, appCss]) {
      for (const sel of [".editor", ".main .editor", ".cm-editor", ".cm-editor .cm-scroller", ".cm-editor .cm-content"]) {
        const r = rule(css, sel);
        if (r) expect(r, sel).not.toMatch(/(min-height|flex(-grow)?):/);
      }
    }
  });

  it("« Écrire avec l'IA » : largeur du libellé, pas toute la ligne", () => {
    expect(rule(style, ".aiend")).toMatch(/align-self:\s*flex-start/);
  });
});
