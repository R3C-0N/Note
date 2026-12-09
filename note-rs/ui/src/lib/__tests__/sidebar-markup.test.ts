// Balisage de l'infobulle des noms tronqués (décisions du 27/11, § 1) : chaque nom
// du panneau latéral est un hôte `data-tip-host` dont le texte porte `data-trunc`,
// et aucun `title` natif ne double la bulle maison.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const src = (name: string) => readFileSync(fileURLToPath(new URL(`../../components/${name}`, import.meta.url)), "utf8");
const markup = (s: string) => s.slice(s.lastIndexOf("</script>"), s.indexOf("<style>")); // après le dernier script (module compris)

describe("balisage de l'infobulle", () => {
  const sidebar = markup(src("Sidebar.svelte"));
  const tree = markup(src("TreeItem.svelte"));

  it("aucun title natif dans le panneau", () => {
    expect(sidebar).not.toMatch(/\stitle=/);
    expect(tree).not.toMatch(/\stitle=/);
  });

  it("Sidebar : espace de travail, tuiles Récents, épinglées", () => {
    expect(sidebar).toMatch(/data-testid="ws-button" data-tip-host>/);
    expect(sidebar).toMatch(/<span class="wsname" data-trunc>/);
    expect(sidebar).toMatch(/data-recent=\{r\.title\} data-tip-host>/);
    expect(sidebar).toMatch(/<span class="ttl" data-trunc>\{r\.title\}/);
    expect(sidebar).toMatch(/data-fav=\{f\.title\} data-tip-host>/);
    expect(sidebar).toMatch(/<span class="ell" data-trunc>\{f\.title\}/);
  });

  it("TreeItem : pièce jointe, dossier et page (hôte + texte + ligne d'ancrage)", () => {
    expect(tree.match(/data-tip-host/g)).toHaveLength(3);
    expect(tree.match(/<span class="ell" data-trunc>\{node\.title\}<\/span>/g)).toHaveLength(3);
    expect(tree.match(/data-tip-anchor/g)).toHaveLength(3);
  });

  it("Sidebar : écouteurs de l'infobulle et bulle rendue", () => {
    expect(sidebar).toMatch(/onpointerover=\{tip\.over\}/);
    expect(sidebar).toMatch(/onpointerdowncapture=\{tip\.dismiss\}/);
    expect(sidebar).toMatch(/onscroll=\{tip\.dismiss\}/);
    expect(sidebar).toMatch(/<Tooltip text=\{tip\.tip\.text\}/);
  });

  it("TreeItem : sélecteur d'icône monté hors de l'arbre, ancré à l'icône du dossier", () => {
    const full = src("TreeItem.svelte");
    expect(tree).not.toMatch(/<EmojiPicker/);
    expect(full).toMatch(/mount\(EmojiPicker, \{\s*target: host,/);
    expect(full).toMatch(/anchor: \(\) => emoBtn,/);
  });

  it("TreeItem : icône d'une page = bouton du sélecteur, à part du nom ; menu « Changer l'icône… » (pages)", () => {
    expect(tree).toMatch(/class="u pic picbtn"[\s\S]*?aria-label="Changer l'icône de \{node\.title\}"/);
    expect(src("Sidebar.svelte")).toMatch(/n\.isFolder \? \[\] : \[\{ label: "Changer l'icône…", action: \(\) => openIconPicker\(n\.id\) \}\]/);
  });

  it("PagePane : sélecteur d'icône monté dans body, ancré à l'icône (au-dessus de la barre d'outils)", () => {
    const full = src("PagePane.svelte");
    expect(markup(full)).not.toMatch(/<EmojiPicker/);
    expect(full).toMatch(/mount\(EmojiPicker, \{\s*target: host,\s*props: \{\s*anchor: \(\) => iconBtn,/);
  });

  it("Sidebar : infobulle bloquée tant qu'un sélecteur flottant est ouvert", () => {
    expect(src("Sidebar.svelte")).toMatch(/new TruncTip\(\(\) => drag\.active \|\| resizing \|\| floatingOpen\(\)\)/);
  });
});
