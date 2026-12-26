const FULL_GIT_COMMIT_PATTERN = /^[0-9a-f]{40}$/i;

export function isImmutableGitCommitRef(ref: string | undefined): boolean {
  return FULL_GIT_COMMIT_PATTERN.test(ref ?? "");
}
