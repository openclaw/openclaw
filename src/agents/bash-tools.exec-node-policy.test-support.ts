export type MockAllowlistSegment = {
  raw?: string;
  resolution: null;
  argv: string[];
};
export type MockAllowlistResult = {
  uncertainCwd?: boolean;
  allowlistMatches: unknown[];
  analysisOk: boolean;
  allowlistSatisfied: boolean;
  segments: MockAllowlistSegment[];
  segmentAllowlistEntries: unknown[];
  segmentSatisfiedBy?: unknown[];
};
export function buildAllowlistEvalResult(params?: {
  allowlistSatisfied?: boolean;
  segmentAllowlistEntry?: { pattern: string } | null;
}) {
  const matched = params?.allowlistSatisfied === true;
  const entries = matched && params?.segmentAllowlistEntry ? [params.segmentAllowlistEntry] : [];
  return analysis([segment(["tool", "--version"])], {
    allowlistMatches: entries,
    allowlistSatisfied: matched,
    segmentAllowlistEntries: entries.length ? entries : [null],
    segmentSatisfiedBy: [matched ? "allowlist" : null],
  });
}

export function analysis(
  segments: MockAllowlistSegment[],
  overrides: Partial<Omit<MockAllowlistResult, "segments">> = {},
): MockAllowlistResult {
  return {
    allowlistMatches: [],
    analysisOk: true,
    allowlistSatisfied: false,
    segments,
    segmentAllowlistEntries: [],
    ...overrides,
  };
}

export function segment(argv: string[], raw?: string): MockAllowlistSegment {
  return { resolution: null, argv, ...(raw === undefined ? {} : { raw }) };
}

export function matchAnalysis(matched: boolean, selected: MockAllowlistSegment) {
  const entries = matched ? [{}] : [];
  return analysis([selected], {
    allowlistMatches: entries,
    allowlistSatisfied: matched,
    segmentAllowlistEntries: entries,
  });
}
