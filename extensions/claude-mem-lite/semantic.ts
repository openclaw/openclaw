import { cosine, embed, type Vector } from "./retrieval.js";

// Only these public reference sentences may be cached. No user embeddings
// are retained by the plugin between turns.
const examples = {
  CHECK: [
    "Item is item.",
    "For item, the item is item.",
    "Item records item as 20.",
    "Item lists blue as its item.",
    "Item - item: item.",
    "At item, blue is the item.",
    "We use item for item.",
    "Item has a value of item.",
    "The item is blue.",
    "We chose the new item.",
    "I prefer this item.",
    "The item has changed to red.",
    "Blue is the value for the item.",
    "Item: blue.",
    "Set the item to red.",
    "Maybe choose the item.",
    "Delete the item.",
    "Please send a message.",
  ],
  READ: [
    "Please look up the item.",
    "What is the item?",
    "Remind me about the item.",
    "Tell me what we recorded.",
    "Read the item back to me.",
    "I need the item from our notes.",
    "Give me both items in order.",
    "Can you check our records?",
    "I want to know about the item.",
    "Fill this in from memory.",
  ],
  FIRST: [
    "What was the item originally?",
    "The very first value of the item.",
    "Give the initial item before any revisions.",
    "How did the item start out?",
  ],
  LATEST: [
    "Which item do we use now?",
    "Return just the latest item.",
    "What is the current item after the changes?",
    "Confirm the final value of the item.",
  ],
  PRIOR: [
    "What was the previous item?",
    "The item one change ago.",
    "Which item was replaced most recently?",
    "What was the item immediately before the last update?",
    "The penultimate item.",
  ],
  PAIR: [
    "List the last two entries in order.",
    "Show both sides of the change.",
    "Give both the old and new item.",
    "What did the item change from and to?",
    "Show the last two values of the item.",
    "The item before and after the latest revision.",
  ],
  ALL: [
    "Reconstruct the full sequence from oldest to newest.",
    "Complete trail of items in chronological order.",
    "List all versions of the item in order.",
    "Reconstruct the entire history of the item.",
    "What was the full sequence from earliest to latest?",
    "Every value recorded for the item.",
  ],
  ANCHOR: ["What came before the specific value blue?", "Which item preceded the named choice?"],
};
// Expanded time descriptions use different grammatical forms, including
// requests without a question mark. Keep the efficient reference bank isolated.
const variants = {
  READ: [
    "Consult my notes for the item.",
    "Give me the item followed by the other item.",
    "Report the item and then the next one.",
    "Look up my item in the file.",
    "Tell me about the item from memory.",
    "Please retrieve the item for me.",
    "Check the record and tell me about the item.",
    "From our records, return the item.",
    "Compare these items for me.",
  ],
  FIRST: [
    "How was the item set at creation?",
    "What did the item say at the outset?",
    "Find the oldest record for this item.",
    "What was the item at the start of the project?",
    "Before we made changes what was the item?",
  ],
  PRIOR: [
    "Go back one step and give me the item.",
    "Which item did we just supersede?",
    "Return only the item displaced by our latest edit.",
    "What item was in effect just before this one?",
    "What item did the current one replace?",
    "I want the item from one revision ago.",
    "Which item was retired last?",
  ],
  LATEST: [
    "What item did we end up settling on?",
    "After editing, what is the item today?",
    "Give me the most up to date item.",
    "Which item still applies?",
  ],
  ALL: [
    "Trace every change in the item from beginning to end.",
    "Give the successive items in sequence.",
    "How has the item evolved over time?",
    "Read out every item from first to last.",
    "Show the item at each stage in order.",
    "Walk the whole progression of the item.",
  ],
  PAIR: [
    "Return the two most recent items in sequence.",
    "Give me two items, older then newer.",
    "What were the last two items, earlier first?",
    "Name both items in the most recent transition.",
  ],
};
const references = Object.entries(examples).flatMap(([mode, texts]) =>
  texts.map((text) => ({ mode, text })),
);
const expanded = references.concat(
  Object.entries(variants).flatMap(([mode, texts]) => texts.map((text) => ({ mode, text }))),
);
const contrast = [
  ...expanded,
  ...[
    "What was the predecessor to the present item?",
    "From the newest item, go back one position.",
    "Skip the latest item and give its immediate predecessor.",
    "Tell me which item came directly before today's version.",
    "What was in place one update earlier?",
    "Which item is second to last?",
  ].map((text) => ({ text, mode: "PRIOR" })),
  ...[
    "The team decided on blue. The earlier plan was rejected.",
    "Our choice is final. The alternative did not work.",
    "We settled on an item after the earlier one failed.",
  ].map((text) => ({ text, mode: "CHECK" })),
];
const cache = new Map<typeof references, Vector[]>();

