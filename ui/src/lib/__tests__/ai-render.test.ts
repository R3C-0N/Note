// @vitest-environment jsdom
// Lot 7 : rendu sûr des réponses de l'assistant (aucun HTML interprété).
import { describe, expect, it, vi } from "vitest";
import { AnswerView, type AiSourceRef, answerForInsert, citedSources, parseBlocks, parseInline, renderAnswer, stableCut } from "../ai/render";

const SOURCES: AiSourceRef[] = [
  { n: 1, pageId: "p1", title: "Réunion lundi" },
  { n: 2, pageId: "p2", title: "Budget" },
];

const html = (text: string, sources: AiSourceRef[] = []) => {
  const div = document.createElement("div");
  div.appendChild(renderAnswer(text, { sources }));
  return div;
};

describe("parseBlocks", () => {
  it("paragraphes, puces, listes numérotées, titres, code", () => {
    const b = parseBlocks("# Titre\n\nUn para\nsur deux lignes.\n\n- a\n- b\n\n3. trois\n4. quatre\n\n```js\nx = 1\n```");
    expect(b.map((x) => x.kind)).toEqual(["h", "p", "ul", "ol", "code"]);
    expect(b[2]).toMatchObject({ kind: "ul", items: [[{ t: "text", text: "a" }], [{ t: "text", text: "b" }]] });
    expect(b[3]).toMatchObject({ kind: "ol", start: 3 });
    expect(b[4]).toEqual({ kind: "code", lang: "js", text: "x = 1" });
  });

  it("bloc de code non fermé (flux en cours) : tout le reste est du code", () => {
    const b = parseBlocks("Avant\n```\nligne 1\nligne 2");
    expect(b[1]).toEqual({ kind: "code", lang: "", text: "ligne 1\nligne 2" });
  });

  it("puce • et continuation indentée", () => {
    const b = parseBlocks("• un\n  suite\n• deux");
    expect(b).toHaveLength(1);
    expect(b[0]).toMatchObject({ kind: "ul", items: [[{ t: "text", text: "un\nsuite" }], [{ t: "text", text: "deux" }]] });
  });
});

describe("parseInline", () => {
  it("gras, italique, code", () => {
    expect(parseInline("a **b** *c* `d`")).toEqual([
      { t: "text", text: "a " },
      { t: "strong", children: [{ t: "text", text: "b" }] },
      { t: "text", text: " " },
      { t: "em", children: [{ t: "text", text: "c" }] },
      { t: "text", text: " " },
      { t: "code", text: "d" },
    ]);
  });

  it("marqueurs non fermés (flux coupé) : texte brut", () => {
    expect(parseInline("début **gras")).toEqual([{ t: "text", text: "début **gras" }]);
    expect(parseInline("`code")).toEqual([{ t: "text", text: "`code" }]);
  });

  it("snake_case n'est pas de l'italique", () => {
    expect(parseInline("ma_variable_x")).toEqual([{ t: "text", text: "ma_variable_x" }]);
  });

  it("[n] : source si connue, texte sinon ; lien Markdown jamais pris pour une source", () => {
    const known = new Set([1]);
    expect(parseInline("vu [1] et [9]", known)).toEqual([
      { t: "text", text: "vu " },
      { t: "source", n: 1 },
      { t: "text", text: " et [9]" },
    ]);
    expect(parseInline("[1](http://x)", known)).toEqual([{ t: "text", text: "[1](http://x)" }]);
  });
});

describe("renderAnswer : sûreté", () => {
  it("<script> reste du texte", () => {
    const div = html("<script>alert(1)</script>");
    expect(div.querySelector("script")).toBeNull();
    expect(div.textContent).toBe("<script>alert(1)</script>");
  });

  it("<img onerror> reste du texte, aucun attribut on*", () => {
    const div = html('Voici <img src=x onerror="alert(1)"> **gras <b onclick=x>**');
    expect(div.querySelector("img")).toBeNull();
    expect(div.querySelector("b")).toBeNull();
    for (const el of div.querySelectorAll("*")) {
      for (const a of el.getAttributeNames()) expect(a.startsWith("on")).toBe(false);
    }
    expect(div.textContent).toContain('<img src=x onerror="alert(1)">');
  });

  it("liens javascript: et http : texte non cliquable", () => {
    const div = html("[clic](javascript:alert(1)) et https://exemple.fr et <a href='javascript:x'>a</a>");
    expect(div.querySelector("a")).toBeNull();
    expect(div.textContent).toContain("[clic](javascript:alert(1))");
    expect(div.textContent).toContain("https://exemple.fr");
  });

  it("image Markdown : texte", () => {
    const div = html("![x](http://evil/x.png)");
    expect(div.querySelector("img")).toBeNull();
    expect(div.textContent).toBe("![x](http://evil/x.png)");
  });

  it("HTML dans un bloc de code : texte", () => {
    const div = html("```html\n<iframe src=x></iframe>\n```");
    expect(div.querySelector("iframe")).toBeNull();
    expect(div.querySelector("pre code")!.textContent).toBe("<iframe src=x></iframe>");
    expect(div.querySelector("pre")!.dataset.lang).toBe("html");
  });

  it("structure : p, ul/li, ol start, strong, em, code, h4", () => {
    const div = html("## T\n\npara **g** *i* `c`\n\n- a\n- b\n\n2. x");
    expect(div.querySelector("h5")!.textContent).toBe("T");
    expect(div.querySelector("p strong")!.textContent).toBe("g");
    expect(div.querySelector("p em")!.textContent).toBe("i");
    expect(div.querySelector("p code")!.textContent).toBe("c");
    expect(div.querySelectorAll("ul li")).toHaveLength(2);
    expect((div.querySelector("ol") as HTMLOListElement).start).toBe(2);
  });

  it("retour à la ligne dans un paragraphe ⇒ <br>", () => {
    const div = html("a\nb");
    expect(div.querySelector("p")!.childNodes).toHaveLength(3);
    expect(div.querySelector("br")).not.toBeNull();
  });
});

