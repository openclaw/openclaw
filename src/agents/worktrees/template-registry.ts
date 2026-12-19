export type WorktreeTemplateRecord = {
  cacheKey: string;
  id: string;
  repoRoot: string;
  commonDir: string;
  worktreeRoot: string;
  path: string;
  backend: string;
  sourceCommit: string;
  contentKey: string;
  status: "preparing" | "ready";
  createdAt: number;
  lastUsedAt: number;
};

export const retainedWorktreeTemplateKey = (cacheKey: string, contentKey: string) =>
  `retained:${cacheKey}:${contentKey}`;

export function worktreeTemplateMutationKey(cacheKey: string): string {
  return cacheKey.startsWith("retained:")
    ? cacheKey.slice("retained:".length, cacheKey.lastIndexOf(":"))
    : cacheKey;
}

export type ManagedTemplateRequest = {
  template: Pick<
    WorktreeTemplateRecord,
    "cacheKey" | "repoRoot" | "commonDir" | "worktreeRoot" | "sourceCommit"
  >;
  initialBuild?: true;
  sourceOnly: boolean;
  targetCommit?: string;
  backgroundUsedAt?: number;
};

export type RecentWorktreeTemplate = {
  request: ManagedTemplateRequest;
  usedAt: number;
  discovery: { nextFetchAt: number };
  targetCommit: string;
  preparedCommit?: string;
};
