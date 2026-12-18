import { sha256HexPrefixCore } from "@openclaw/normalization-core/node-crypto";
import { createCorePluginStateKeyedStoreV2 } from "../../plugin-state/plugin-state-store.js";
import type { PluginStateKeyedStore } from "../../plugin-state/plugin-state-store.types.js";
import { resolveOpenClawStateSqlitePath } from "../../state/openclaw-state-db.paths.js";
import { captureOpenClawStateWorkerContext } from "../../state/openclaw-state-worker-context.js";

const SOURCE_TURN_RETRY_OWNER_ID = "core:inbound-source-turn-retries";
const SOURCE_TURN_RETRY_NAMESPACE = "inbound-source-turn-retries";
const SOURCE_TURN_RETRY_MAX_ENTRIES = 10_000;
const SOURCE_TURN_RETRY_TTL_MS = 30 * 24 * 60 * 60 * 1000;

type SourceTurnRetryEntry = {
  attempt: number;
};

function resolveEntryKey(baseSourceTurnId: string): string {
  return `k.${sha256HexPrefixCore(baseSourceTurnId, 32)}`;
}

function readAttempt(value: unknown): number {
  if (!value || typeof value !== "object" || !("attempt" in value)) {
    return 0;
  }
  const attempt = (value as { attempt?: unknown }).attempt;
  return typeof attempt === "number" && Number.isInteger(attempt) && attempt > 0 ? attempt : 0;
}

function openRetryStore(
  env: NodeJS.ProcessEnv = process.env,
): PluginStateKeyedStore<SourceTurnRetryEntry, 2> | undefined {
  try {
    const databasePath = resolveOpenClawStateSqlitePath(env);
    const context = captureOpenClawStateWorkerContext({ path: databasePath, env });
    context.admission.assertCurrent();
    return createCorePluginStateKeyedStoreV2<SourceTurnRetryEntry>(
      {
        ownerId: SOURCE_TURN_RETRY_OWNER_ID,
        namespace: SOURCE_TURN_RETRY_NAMESPACE,
        maxEntries: SOURCE_TURN_RETRY_MAX_ENTRIES,
        defaultTtlMs: SOURCE_TURN_RETRY_TTL_MS,
        env: context.environment,
      },
      { assertCurrent: () => context.admission.assertCurrent() },
    );
  } catch {
    return undefined;
  }
}

export async function readUnpublishedSourceTurnRetryAttempt(
  baseSourceTurnId: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<number> {
  const store = openRetryStore(env);
  if (!store) {
    return 0;
  }
  try {
    return readAttempt(await store.lookup(resolveEntryKey(baseSourceTurnId)));
  } catch {
    return 0;
  }
}

export async function advanceUnpublishedSourceTurnRetryAttempt(
  baseSourceTurnId: string,
  expectedAttempt: number,
  env: NodeJS.ProcessEnv = process.env,
): Promise<number> {
  const store = openRetryStore(env);
  const nextFloor = Math.max(1, expectedAttempt + 1);
  if (!store) {
    return nextFloor;
  }
  const entryKey = resolveEntryKey(baseSourceTurnId);
  try {
    let observed = await store.observe(entryKey);
    for (let i = 0; i < 8; i++) {
      const currentAttempt = readAttempt(observed.value);
      const nextAttempt = Math.max(currentAttempt, nextFloor);
      const outcome = await store.compareAndApply(
        entryKey,
        observed.comparison,
        nextAttempt === currentAttempt
          ? { operation: "update", action: "keep" }
          : {
              operation: "update",
              action: "set",
              value: { attempt: nextAttempt },
              ttlMs: SOURCE_TURN_RETRY_TTL_MS,
            },
      );
      if (outcome.status === "conflict") {
        observed = outcome.current;
        continue;
      }
      return nextAttempt;
    }
  } catch {
    return nextFloor;
  }
  return nextFloor;
}
