import path from "node:path";
import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import { LruCache } from "../infra/lru-cache.js";
import { runCommandWithTimeout } from "../process/exec.js";
import { parseGitUrl } from "./utils/git.js";

const MAX_PROJECT_KEY_CACHE_ENTRIES = 128;
const GIT_CONFIG_TIMEOUT_MS = 4_000;

const projectKeyByRepoRoot = new LruCache<Promise<string>>(MAX_PROJECT_KEY_CACHE_ENTRIES);

function escapeProjectKeyForAnnotation(value: string): string {
  return value
    .replaceAll("%", "%25")
    .replaceAll(";", "%3b")
    .replaceAll("<", "%3c")
    .replaceAll(">", "%3e")
    .replaceAll("\r", "%0d")
    .replaceAll("\n", "%0a");
}

async function resolveUncachedProjectKey(repoRoot: string): Promise<string> {
  try {
    const result = await runCommandWithTimeout(
      ["git", "-C", repoRoot, "config", "--get", "remote.origin.url"],
      {
        timeoutMs: resolveTimeoutMs(
          "agents.project-memory-scope.git-config",
          GIT_CONFIG_TIMEOUT_MS,
        ),
        env: { GIT_NO_LAZY_FETCH: "1" },
      },
    );
    if (result.code === 0) {
      const source = parseGitUrl(`git:${result.stdout.trim()}`);
      if (source) {
        return escapeProjectKeyForAnnotation(`${source.host.toLowerCase()}/${source.path}`);
      }
    }
  } catch {}
  return `path:${escapeProjectKeyForAnnotation(repoRoot)}`;
}

export function resolveProjectKey(repoRoot: string): Promise<string> {
  const canonicalRoot = path.resolve(repoRoot);
  const cached = projectKeyByRepoRoot.get(canonicalRoot);
  if (cached) {
    return cached;
  }
  const pending = resolveUncachedProjectKey(canonicalRoot);
  projectKeyByRepoRoot.set(canonicalRoot, pending);
  return pending;
}
