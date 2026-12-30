import { createHash } from "node:crypto";

export const managedWorktreeTemplateCacheKey = (options: {
  commonDir: string;
  worktreeRoot: string;
  sourceOnly?: boolean;
}) =>
  createHash("sha256")
    .update(`${options.commonDir}\n${options.worktreeRoot}\n${options.sourceOnly === true}`)
    .digest("hex");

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
  pinnedCommit?: string;
  targetCommit?: string;
  backgroundUsedAt?: number;
};

export type RecentWorktreeTemplate = {
  request: ManagedTemplateRequest;
  usedAt: number;
  discovery: {
    nextFetchAt: number;
    pin?: { commit: string; retryAt: number };
  };
  targetCommit: string;
  preparedCommit?: string;
};