describe("renderAnswer : sources", () => {
  it("[n] connu ⇒ puce cliquable avec titre ; [n] inconnu ⇒ texte", () => {
    const onSource = vi.fn();
    const div = document.createElement("div");
    div.appendChild(renderAnswer("Selon [1] et [7].", { sources: SOURCES, onSource }));
    const chips = div.querySelectorAll<HTMLButtonElement>("button.ai-cite");
    expect(chips).toHaveLength(1);
    expect(chips[0].textContent).toBe("1");
    expect(chips[0].title).toBe("Réunion lundi");
    expect(chips[0].type).toBe("button");
    expect(chips[0].dataset.pageId).toBe("p1");
    expect(div.textContent).toContain("[7]");
    chips[0].click();
    expect(onSource).toHaveBeenCalledWith(SOURCES[0]);
  });

  it("titre de source hostile : texte seulement", () => {
    const evil = [{ n: 1, pageId: "p", title: '<img src=x onerror="alert(1)">' }];
    const div = html("Voir [1]", evil);
    expect(div.querySelector("img")).toBeNull();
    expect(div.querySelector("button")!.title).toBe('<img src=x onerror="alert(1)">');
  });

  it("citedSources : ordre d'apparition, sans doublon, connues seulement", () => {
    expect(citedSources("[2] puis [1] puis [2] et [5]", SOURCES).map((s) => s.n)).toEqual([2, 1]);
  });
});

describe("answerForInsert", () => {
  it("retire les citations connues, garde le Markdown et le code", () => {
    const text = "Point **clé** [1].\n\n- a [2]\n- `t[1]`\n\n```\narr[1] = 0 [2]\n```\nInconnue [9]";
    expect(answerForInsert(text, SOURCES)).toBe("Point **clé**.\n\n- a\n- `t[1]`\n\n```\narr[1] = 0 [2]\n```\nInconnue [9]");
  });
});

describe("corrections de relecture (rendu)", () => {
  it("7a. « ```foo``` » sur une ligne : code en ligne, pas d'ouverture de bloc", () => {
    const b = parseBlocks("```foo```\nsuite");
    expect(b).toEqual([{ kind: "p", inlines: [{ t: "code", text: "foo" }, { t: "text", text: "\nsuite" }] }]);
    expect(parseBlocks("~~~ a`b\nx\n~~~")[0]).toEqual({ kind: "code", lang: "a`b", text: "x" });
  });

  it("7b. rendu en flux : identique au rendu complet, blocs terminés gardés tels quels", () => {
    const text = "# T\n\nPara **un** [1].\n\n- a\n- b\n\n```js\nconst x = 1;\n\nlet y;\n```\n\n2. deux\n3. trois\n\nFin `c`";
    const root = document.createElement("div");
    const view = new AnswerView(root, { sources: SOURCES });
    let firstNode: Node | null = null;
    for (let i = 1; i <= text.length; i += 3) {
      view.update(text.slice(0, i));
      if (i > 10 && !firstNode) firstNode = root.firstChild;
    }
    view.update(text);
    const ref = document.createElement("div");
    ref.appendChild(renderAnswer(text, { sources: SOURCES }));
    expect(root.innerHTML).toBe(ref.innerHTML);
    expect(root.firstChild).toBe(firstNode); // le titre n'a pas été refait
    // Texte qui ne prolonge pas le précédent : remise à zéro.
    view.update("Autre");
    expect(root.textContent).toBe("Autre");
  });

  it("7c. stableCut : ligne vide hors code seulement, dernière ligne incomplète exclue", () => {
    expect(stableCut("a\n\nb")).toBe(3);
    expect(stableCut("```\na\n\nb")).toBe(0);
    expect(stableCut("a\n")).toBe(0);
    expect(stableCut("a\n\n```\nx\n```\n\nc", 3)).toBe(14);
  });

  it("8. answerForInsert : HTML brut neutralisé hors code", () => {
    const text = 'Voir <img src=x onerror="alert(1)"> et </script> ; a < b ; `<b>x</b>`\n\n```html\n<div>ok</div>\n```\nDéjà \\<u>';
    expect(answerForInsert(text)).toBe(
      'Voir \\<img src=x onerror="alert(1)"> et \\</script> ; a < b ; `<b>x</b>`\n\n```html\n<div>ok</div>\n```\nDéjà \\<u>',
    );
  });
});
