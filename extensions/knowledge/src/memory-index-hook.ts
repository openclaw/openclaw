import { lstat } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import { Check } from "typebox/value";
import { memoryPrincipal } from "./access.js";
import { parseKeywordQuery } from "./keyword-query.js";
import type { MemoryCallerContext } from "./memory-provider-types.js";
import { SearchInput } from "./retrieval-contract.js";
import { digest } from "./scan-primitives.js";
import type { Stores } from "./stores.js";

type SessionAuthority = Extract<MemoryCallerContext["authority"], { kind: "session" }>;
export type HookContext = {
  agentId?: string;
  sessionKey?: string;
  sessionId?: string;
  sandboxed?: boolean;
  memoryAudience?: SessionAuthority["audience"];
  assertMemoryAudienceCurrent?: () => void;
  hookInvocation?: Readonly<{ assertActive(): void; cacheOnly?: boolean; signal?: AbortSignal }>;
  history?: HookHistory;
};

type HookHistory =
  | { available: false }
  | {
      available: true;
      readPage(options: {
        before?: number;
        maxMessages: number;
        maxBytes: number;
      }): Promise<{ messages: readonly unknown[]; totalMessages: number }>;
    };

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

const MAX_SESSION_STARTS = 512;
const sessionStarts = new Map<string, number>();

export async function readMemoryIndexCutoff(
  messages: readonly unknown[],
  history: HookHistory | undefined,
  now: number,
  sessionId?: string,
  cacheOnly = false,
): Promise<number> {
  const first = messages[0];
  if (
    !history?.available ||
    (typeof first === "object" &&
      first !== null &&
      Reflect.get(first, "role") === "compactionSummary")
  ) {
    return memoryIndexCutoff(messages, now);
  }
  const cached = sessionId ? sessionStarts.get(sessionId) : undefined;
  if (cached !== undefined) {
    return Math.min(cached, now);
  }
  if (cacheOnly) {
    return memoryIndexCutoff(messages, now);
  }
  const page = { maxMessages: 1, maxBytes: 8 * 1024 * 1024 };
  const { totalMessages } = await history.readPage(page);
  const oldest =
    totalMessages > 0
      ? (await history.readPage({ ...page, before: totalMessages - 1 })).messages
      : [];
  if (oldest.length === 0) {
    return memoryIndexCutoff(messages, now);
  }
  const start = memoryIndexCutoff(oldest, Number.POSITIVE_INFINITY);
  if (sessionId && Number.isFinite(start)) {
    sessionStarts.set(sessionId, start);
    if (sessionStarts.size > MAX_SESSION_STARTS) {
      sessionStarts.delete(sessionStarts.keys().next().value!);
    }
  }
  return Math.min(start, now);
}

class IndexNotPinnedError extends Error {}

const MAX_PINNED_INDEXES = 512;
const pinnedIndexes = new Map<string, string>();

function pinIndex(key: string, text: string): void {
  pinnedIndexes.set(key, text);
  if (pinnedIndexes.size > MAX_PINNED_INDEXES) {
    pinnedIndexes.delete(pinnedIndexes.keys().next().value!);
  }
}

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

export async function openPrivatePartition(
  stores: Stores,
  ctx: HookContext,
  signal = ctx.hookInvocation?.signal,
) {
  const context = callerContext(ctx, signal);
  if (!context || !ctx.agentId) {
    return undefined;
  }
  const cacheOnly = ctx.hookInvocation?.cacheOnly;
  if (cacheOnly) {
    if (!stores.hasCurrentRegistry()) {
      return undefined;
    }
  } else {
    await stores.ensure(signal);
  }
  const principal = memoryPrincipal(context, ctx.agentId, false, "default", stores.grantFor);
  if (!principal().sessionPrivate) {
    return undefined;
  }
  const opened = await stores.open(principal, { provision: false, cacheOnly });
  if (opened.kind !== "ready") {
    return undefined;
  }
  if (opened.access.scope.visibility !== "private") {
    return undefined;
  }
  return { ...opened, access: { ...opened.access, signal } };
}

export async function readMemoryIndex(
  stores: Stores,
  ctx: HookContext,
  asOf: number | (() => Promise<number>),
): Promise<string> {
  const opened = await openPrivatePartition(stores, ctx);
  if (!opened) {
    return "";
  }
  const { runtime, access, binding } = opened;
  const at = typeof asOf === "number" ? asOf : await asOf();
  const key = JSON.stringify([
    ctx.agentId,
    ctx.sessionKey,
    ctx.sessionId ?? null,
    binding,
    runtime.vaultId,
    at,
  ]);
  const pinned = pinnedIndexes.get(key);
  if (pinned !== undefined) {
    access.assertCurrent();
    return pinned;
  }
  if (ctx.hookInvocation?.cacheOnly) {
    throw new IndexNotPinnedError("project memory budget exhausted; no pinned Knowledge index");
  }
  const result = await stores.recallRead(runtime.vaultId, "memoryIndex", access, { asOf: at });
  access.assertCurrent();
  pinIndex(key, result.text);
  return result.text;
}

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
        !parseKeywordQuery(query) ||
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
    { requiresToolAuthority: "after-prefilter", timeoutMs: 1_000, registrationId: "claim-search" },
  );
  api.on(
    "before_prompt_build",
    async (event, ctx) => {
      try {
        const text = await readMemoryIndex(stores, ctx, () =>
          readMemoryIndexCutoff(
            event.messages,
            ctx.history,
            Date.now(),
            ctx.sessionId,
            ctx.hookInvocation?.cacheOnly === true,
          ),
        );
        return text ? { appendSystemContext: text } : undefined;
      } catch (error) {
        if (ctx.hookInvocation?.cacheOnly && !(error instanceof IndexNotPinnedError)) {
          throw error;
        }
        api.logger?.debug?.(`knowledge index omitted: ${String(error)}`);
        return undefined;
      }
    },
    { timeoutMs: 1_000, registrationId: "standing-memory-index" },
  );
}
