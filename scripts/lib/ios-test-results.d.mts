export function requireExactTestResults(
  value: unknown,
  expectedIds: readonly string[],
): { testIdentifier: string; testResult: "Passed" }[];

export function findUnmatchedSelectors(value: unknown, selectors: readonly string[]): string[];

export function summarizeTestResultShape(
  value: unknown,
  expectedIds: readonly string[],
): {
  visited: number;
  truncated: boolean;
  nodeTypes: Record<string, number>;
  bundleTypes: string[];
  results: string[];
  identifierForms: ("missing" | "canonical" | "swift-escaped" | "other")[];
  unmatchedSelectors: string[];
};