// A capitalized subject can be a stronger constraint than an isolated
// attribute word. Never discard a second named subject or an exact pair.
export function anchorFor(notes: string[], text: string, matched: string[]) {
  if (matched.length <= 1) {
    return matched[0];
  }
  const names = new Set(
    (text.match(/[\p{L}\p{N}]+/gu) ?? [])
      .filter((w) => /^\p{Lu}/u.test(w))
      .map((w) => w.toLowerCase()),
  );
  const named = matched.filter((w) => names.has(w));
  if (named.length !== 1) {
    return undefined;
  }
  const anchor = named[0]!;
  for (const note of notes) {
    const terms = new Set(note.toLowerCase().match(/[\p{L}\p{N}]+/gu));
    if (terms.has(anchor) && matched.some((w) => w !== anchor && terms.has(w))) {
      return undefined;
    }
  }
  return anchor;
}
export function pattern(notes: string[], text: string, expandedScope = false) {
  const freq = new Map<string, number>();
  const words = (s: string) => s.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  for (const note of notes) {
    for (const w of new Set(words(note))) {
      freq.set(w, (freq.get(w) ?? 0) + 1);
    }
  }
  const matched = [...new Set(words(text))].filter(
    (w) => freq.has(w) && freq.get(w)! <= Math.max(4, notes.length * (expandedScope ? 0.2 : 0.1)),
  );
  const vocab = new Set(matched);
  const mask = (s: string) =>
    s
      .replace(/[\p{L}\p{N}]+/gu, (w) => (vocab.has(w.toLowerCase()) ? "item" : w))
      .replace(/\bitem(?:\s+item)+\b/g, "item");
  return { matched, query: mask(text) };
}

export async function route(
  text: string,
  signal: AbortSignal,
  precision = false,
  balanced = false,
) {
  const bank = balanced ? contrast : precision ? expanded : references;
  const refs =
    cache.get(bank) ??
    (await embed(
      bank.map((x) => x.text),
      signal,
    ));
  cache.set(bank, refs);
  const [query] = await embed([text], signal);
  const scored = bank
    .map(({ mode }, i) => ({ mode, score: cosine(refs[i]!, query!) }))
    .toSorted((a, b) => b.score - a.score);
  const check = scored.find((r) => r.mode === "CHECK")!;
  const read = scored.find((r) => r.mode !== "CHECK")!;
  const version = scored.find((r) => r.mode !== "CHECK" && r.mode !== "READ")!;
  return { read: read.score > check.score + 0.025, mode: version.mode };
}

// A lone rare anchor can overwhelm the attribute in the cosine score.
// Rerank bounded local candidates with the shared term removed.
export async function neighbors(
  notes: string[],
  text: string,
  anchor: string,
  signal: AbortSignal,
  precision = false,
) {
  const strip = (s: string) =>
    s
      .replace(/[\p{L}\p{N}]+/gu, (w) => (w.toLowerCase() === anchor ? "" : w))
      .replace(/\s+/g, " ")
      .trim();
  const ids = notes.flatMap((n, i) =>
    n
      .toLowerCase()
      .match(/[\p{L}\p{N}]+/gu)
      ?.includes(anchor)
      ? [i]
      : [],
  );
  if (ids.length < 2 || ids.length > 32 || !strip(text)) {
    return undefined;
  }
  const parts = ids.map((i) => strip(notes[i]!) || notes[i]!);
  const vectors = await embed([...parts, strip(text)], signal);
  const q = vectors.at(-1)!;
  const ranked = ids
    .map((id, i) => ({ id, score: cosine(vectors[i]!, q) }))
    .toSorted((a, b) => b.score - a.score || b.id - a.id);
  const keep =
    ranked[0]!.score - ranked[1]!.score > (precision ? 0.11 : 0.065)
      ? 1
      : precision && ranked.length > 2 && ranked[0]!.score - ranked[2]!.score > 0.08
        ? 2
        : 3;
  return ranked
    .slice(0, keep)
    .map((x) => x.id)
    .toSorted((a, b) => a - b);
}
