const names = [
  "reasoning",
  "modelTokens",
  "memories",
  "xml",
  "legacy",
  "trace",
  "plain",
  "leading",
  "invisible",
] as const;

export function orderInternalScaffoldingStages<T>(stages: Record<(typeof names)[number], T>): T[] {
  return names.map((name) => stages[name]);
}
