import { safeParseJson } from "@openclaw/normalization-core/json-coercion";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { readNonBlankString } from "@openclaw/normalization-core/string-coerce";

const worktreeConfigArgs: readonly string[] = [
  "git",
  "config",
  "--local",
  "--includes",
  "--bool",
  "--default=false",
  "--get",
  "extensions.worktreeConfig",
];

export const GITHUB_PUBLICATION_IGNORE_CASE_ARGS = [
  "config",
  "--bool",
  "--default=false",
  "--get",
  "core.ignorecase",
];

// Git add fails when an exclusion names an ignored path; the bracket avoids that.
export const GITHUB_PUBLICATION_UNTRACKED_PATHSPECS = {
  matchCase: [":/", ":(top,exclude,glob)[.]openclaw/tmp/**"],
  ignoreCase: [":/", ":(top,exclude,glob,icase)[.]openclaw/tmp/**"],
};

// Git can interpret a literal HTTPS destination as a remote name. Keep ordinary named remotes.
export function githubPublicationUnsafeConfigArgs(scope: "--local" | "--worktree"): string[] {
  return [
    "git",
    "config",
    scope,
    "--includes",
    "--name-only",
    "--get-regexp",
    "^(core\\.(alternaterefscommand|askpass|fsmonitor|gitproxy|sshcommand|worktree)|credential\\..*helper|filter\\..*|http\\..*|include(if)?\\..*|remote\\.https://.*\\.(url|pushurl)|remote\\..*\\.(proxy|receivepack|uploadpack|vcs)|uploadpack\\.packobjectshook|url\\..*\\.(insteadof|pushinsteadof))$",
  ];
}

export const GITHUB_PUBLICATION_CONFIG_GUARD = {
  worktreeConfigArgs,
  script: String.raw`
const scopes = ["--local"];
const worktreeConfig = spawnSync("git", ${JSON.stringify(worktreeConfigArgs.slice(1))}, { cwd, env, timeout: 60000, maxBuffer: 128 * 1024 });
if (worktreeConfig.error || worktreeConfig.status !== 0) {
  throw new Error("Publication workspace has unsupported Git transport configuration");
}
// Git rejects --worktree on linked checkouts unless the separate config is enabled.
if (worktreeConfig.stdout.toString("utf8").trim() === "true") scopes.push("--worktree");
for (const scope of scopes) {
  const result = spawnSync("git", ["config", scope, "--includes", "--get-regexp",
    ${JSON.stringify(githubPublicationUnsafeConfigArgs("--local").at(-1))}], {
    cwd, env, timeout: 60000, maxBuffer: 128 * 1024,
  });
  if (result.error || result.status !== 1 || result.stdout.length) {
    throw new Error("Publication workspace has unsupported Git transport configuration");
  }
}
`,
};

export function parseGitHubPublicationBaseBranch(baseRef: string, defaultBranch: string): string {
  const trimmed = baseRef.trim();
  if (!trimmed || trimmed === "HEAD" || /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/iu.test(trimmed)) {
    return defaultBranch;
  }
  for (const prefix of ["refs/remotes/origin/", "origin/", "refs/heads/"]) {
    if (trimmed.startsWith(prefix)) {
      return trimmed.slice(prefix.length);
    }
  }
  return trimmed;
}

export function parseGitHubPublicationBaseRef(raw: string, baseBranch: string): string {
  const parsed = safeParseJson(raw);
  const ref = isRecord(parsed) ? readNonBlankString(parsed.ref) : undefined;
  const sha = isRecord(parsed) ? readNonBlankString(parsed.sha) : undefined;
  if (
    ref !== `refs/heads/${baseBranch}` ||
    !sha ||
    !/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/iu.test(sha)
  ) {
    throw new Error("GitHub publication workspace base branch could not be verified.");
  }
  return sha;
}
