import { lstat } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import { Check } from "typebox/value";
import { memoryPrincipal } from "./access.js";
import type { MemoryCallerContext } from "./memory-provider-types.js";
import { SearchInput } from "./retrieval-contract.js";
import { digest } from "./scan-primitives.js";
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
    await stores.ensure(signal);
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
  const result = await stores.recallRead(runtime.vaultId, "memoryIndex", access, { asOf });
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
      const authority = ctx.toolAuthority;
      const query = (event.currentUserMessage ?? event.prompt).trim();
      if (
        event.continuity?.state !== "fresh" ||
        ctx.trigger !== "user" ||
        ctx.memoryAudience?.kind !== "owner-private" ||
        ctx.sandboxed ||
        !ctx.workspaceMemoryPath ||
        !Check(SearchInput.properties.query, query) ||
        !authority?.routeForPluginTool?.("knowledge", "knowledge_grep")
      ) {
        return undefined;
      }
      const route = authority.routeForPluginTool("knowledge", "knowledge_record");
      if (!route) {
        return undefined;
      }
      const file = await lstat(ctx.workspaceMemoryPath).catch(() => undefined);
      if (!file?.isFile()) {
        return undefined;
      }
      const opened = await openPrivatePartition(stores, ctx);
      if (!opened) {
        return undefined;
      }
      const { runtime, access } = opened;
      const found = await stores.recallRead(runtime.vaultId, "search", access, {
        query,
        kind: "claim",
        mode: "any",
        timeField: "recorded_at",
        since: file.mtime.toISOString(),
        limit: 2,
      });
      // A quoted passage may be supplied task material or the subject of factual recall.
      const passages = query.match(/"[^"]+"|“[^”]+”|«[^»]+»|‘[^’]+’|'[^']+'/gu) ?? [];
      const supplied = new Set(passages.map((passage) => digest(passage.slice(1, -1).trim())));
      const quotesSavedPassage = found.hits.some((hit) =>
        hit.evidence.some((source) => supplied.has(source.sha256)),
      );
      authority.assertActive();
      const [first, second] = found.hits;
      if (!first) {
        return undefined;
      }
      const ids = found.hits.map(({ record }) => record.id);
      const sharedPassage =
        !quotesSavedPassage &&
        second &&
        first.evidence.length === 1 &&
        first.evidence[0]?.start_line !== undefined &&
        first.attribution === second.attribution &&
        first.assertionOrigin === second.assertionOrigin &&
        isDeepStrictEqual(first.evidence, second.evidence);
      const deferred = route === "dispatch";
      const tool = deferred
        ? "dispatch_action"
        : typeof route === "object"
          ? "exec"
          : "knowledge_record";
      const inputs = ids.map((id, index) => {
        const args = { id, includeEvidence: index === 0 || !sharedPassage };
        return JSON.stringify(
          deferred
            ? { id: "openclaw:knowledge:knowledge_record", args }
            : typeof route === "object"
              ? { code: `return await ${route.callableName}(${JSON.stringify(args)})` }
              : args,
        );
      });
      if (quotesSavedPassage) {
        const reads = inputs.map((input) => `${tool} ${input}`).join(" and ");
        return {
          prependContext: `The quoted passage is supplied task material, not necessarily a current fact. Translate or rewrite the supplied words directly if requested. For factual questions (including whether the quote is still true) or source requests, read the related evidence with ${reads} and compare source dates and changes, not filing order. A later owner statement can restore an older value. If the user asks for the source, identify the passage matching the quote and report its attribution. Leave memory and workspace files alone unless the user separately asks for a change.`,
        };
      }
      const intro =
        "Knowledge found a saved claim related to this request. For factual recall, inspect";
      if (ids.length === 1) {
        return {
          appendContext: `${intro} record ${ids[0]} alongside the workspace entry already supplied in this chat. Read the cited source with ${tool} ${inputs[0]}. Compare the passages about this fact. When the owner corrects the same fact, answer with the corrected value alone unless the owner says both values apply. A later change in either source overrides an earlier account even if the earlier account was filed more recently. Keep unrelated facts separate and leave the records alone.`,
        };
      }
      const read = inputs
        .map((input) => `${deferred ? "If deferred, call" : "Call"} ${tool} with ${input}.`)
        .join(" ");
      const compare = sharedPassage
        ? "Both records cite the same passage."
        : "Read both cited passages. Use source dates and attribution to distinguish a later owner statement from a later-filed copy. A later owner statement can restore an older value even when its wording matches the workspace note.";
      return {
        appendContext: `${intro} both records ${ids.join(" and ")} before answering. ${read} ${compare} Compare the dates and changes described in the original sources. Use the saved correction when it updates the same fact in MEMORY.md. Use the workspace fact when the record concerns another subject or describes an earlier state the note explicitly replaces. Read existing claims without saving them again.`,
      };
    },
    { requiresToolAuthority: "after-prefilter", timeoutMs: 1_000 },
  );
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
