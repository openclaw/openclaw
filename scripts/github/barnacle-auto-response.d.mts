export const managedLabelSpecs: Record<string, { color: string; description: string }>;
export const candidateLabels: Record<
  | "lowSignalDocs"
  | "docsDiscoverability"
  | "testOnlyNoBug"
  | "refactorOnly"
  | "dirtyCandidate"
  | "riskyInfra"
  | "externalPluginCandidate",
  string
>;
export function hasVerifiedResponseClosure(snapshot: unknown, event: unknown): boolean;
export function classifyPullRequestCandidateLabels(
  pullRequest: unknown,
  files: unknown[],
): string[];
export function runBarnacleAutoResponse(options: {
  github: unknown;
  checksGithub?: unknown;
  context: unknown;
  core?: Pick<Console, "info">;
  expectedAppId: number;
  runAttempt?: number;
}): Promise<void>;

export function isCapacityExempt(
  github: unknown,
  context: unknown,
  target: unknown,
): Promise<boolean>;
