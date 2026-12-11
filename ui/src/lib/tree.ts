// Aides sur l'arbre des pages (`TreeNode[]` de `get_tree`).
import type { PageMeta, TreeNode } from "$bindings";

export function indexTree(nodes: TreeNode[]): Map<string, TreeNode> {
  const m = new Map<string, TreeNode>();
  const walk = (ns: TreeNode[]) => {
    for (const n of ns) {
      m.set(n.id, n);
      walk(n.children);
    }
  };
  walk(nodes);
  return m;
}

/** Ancêtres de `id` (racine d'abord), d'après l'index. */
export function ancestors(index: Map<string, PageMeta>, id: string): PageMeta[] {
  const out: PageMeta[] = [];
  let cur = index.get(id);
  const seen = new Set<string>();
  while (cur && cur.parentId && !seen.has(cur.parentId)) {
    seen.add(cur.parentId);
    const p = index.get(cur.parentId);
    if (!p) break;
    out.unshift(p);
    cur = p;
  }
  return out;
}

export interface FolderChoice {
  id: string | null;
  title: string;
  depth: number;
}

/** Dossiers où l'on peut déplacer `movingId` (pas lui-même ni ses descendants), racine en tête. */
export function moveTargets(nodes: TreeNode[], movingId: string): FolderChoice[] {
  const out: FolderChoice[] = [{ id: null, title: "Racine", depth: 0 }];
  const walk = (ns: TreeNode[], depth: number) => {
    for (const n of ns) {
      if (n.id === movingId || !n.isFolder) continue;
      out.push({ id: n.id, title: n.title, depth });
      walk(n.children, depth + 1);
    }
  };
  walk(nodes, 1);
  return out;
}

/** Dossiers ancêtres d'une page (pour les déplier quand on l'ouvre). */
export const ancestorIds = (index: Map<string, PageMeta>, id: string): string[] => ancestors(index, id).map((a) => a.id);

/**
 * Dernières métadonnées connues de chaque page : complète `prev` avec l'arbre
 * courant sans oublier les pages absentes (absence peut-être passagère : un
 * onglet garde alors son titre et son icône au lieu de « … »).
 */
export function rememberMeta(prev: Record<string, PageMeta>, index: Map<string, PageMeta>): Record<string, PageMeta> {
  const next = { ...prev };
  for (const [id, m] of index) next[id] = m;
  return next;
}
