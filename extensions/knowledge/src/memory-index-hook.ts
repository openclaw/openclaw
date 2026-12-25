import { lstat } from "node:fs/promises";
import { setTimeout } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import { racePromiseWithAbortSignal } from "openclaw/plugin-sdk/time-runtime";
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
  hookInvocation?: Readonly<{ assertActive(): void; signal?: AbortSignal }>;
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
  await stores.ensure(signal);
  const principal = memoryPrincipal(context, ctx.agentId, false, "default", stores.grantFor);
  if (!principal().sessionPrivate) {
    return undefined;
  }
  const opened = await stores.open(principal, { provision: false });
  if (opened.kind !== "ready") {
    return undefined;
  }
  if (opened.access.scope.visibility !== "private") {
    return undefined;
  }
  return { ...opened, access: { ...opened.access, signal } };
}

const READ_ATTEMPTS = 4;
const READ_RETRY_MS = 40;

class StoreIndexError extends Error {
  constructor(
    readonly vaultId: string,
    cause: unknown,
  ) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
  }
}

export async function readMemoryIndex(
  stores: Stores,
  ctx: HookContext,
  asOf: number,
  attempts: (vaultId: string) => number = () => READ_ATTEMPTS,
): Promise<{ vaultId: string; text: string } | undefined> {
  const opened = await openPrivatePartition(stores, ctx);
  if (!opened) {
    return undefined;
  }
  const { runtime, access } = opened;
  let text: string | undefined;
  for (let attempt = 1; text === undefined; attempt++) {
    try {
      text = await racePromiseWithAbortSignal(
        stores.registry.call("recentIndex", runtime.vaultId, runtime.config.writesEnabled, asOf),
        access.signal,
        (aborted) => aborted.reason,
      );
    } catch (error) {
      access.assertCurrent();
      access.signal?.throwIfAborted();
      if (attempt >= attempts(runtime.vaultId)) {
        throw new StoreIndexError(runtime.vaultId, error);
      }
      await setTimeout(READ_RETRY_MS, undefined, { signal: access.signal });
    }
  }
  access.assertCurrent();
  return { vaultId: runtime.vaultId, text };
}

export function registerMemoryIndexHook(api: OpenClawPluginApi, stores: Stores): void {
  const blockedStores = new Set<string>();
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
        const index = await readMemoryIndex(
          stores,
          ctx,
          memoryIndexCutoff(event.messages, Date.now()),
          (vaultId) => (blockedStores.has(vaultId) ? 1 : READ_ATTEMPTS),
        );
        if (!index) {
          return undefined;
        }
        blockedStores.delete(index.vaultId);
        return index.text ? { appendSystemContext: index.text } : undefined;
      } catch (error) {
        if (!(error instanceof StoreIndexError)) {
          api.logger?.debug?.(`knowledge index omitted: ${String(error)}`);
        } else if (!blockedStores.has(error.vaultId)) {
          blockedStores.add(error.vaultId);
          api.logger?.warn?.(
            `Knowledge index is missing from prompts for store ${error.vaultId}: ${error.message}. This is logged once until the store can be read again.`,
          );
        }
        return undefined;
      }
    },
    { timeoutMs: 1_000, registrationId: "standing-memory-index" },
  );
}
