// Ancrage des commentaires : citation + contexte avant/après (`CommentAnchor`).
import type { CommentAnchor } from "$bindings";

const CONTEXT = 32;

export function makeAnchor(text: string, from: number, to: number): CommentAnchor {
  return {
    quote: text.slice(from, to),
    prefix: text.slice(Math.max(0, from - CONTEXT), from),
    suffix: text.slice(to, Math.min(text.length, to + CONTEXT)),
  };
}

function commonSuffixLen(a: string, b: string): number {
  let n = 0;
  while (n < a.length && n < b.length && a[a.length - 1 - n] === b[b.length - 1 - n]) n++;
  return n;
}
function commonPrefixLen(a: string, b: string): number {
  let n = 0;
  while (n < a.length && n < b.length && a[n] === b[n]) n++;
  return n;
}

/**
 * Retrouve la citation dans le texte (éventuellement modifié) : parmi toutes les
 * occurrences, celle dont le contexte ressemble le plus à `prefix`/`suffix`.
 * `null` si la citation n'existe plus.
 */
export function locateAnchor(text: string, a: CommentAnchor): { from: number; to: number } | null {
  if (!a.quote) return null;
  let best: { from: number; to: number } | null = null;
  let bestScore = -1;
  for (let i = text.indexOf(a.quote); i >= 0; i = text.indexOf(a.quote, i + 1)) {
    const before = text.slice(Math.max(0, i - a.prefix.length), i);
    const after = text.slice(i + a.quote.length, i + a.quote.length + a.suffix.length);
    const score = commonSuffixLen(before, a.prefix) + commonPrefixLen(after, a.suffix);
    if (score > bestScore) {
      bestScore = score;
      best = { from: i, to: i + a.quote.length };
    }
  }
  return best;
}
