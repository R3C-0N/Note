// Règles du glisser-déposer dans l'arbre (dnd.ts) : un cas par règle.
import { describe, expect, it } from "vitest";
import { type DndNode, type DropTarget, planDrop, planTargetOnly, zoneOf } from "../dnd";

// Arbre :
//   A (page)
//   F (dossier)
//     F1 (page)
//     G (dossier)
//       G1 (page)
//     F2 (page)
//   H (dossier, vide)
//   B (page)
//   O (orpheline : parent X absent, rattachée à la racine par get_tree)
const n = (id: string, parentId: string | null, children: DndNode[] = [], isFolder = children.length > 0): DndNode => ({ id, parentId, isFolder, children });
const G = n("G", "F", [n("G1", "G")]);
const F = n("F", null, [n("F1", "F"), G, n("F2", "F")]);
const tree: DndNode[] = [n("A", null), F, n("H", null, [], true), n("B", null), n("O", "X")];
const index = new Map<string, DndNode>();
const walk = (ns: DndNode[]) => ns.forEach((x) => (index.set(x.id, x), walk(x.children)));
walk(tree);

const plan = (dragId: string, target: DropTarget, expanded: string[] = ["F", "G"]) =>
  planDrop({ tree, index, dragId, target, isExpanded: (id) => expanded.includes(id) });

describe("zoneOf", () => {
  it("page : avant sous 50 %, après à partir de 50 %", () => {
    expect(zoneOf(false, 0)).toBe("before");
    expect(zoneOf(false, 0.49)).toBe("before");
    expect(zoneOf(false, 0.5)).toBe("after");
    expect(zoneOf(false, 1)).toBe("after");
  });
  it("dossier : avant sous 25 %, après au-delà de 75 %, dedans entre les deux (bornes comprises)", () => {
    expect(zoneOf(true, 0.24)).toBe("before");
    expect(zoneOf(true, 0.25)).toBe("inside");
    expect(zoneOf(true, 0.5)).toBe("inside");
    expect(zoneOf(true, 0.75)).toBe("inside");
    expect(zoneOf(true, 0.76)).toBe("after");
  });
});

describe("planDrop : même parent ⇒ reorder", () => {
  it("racine, vers le bas : A après B", () => {
    expect(plan("A", { id: "B", zone: "after" })).toEqual({ kind: "reorder", id: "A", parentId: null, orderedIds: ["F", "H", "B", "A"] });
  });
  it("racine, vers le haut : B avant A (orpheline jamais envoyée)", () => {
    expect(plan("B", { id: "A", zone: "before" })).toEqual({ kind: "reorder", id: "B", parentId: null, orderedIds: ["B", "A", "F", "H"] });
  });
  it("dans un dossier : F2 avant F1", () => {
    expect(plan("F2", { id: "F1", zone: "before" })).toEqual({ kind: "reorder", id: "F2", parentId: "F", orderedIds: ["F2", "F1", "G"] });
  });
  it("ordre inchangé ⇒ noop (A avant F = sa place)", () => {
    expect(plan("A", { id: "F", zone: "before" })).toEqual({ kind: "noop" });
    expect(plan("F1", { id: "G", zone: "before" })).toEqual({ kind: "noop" });
  });
  it("dedans le parent actuel ⇒ en dernier (reorder), noop s'il l'est déjà", () => {
    expect(plan("F1", { id: "F", zone: "inside" })).toEqual({ kind: "reorder", id: "F1", parentId: "F", orderedIds: ["G", "F2", "F1"] });
    expect(plan("F2", { id: "F", zone: "inside" })).toEqual({ kind: "noop" });
  });
});

describe("planDrop : refus", () => {
  it("sur soi-même", () => {
    expect(plan("A", { id: "A", zone: "after" })).toEqual({ kind: "refuse", reason: "self" });
    expect(plan("F", { id: "F", zone: "inside" })).toEqual({ kind: "refuse", reason: "self" });
  });
  it("un dossier dans son propre sous-dossier (dedans)", () => {
    expect(plan("F", { id: "G", zone: "inside" })).toEqual({ kind: "refuse", reason: "descendant" });
  });
  it("un dossier avant / après une de ses lignes descendantes", () => {
    expect(plan("F", { id: "F1", zone: "before" })).toEqual({ kind: "refuse", reason: "descendant" });
    expect(plan("F", { id: "G1", zone: "after" })).toEqual({ kind: "refuse", reason: "descendant" });
  });
  it("un dossier « après » lui-même déplié = dedans lui-même ⇒ refus (self)", () => {
    expect(plan("F", { id: "F", zone: "after" })).toEqual({ kind: "refuse", reason: "self" });
  });
});

