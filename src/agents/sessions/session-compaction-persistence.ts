import { AsyncLocalStorage } from "node:async_hooks";
import { asOptionalObjectRecord } from "@openclaw/normalization-core/record-coerce";
import type {
  CommittedCompactionAppend,
  PreparedCompactionAppend,
} from "../../config/sessions/session-compaction-persistence.types.js";
import type { Usage } from "../../llm/types.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import { generateSessionEntryId } from "./session-manager-id.js";
import type { CompactionEntry } from "./session-manager-types.js";

export type CompactionAppendPersistence = (
  prepared: PreparedCompactionAppend,
) => CommittedCompactionAppend;

export type CompactionAppendPersistenceAsync = (
  prepared: PreparedCompactionAppend,
) => Promise<CommittedCompactionAppend>;

type CompactionInvocation<Persist = CompactionAppendPersistence> = {
  manager: object;
  persist: Persist;
  active: boolean;
};

// Native core and separately loaded SDK graphs must observe the same invocation.
const invocation = resolveGlobalSingleton(
  Symbol.for("openclaw.sessionCompactionPersistence"),
  () => new AsyncLocalStorage<CompactionInvocation>(),
);

/** Bind host accounting only to this exact manager's synchronous compaction invocation. */
export function withSessionCompactionPersistence(
  manager: object,
  persist: CompactionAppendPersistence | undefined,
  append: () => string,
): string {
  if (!persist) {
    return append();
  }
  const current = { manager, persist, active: true };
  try {
    return invocation.run(current, append);
  } finally {
    current.active = false;
  }
}

export function getSessionCompactionPersistence(
  manager: object,
): CompactionAppendPersistence | undefined {
  const current = invocation.getStore();
  return current?.active && current.manager === manager ? current.persist : undefined;
}

const asyncInvocation = resolveGlobalSingleton(
  Symbol.for("openclaw.sessionCompactionPersistenceAsync"),
  () => new AsyncLocalStorage<CompactionInvocation<CompactionAppendPersistenceAsync>>(),
);

/** Retain accounting authority until this exact manager's awaited append settles. */
export async function withSessionCompactionPersistenceAsync(
  manager: object,
  persist: CompactionAppendPersistenceAsync | undefined,
  append: () => Promise<string>,
): Promise<string> {
  if (!persist) {
    return await append();
  }
  const current = { manager, persist, active: true };
  try {
    return await asyncInvocation.run(current, append);
  } finally {
    current.active = false;
  }
}

export function getSessionCompactionPersistenceAsync(
  manager: object,
): CompactionAppendPersistenceAsync | undefined {
  const current = asyncInvocation.getStore();
  return current?.active && current.manager === manager ? current.persist : undefined;
}

export type CompactionEntryUsage = { usage: Usage; provider?: string; model?: string };

type CompactionUsageInvocation = { manager: object; summaryUsage?: CompactionEntryUsage };

const usageInvocation = resolveGlobalSingleton(
  Symbol.for("openclaw.sessionCompactionEntryUsage"),
  () => new AsyncLocalStorage<CompactionUsageInvocation>(),
);

/** The first same-manager compaction created while `append` is pending claims the usage. */
export async function withSessionCompactionEntryUsage<T>(
  manager: object,
  summaryUsage: CompactionEntryUsage | undefined,
  append: () => Promise<T>,
): Promise<T> {
  if (!summaryUsage) {
    return await usageInvocation.exit(append);
  }
  const current: CompactionUsageInvocation = { manager, summaryUsage };
  try {
    return await usageInvocation.run(current, append);
  } finally {
    delete current.summaryUsage;
  }
}

function isStoredUsage(value: unknown): value is Usage {
  const usage = asOptionalObjectRecord(value);
  const cost = asOptionalObjectRecord(usage?.cost);
  return (
    usage !== undefined &&
    cost !== undefined &&
    typeof cost.total === "number" &&
    ["input", "output", "cacheRead", "cacheWrite", "totalTokens"].every(
      (key) => typeof usage[key] === "number",
    )
  );
}

export function readCompactionEntryUsage(entry: CompactionEntry): CompactionEntryUsage | undefined {
  const usage = "usage" in entry ? entry.usage : undefined;
  if (!isStoredUsage(usage)) {
    return undefined;
  }
  const provider = "provider" in entry ? entry.provider : undefined;
  const model = "model" in entry ? entry.model : undefined;
  return {
    usage,
    ...(typeof provider === "string" ? { provider } : {}),
    ...(typeof model === "string" ? { model } : {}),
  };
}

export function readSessionCompactionEntryUsage(manager: object): CompactionEntryUsage | undefined {
  const current = usageInvocation.getStore();
  if (current?.manager !== manager) {
    return undefined;
  }
  const { summaryUsage } = current;
  delete current.summaryUsage;
  return summaryUsage;
}

/** Both public manager append and transcript-view commit use this canonical envelope. */
export function createSessionCompactionEntry(
  parentId: string | null,
  summary: string,
  firstKeptEntryId: string,
  tokensBefore: number,
  details?: unknown,
  fromHook?: boolean,
  metadata?: CompactionEntry["__openclaw"],
  tokensAfter?: number,
  id = generateSessionEntryId(),
  summaryUsage?: CompactionEntryUsage,
): CompactionEntry & Partial<CompactionEntryUsage> {
  return {
    type: "compaction",
    id,
    parentId,
    timestamp: new Date().toISOString(),
    summary,
    firstKeptEntryId,
    tokensBefore,
    details,
    fromHook,
    ...(tokensAfter !== undefined ? { tokensAfter } : {}),
    ...(metadata?.runId || metadata?.itemId ? { __openclaw: metadata } : {}),
    ...summaryUsage,
  };
}
