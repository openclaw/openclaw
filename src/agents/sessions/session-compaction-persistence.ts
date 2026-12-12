import { AsyncLocalStorage } from "node:async_hooks";
import type {
  CommittedCompactionAppend,
  PreparedCompactionAppend,
} from "../../config/sessions/session-compaction-persistence.types.js";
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

export type CompactionUsageAccounting = {
  usage?: CompactionEntry["usage"];
  provider?: string;
  model?: string;
};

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
  accounting?: CompactionUsageAccounting,
): CompactionEntry {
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
    ...(accounting?.usage ? { usage: accounting.usage } : {}),
    ...(accounting?.provider ? { provider: accounting.provider } : {}),
    ...(accounting?.model ? { model: accounting.model } : {}),
  };
}