describe("planDrop : autre parent ⇒ move", () => {
  it("avant / après une ligne d'un autre dossier", () => {
    expect(plan("A", { id: "F2", zone: "before" })).toEqual({ kind: "move", id: "A", parentId: "F", index: 2 });
    expect(plan("A", { id: "F1", zone: "after" })).toEqual({ kind: "move", id: "A", parentId: "F", index: 1 });
  });
  it("dedans un dossier ⇒ en dernier parmi ses enfants", () => {
    expect(plan("A", { id: "F", zone: "inside" })).toEqual({ kind: "move", id: "A", parentId: "F", index: 3 });
    expect(plan("A", { id: "H", zone: "inside" })).toEqual({ kind: "move", id: "A", parentId: "H", index: 0 });
  });
  it("sortie d'un dossier vers la racine", () => {
    expect(plan("G1", { id: "A", zone: "after" })).toEqual({ kind: "move", id: "G1", parentId: null, index: 1 });
  });
  it("après un dossier déplié non vide ⇒ en tête de ce dossier", () => {
    expect(plan("A", { id: "F", zone: "after" })).toEqual({ kind: "move", id: "A", parentId: "F", index: 0 });
  });
  it("après un dossier replié (ou vide) ⇒ frère suivant", () => {
    expect(plan("G1", { id: "F", zone: "after" }, [])).toEqual({ kind: "move", id: "G1", parentId: null, index: 2 });
    expect(plan("G1", { id: "H", zone: "after" })).toEqual({ kind: "move", id: "G1", parentId: null, index: 3 });
  });
  it("orpheline visée : parent absent ⇒ racine, en fin (elle est affichée après les racines)", () => {
    expect(plan("G1", { id: "O", zone: "before" })).toEqual({ kind: "move", id: "G1", parentId: null, index: 4 });
  });
  it("orpheline déplacée vers la racine ⇒ move (reorder la refuserait : pas enfant de la racine)", () => {
    expect(plan("O", { id: "A", zone: "before" })).toEqual({ kind: "move", id: "O", parentId: null, index: 0 });
  });
  it("fin de racine (sous la dernière ligne) ⇒ en dernier à la racine", () => {
    expect(plan("F1", { id: null, zone: "end" })).toEqual({ kind: "move", id: "F1", parentId: null, index: 4 });
    expect(plan("A", { id: null, zone: "end" })).toEqual({ kind: "reorder", id: "A", parentId: null, orderedIds: ["F", "H", "B", "A"] });
    expect(plan("B", { id: null, zone: "end" })).toEqual({ kind: "noop" });
  });
});

describe("planTargetOnly (dépôt de fichiers : aucun élément glissé)", () => {
  const slot = (target: DropTarget, expanded: string[] = ["F", "G"]) =>
    planTargetOnly({ tree, index, target, isExpanded: (id) => expanded.includes(id) });

  it("dedans un dossier ⇒ en dernier parmi ses enfants (vide : index 0)", () => {
    expect(slot({ id: "F", zone: "inside" })).toEqual({ parentId: "F", index: 3 });
    expect(slot({ id: "G", zone: "inside" })).toEqual({ parentId: "G", index: 1 });
    expect(slot({ id: "H", zone: "inside" })).toEqual({ parentId: "H", index: 0 });
  });
  it("après un dossier déplié non vide ⇒ index 0 dans ce dossier", () => {
    expect(slot({ id: "F", zone: "after" })).toEqual({ parentId: "F", index: 0 });
    expect(slot({ id: "G", zone: "after" })).toEqual({ parentId: "G", index: 0 });
  });
  it("après un dossier replié ou vide ⇒ frère suivant", () => {
    expect(slot({ id: "F", zone: "after" }, [])).toEqual({ parentId: null, index: 2 });
    expect(slot({ id: "H", zone: "after" })).toEqual({ parentId: null, index: 3 });
    expect(slot({ id: "G", zone: "after" }, ["F"])).toEqual({ parentId: "F", index: 2 });
  });
  it("avant / après une ligne (aucun frère retiré)", () => {
    expect(slot({ id: "A", zone: "before" })).toEqual({ parentId: null, index: 0 });
    expect(slot({ id: "A", zone: "after" })).toEqual({ parentId: null, index: 1 });
    expect(slot({ id: "F1", zone: "before" })).toEqual({ parentId: "F", index: 0 });
    expect(slot({ id: "F2", zone: "after" })).toEqual({ parentId: "F", index: 3 });
    expect(slot({ id: "G1", zone: "before" })).toEqual({ parentId: "G", index: 0 });
    expect(slot({ id: "B", zone: "after" })).toEqual({ parentId: null, index: 4 });
  });
  it("pas de refus « soi-même » ni « descendant » (aucun élément glissé)", () => {
    expect(slot({ id: "F1", zone: "after" })).toEqual({ parentId: "F", index: 1 });
    expect(slot({ id: "G", zone: "before" })).toEqual({ parentId: "F", index: 1 });
  });
  it("fin de racine ⇒ en dernier à la racine (orphelines non comptées)", () => {
    expect(slot({ id: null, zone: "end" })).toEqual({ parentId: null, index: 4 });
  });
  it("orpheline visée : parent absent ⇒ racine, en fin", () => {
    expect(slot({ id: "O", zone: "before" })).toEqual({ parentId: null, index: 4 });
    expect(slot({ id: "O", zone: "after" })).toEqual({ parentId: null, index: 4 });
  });
  it("ligne inconnue ⇒ null", () => {
    expect(slot({ id: "inconnue", zone: "before" })).toBeNull();
  });
});
