import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import { memoryPrincipal } from "./access.js";
import type { MemoryCallerContext } from "./memory-provider-types.js";
import type { Stores } from "./stores.js";

type SessionAuthority = Extract<MemoryCallerContext["authority"], { kind: "session" }>;
/** The before_prompt_build context fields the index reads. */
export type HookContext = {
  agentId?: string;
  sessionKey?: string;
  sessionId?: string;
  sandboxed?: boolean;
  memoryAudience?: SessionAuthority["audience"];
  assertMemoryAudienceCurrent?: () => void;
  hookInvocation?: Readonly<{ assertActive(): void; cacheOnly?: boolean; signal?: AbortSignal }>;
};

/** The index cutoff: the first retained message's timestamp. It is the session's
 * first turn until compaction, then the compaction summary, so the rendered index
 * stays byte-stable between those points. A first turn with no history uses now;
 * its next turn moves the cutoff back to that turn's own message (accepted: a
 * record saved in that gap changes the index once). */
export function memoryIndexCutoff(messages: readonly unknown[], now: number): number {
  const first = messages.find(
    (m): m is { timestamp: unknown } => typeof m === "object" && m !== null && "timestamp" in m,
  );
  const at =
    typeof first?.timestamp === "number"
      ? first.timestamp
      : typeof first?.timestamp === "string"
        ? Date.parse(first.timestamp)
        : Number.NaN;
  return Number.isFinite(at) ? Math.min(at, now) : now;
}

// Rendered indexes pinned per session incarnation, store binding and cutoff.
// Edits keep a record's recorded_at, so re-rendering current records could
// change the system prompt between turns; the pin keeps it byte-stable until
// compaction or a new session moves the cutoff. Authority is still checked live
// on every turn before a pinned text is reused. A Gateway restart or plugin
// reload starts with no pins and re-renders once, including mid-turn when a
// reload hands a running turn over (accepted: one prefix change per reload).
const MAX_PINNED_INDEXES = 512;
const pinnedIndexes = new Map<string, string>();

function pinIndex(key: string, text: string): void {
  pinnedIndexes.set(key, text);
  if (pinnedIndexes.size > MAX_PINNED_INDEXES) {
    pinnedIndexes.delete(pinnedIndexes.keys().next().value!);
  }
}

// Builds the provider-style caller context from the host-resolved hook audience.
function callerContext(ctx: HookContext, signal?: AbortSignal): MemoryCallerContext | undefined {
  const audience = ctx.memoryAudience;
  if (!ctx.sessionKey || ctx.sandboxed || !audience) {
    return undefined;
  }
  return {
    authority: {
      kind: "session",
      sessionKey: ctx.sessionKey,
      ...(ctx.sessionId ? { sessionId: ctx.sessionId } : {}),
      sandboxed: false,
      audience,
    },
    signal,
    assertCurrent() {
      ctx.hookInvocation?.assertActive();
      ctx.assertMemoryAudienceCurrent?.();
    },
  };
}

/** Opens the private partition for a session that reads it (the owner's audience,
 * or a conversation the owner granted read access), or undefined for any other
 * session or when the agent has no provisioned store. Shared by the standing
 * index and the recall gate. */
export async function openPrivatePartition(
  stores: Stores,
  ctx: HookContext,
  signal = ctx.hookInvocation?.signal,
) {
  const context = callerContext(ctx, signal);
  if (!context || !ctx.agentId) {
    return undefined;
  }
  // Grants live in the registry; the first turn after a restart waits for it.
  const cacheOnly = ctx.hookInvocation?.cacheOnly;
  if (cacheOnly) {
    if (!stores.hasCurrentRegistry()) {
      return undefined;
    }
  } else {
    await stores.ensure();
  }
  const principal = memoryPrincipal(context, ctx.agentId, false, "default", stores.grantFor);
  // An ungranted conversation gets nothing. A grant made or revoked mid-session
  // changes the prompt on the next turn: the owner's change is the invalidation.
  if (!principal().sessionPrivate) {
    return undefined;
  }
  // Reading never provisions: an agent without a store has nothing to read.
  const opened = await stores.open(principal, { provision: false, cacheOnly });
  if (opened.kind !== "ready") {
    return undefined;
  }
  // A grant revoked while the store opened pins a conversation principal; only
  // a principal pinned to the private partition may read it here.
  if (opened.access.scope.visibility !== "private") {
    return undefined;
  }
  return { ...opened, access: { ...opened.access, signal } };
}

/** Reads the rendered standing index for a session that reads the private
 * partition, or "" otherwise. Conversation partitions have no standing index. */
export async function readMemoryIndex(
  stores: Stores,
  ctx: HookContext,
  asOf: number,
): Promise<string> {
  const opened = await openPrivatePartition(stores, ctx);
  if (!opened) {
    return "";
  }
  const { runtime, access, binding } = opened;
  // A binding can move to a different physical store (share, then use own), so the
  // vault identity keys the pin too.
  const key = JSON.stringify([
    ctx.agentId,
    ctx.sessionKey,
    ctx.sessionId ?? null,
    binding,
    runtime.vaultId,
    asOf,
  ]);
  const pinned = pinnedIndexes.get(key);
  if (pinned !== undefined) {
    access.assertCurrent();
    return pinned;
  }
  if (ctx.hookInvocation?.cacheOnly) {
    throw new Error("timed out after 1000ms");
  }
  const result = await runtime.enqueue(
    access.assertCurrent,
    () => runtime.client.call("memoryIndex", access, { asOf }),
    { signal: access.signal },
  );
  access.assertCurrent();
  pinIndex(key, result.text);
  return result.text;
}

/** Appends the standing Knowledge index to private-partition sessions' system prompt.
 * Failures omit the index; they never block the turn. */
export function registerMemoryIndexHook(api: OpenClawPluginApi, stores: Stores): void {
  api.on(
    "before_prompt_build",
    async (event, ctx) => {
      try {
        const text = await readMemoryIndex(
          stores,
          ctx,
          memoryIndexCutoff(event.messages, Date.now()),
        );
        return text ? { appendSystemContext: text } : undefined;
      } catch (error) {
        if (ctx.hookInvocation?.cacheOnly) {
          throw error;
        }
        api.logger?.debug?.(`knowledge index omitted: ${String(error)}`);
        return undefined;
      }
    },
    { timeoutMs: 1_000, registrationId: "standing-memory-index" },
  );
}
