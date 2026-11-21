// Glisser-déposer dans l'arbre : règles pures (ni Svelte ni DOM), testées par
// `__tests__/dnd.test.ts`. Le contrôleur (`treeDrag.svelte.ts`) mesure la zone
// survolée et demande ici quoi faire ; `app.applyDrop` exécute le plan.
//
// Backend : `movePage(W, id, parent, index)` place `id` à `index` parmi ses
// futurs frères (lui-même retiré d'abord, index borné) ; `reorder(W, parent,
// ids)` refait l'ordre des enfants de `parent` (les absents suivent) et refuse
// un id qui n'en est pas enfant. Tri des frères : (sortOrder, isFolder, titre, chemin).

/** Position du pointeur sur une ligne : au-dessus, en dessous, ou dans un dossier. */
export type Zone = "before" | "after" | "inside";

/** Ce que le contrôleur sait d'une ligne de l'arbre (sous-ensemble de `TreeNode`). */
export interface DndNode {
  id: string;
  parentId: string | null;
  isFolder: boolean;
  children: DndNode[];
}

/** Ligne visée (`id`) et zone, ou `{ id: null, zone: "end" }` : sous la dernière ligne (fin de la racine). */
export type DropTarget = { id: string; zone: Zone } | { id: null; zone: "end" };

export type DropPlan =
  | { kind: "reorder"; id: string; parentId: string | null; orderedIds: string[] }
  | { kind: "move"; id: string; parentId: string | null; index: number }
  | { kind: "refuse"; reason: "self" | "descendant" }
  | { kind: "noop" };

/** Plan lié au workspace où il a été calculé : `applyDrop` le refuse si le workspace a changé depuis. */
export type WsDropPlan = DropPlan & { W: string };

/**
 * Zone d'après la position verticale relative (`fracY` ∈ [0, 1]) : une page se
 * coupe en deux (avant / après) ; un dossier en trois (avant si < 25 %, après
 * si > 75 %, dedans entre les deux).
 */
export function zoneOf(isFolder: boolean, fracY: number): Zone {
  if (!isFolder) return fracY < 0.5 ? "before" : "after";
  if (fracY < 0.25) return "before";
  if (fracY > 0.75) return "after";
  return "inside";
}

export interface PlanInput {
  /** Arbre affiché (`get_tree`) : racines puis orphelines rattachées à la racine. */
  tree: DndNode[];
  /** Index id → nœud de cet arbre. */
  index: Map<string, DndNode>;
  /** Page déplacée. */
  dragId: string;
  target: DropTarget;
  /** Dossier déplié dans l'arbre ? */
  isExpanded: (id: string) => boolean;
}

/** Enfants de `parentId` dans l'ordre du backend. À la racine, seulement les `parentId === null` (pas les orphelines). */
function childrenOf(p: PlanInput, parentId: string | null): DndNode[] {
  if (parentId === null) return p.tree.filter((n) => n.parentId === null);
  return p.index.get(parentId)?.children ?? [];
}

/** `id` est-il `ancestorId` ou l'un de ses descendants ? */
function isSelfOrDescendant(index: Map<string, DndNode>, id: string | null, ancestorId: string): boolean {
  const seen = new Set<string>();
  let cur = id;
  while (cur !== null && !seen.has(cur)) {
    if (cur === ancestorId) return true;
    seen.add(cur);
    cur = index.get(cur)?.parentId ?? null;
  }
  return false;
}

/** Ce que produit le dépôt de `dragId` sur `target` (voir les règles dans src-tauri/README.md, « Glisser-déposer dans l'arbre »). */
export function planDrop(p: PlanInput): DropPlan {
  const { index, dragId, target } = p;
  const drag = index.get(dragId);
  if (!drag) return { kind: "noop" };
  if (target.id === dragId) return { kind: "refuse", reason: "self" };

  // Parent visé et position parmi ses enfants (la page déplacée retirée).
  let parentId: string | null;
  let pos: (siblings: DndNode[]) => number;
  if (target.id === null) {
    parentId = null;
    pos = (s) => s.length;
  } else {
    const n = index.get(target.id);
    if (!n) return { kind: "noop" };
    if (target.zone === "inside" && n.isFolder) {
      parentId = n.id;
      pos = (s) => s.length; // en dernier
    } else if (target.zone === "after" && n.isFolder && p.isExpanded(n.id) && n.children.length > 0) {
      // Le trait est juste au-dessus du premier enfant affiché : en tête du dossier.
      parentId = n.id;
      pos = () => 0;
    } else {
      parentId = n.parentId !== null && index.has(n.parentId) ? n.parentId : null;
      const before = target.zone === "before";
      pos = (s) => {
        const i = s.findIndex((x) => x.id === n.id);
        if (i < 0) return s.length; // orpheline (affichée après les racines) : en fin de racine
        return before ? i : i + 1;
      };
    }
  }

  if (isSelfOrDescendant(index, parentId, dragId)) return { kind: "refuse", reason: "descendant" };

  const current = childrenOf(p, parentId).map((x) => x.id);
  const siblings = childrenOf(p, parentId).filter((x) => x.id !== dragId);
  const at = Math.max(0, Math.min(pos(siblings), siblings.length));

  if (drag.parentId === parentId) {
    const ordered = siblings.map((x) => x.id);
    ordered.splice(at, 0, dragId);
    if (ordered.length === current.length && ordered.every((id, i) => id === current[i])) return { kind: "noop" };
    return { kind: "reorder", id: dragId, parentId, orderedIds: ordered };
  }
  return { kind: "move", id: dragId, parentId, index: at };
}
