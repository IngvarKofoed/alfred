// Alfred's own notes inside a tool result. A tool marks which fields of its result it wrote itself
// (`withNotes`), and `screenTools()` (screener.ts) screens only the rest, the outside part. The mark
// is a non-enumerable symbol property: JSON.stringify skips it, so the model sees exactly the merged
// object, and a spread copy carries no mark, so a copy is screened whole (the safe direction).

const NOTE_KEYS = Symbol('alfred.notes');

/** `{ ...outside, ...notes }`, with the note keys marked as Alfred's own. A note wins a key collision. */
export function withNotes<T extends object, N extends Record<string, unknown>>(outside: T, notes: N): T & N {
  const result = { ...outside, ...notes } as T & N;
  Object.defineProperty(result, NOTE_KEYS, { value: Object.keys(notes), enumerable: false });
  return result;
}

/** A result made only of Alfred's own text: nothing in it is screened. */
export const alfredOnly = <N extends Record<string, unknown>>(notes: N) => withNotes({}, notes);

/** Splits a marked result into its outside part and its notes. Anything unmarked is all outside. */
export function splitNotes(output: unknown): { outside: unknown; notes: Record<string, unknown> | null } {
  if (!output || typeof output !== 'object' || Array.isArray(output)) return { outside: output, notes: null };
  const keys = (output as Record<symbol, unknown>)[NOTE_KEYS];
  if (!Array.isArray(keys)) return { outside: output, notes: null };
  const outside: Record<string, unknown> = {};
  const notes: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(output)) (keys.includes(k) ? notes : outside)[k] = v;
  return { outside, notes };
}
