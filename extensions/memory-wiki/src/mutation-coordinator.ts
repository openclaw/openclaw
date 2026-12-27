import { AsyncLocalStorage } from "node:async_hooks";
import fs from "node:fs/promises";
import path from "node:path";
import { withFileLock } from "openclaw/plugin-sdk/file-lock";
import { KeyedAsyncQueue } from "openclaw/plugin-sdk/keyed-async-queue";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/number-runtime";
type ActiveVaultMutation = { active: boolean };

const activeVaultMutations = new AsyncLocalStorage<ReadonlyMap<string, ActiveVaultMutation>>();
const vaultMutationQueue = new KeyedAsyncQueue();
const MAX_CACHED_VAULT_KEYS = 256;
const canonicalVaultKeys = new Map<string, Promise<string>>();

function normalizeCanonicalVaultKey(vaultPath: string): string {
  return process.platform === "win32" ? vaultPath.toLowerCase() : vaultPath;
}

async function resolveCanonicalVaultKey(resolvedPath: string): Promise<string> {
  const suffix: string[] = [];
  let candidate = resolvedPath;
  while (true) {
    try {
      const existingPath = await fs.realpath(candidate);
      return normalizeCanonicalVaultKey(path.join(existingPath, ...suffix));
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      const parent = path.dirname(candidate);
      if ((code !== "ENOENT" && code !== "ENOTDIR") || parent === candidate) {
        return normalizeCanonicalVaultKey(resolvedPath);
      }
      suffix.unshift(path.basename(candidate));
      candidate = parent;
    }
  }
}

export async function resolveMemoryWikiVaultMutationKey(vaultPath: string): Promise<string> {
  const resolvedPath = path.resolve(vaultPath);
  const cached = canonicalVaultKeys.get(resolvedPath);
  if (cached) {
    return await cached;
  }

  const canonical = resolveCanonicalVaultKey(resolvedPath);
  if (canonicalVaultKeys.size >= MAX_CACHED_VAULT_KEYS) {
    const oldest = canonicalVaultKeys.keys().next().value;
    if (oldest) {
      canonicalVaultKeys.delete(oldest);
    }
  }
  canonicalVaultKeys.set(resolvedPath, canonical);
  return await canonical;
}

export async function withMemoryWikiVaultMutation<T>(
  vaultPath: string,
  mutation: () => Promise<T>,
): Promise<T> {
  const key = await resolveMemoryWikiVaultMutationKey(vaultPath);
  const active = activeVaultMutations.getStore();
  if (active?.get(key)?.active) {
    return await mutation();
  }

  const lease = { active: true };
  const nextActive = new Map(active ?? []);
  nextActive.set(key, lease);
  return await vaultMutationQueue.enqueue(key, () => {
    const waitMs = resolveTimeoutMs("plugin.memory-wiki.mutation-lock", 300_000);
    const retryMs = Math.min(500, waitMs);
    return withFileLock(
      path.join(key, ".openclaw-wiki", "mutation"),
      {
        retries: {
          retries: Math.floor(waitMs / retryMs),
          factor: 1,
          minTimeout: retryMs,
          maxTimeout: retryMs,
        },
        stale: 60_000,
        staleRecovery: "remove-if-definitely-stale",
      },
      async () => {
        try {
          return await activeVaultMutations.run(nextActive, mutation);
        } finally {
          lease.active = false;
        }
      },
    );
  });
}
