import { parseGitUrl } from "../agents/utils/git.js";

export function normalizeCloudRepo(originUrl: string): string | undefined {
  const value = originUrl.trim();
  if (!value) {
    return undefined;
  }
  // ports, and `.git`/traversal rules. A local regex mis-parses `ssh://git@host:22/o/r`
  const source = parseGitUrl(`git:${value}`);
  if (!source) {
    return undefined;
  }
  const segments = source.path.split("/").filter(Boolean);
  if (!source.host || segments.length < 2) {
    return undefined;
  }
  return `${source.host}/${segments.join("/")}`.toLowerCase();
}
