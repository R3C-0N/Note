// Filtrage des événements du backend par workspace : un événement déjà en route
// peut arriver juste après une bascule ; seul celui du workspace affiché compte.

export interface WsScoped {
  workspaceId: string | null;
}

/**
 * Enveloppe un gestionnaire : il n'est appelé que si `payload.workspaceId` est
 * le workspace affiché (`current()`). `acceptNull` : accepter aussi `null`
 * (avertissements globaux, ex. `store-warning` sans workspace).
 */
export function forWorkspace<P extends WsScoped>(
  current: () => string | null,
  handler: (payload: P) => void,
  acceptNull = false,
): (event: { payload: P }) => void {
  return ({ payload }) => {
    const cur = current();
    if (payload.workspaceId === null ? acceptNull : cur !== null && payload.workspaceId === cur) handler(payload);
  };
}

/** Regroupe des rafales d'appels (ex. plusieurs `tree-changed`) en un seul, après `ms`. */
export function coalesce(fn: () => void, ms = 60): () => void {
  let t: ReturnType<typeof setTimeout> | null = null;
  return () => {
    if (t) clearTimeout(t);
    t = setTimeout(() => {
      t = null;
      fn();
    }, ms);
  };
}
