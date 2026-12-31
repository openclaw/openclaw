const generationFields = ["sessionId", "lifecycleRevision"] as const;
export type Generation<T = string> = Partial<Record<(typeof generationFields)[number], T>>;

export function compareGeneration(scope: Generation, known: Generation<unknown>) {
  let incomplete = false;
  for (const field of generationFields) {
    const required = scope[field];
    if (!required) {
      continue;
    }
    const actual = known[field];
    if (!actual) {
      incomplete = true;
    } else if (actual !== required) {
      return "conflict";
    }
  }
  return incomplete ? "incomplete" : "match";
}
