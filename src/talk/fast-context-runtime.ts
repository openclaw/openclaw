import { resolveTimerTimeoutMs } from "@openclaw/normalization-core/number-coercion";
import { truncateWithMarker } from "@openclaw/normalization-core/utf16-slice";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { formatErrorMessage } from "../infra/errors.js";
import { withTimeout } from "../infra/fs-safe.js";
import type { MemorySearchHit } from "../plugins/memory-provider-runtime-types.js";
import type { MemoryCallerContext } from "../plugins/memory-provider-types.js";
import type { RealtimeVoiceAgentConsultResult } from "./agent-consult-runtime.js";
import { parseRealtimeVoiceAgentConsultArgs } from "./agent-consult-tool.js";

type Logger = {
  debug?: (message: string) => void;
};

export type RealtimeVoiceFastContextConfig = {
  enabled: boolean;
  maxResults: number;
  sources: Array<"memory" | "sessions">;
  timeoutMs: number;
  fallbackToConsult: boolean;
};

export type RealtimeVoiceFastContextLabels = {
  audienceLabel: string;
  contextName: string;
};

type FastContextHit = { source: string; location: string; snippet: string };

type FastContextLookupResult =
  | { status: "unavailable"; error?: string }
  | { status: "hits"; hits: FastContextHit[] };

type RealtimeVoiceFastContextLiveness = {
  signal?: AbortSignal;
  assertCurrent(): void;
};

export type RealtimeVoiceFastContextConsultResult =
  | { handled: false }
  | { handled: true; result: RealtimeVoiceAgentConsultResult };

const MAX_SNIPPET_CHARS = 700;

function buildContextText(params: {
  query: string;
  hits: FastContextHit[];
  labels: RealtimeVoiceFastContextLabels;
}): string {
  const hits = params.hits
    .map((hit, index) => {
      const snippet = truncateWithMarker(
        hit.snippet.replace(/\s+/g, " ").trim(),
        MAX_SNIPPET_CHARS,
        {
          marker: "...",
          reserve: 1,
          trimEnd: true,
        },
      );
      return `${index + 1}. [${hit.source}] ${hit.location}\n${snippet}`;
    })
    .join("\n\n");
  return [
    `Fast ${params.labels.contextName} found for the live ${params.labels.audienceLabel}.`,
    `Use this context only if it answers the ${params.labels.audienceLabel}'s question. If it is not relevant, say briefly that you do not have that context handy.`,
    `Question:\n${params.query}`,
    `Context:\n${hits}`,
  ].join("\n\n");
}

function buildMissText(query: string, labels: RealtimeVoiceFastContextLabels): string {
  return [
    `No relevant ${labels.contextName} was found quickly for the live ${labels.audienceLabel}.`,
    `Answer briefly that you do not have that context handy. Do not keep checking unless the ${labels.audienceLabel} asks you to.`,
    `Question:\n${query}`,
  ].join("\n\n");
}

function toNativeFastContextHit(hit: MemorySearchHit): FastContextHit {
  return {
    source: hit.source ?? hit.reference.providerId,
    location:
      hit.citations?.map((citation) => citation.label).join(", ") ||
      `${hit.reference.providerId}:${hit.reference.id}`,
    snippet: hit.excerpt,
  };
}

async function lookupFastContext(params: {
  cfg: OpenClawConfig;
  agentId: string;
  sessionKey: string;
  config: RealtimeVoiceFastContextConfig;
  query: string;
  context: MemoryCallerContext;
  callerSuppliedLiveness: boolean;
}): Promise<FastContextLookupResult> {
  const {
    authorizeActiveMemorySearchHits,
    getActiveMemoryProviderCore,
    getActiveMemorySearchManagerCore,
    isActiveMemoryProviderNative,
  } = await import("../plugins/memory-runtime.js");
  if (isActiveMemoryProviderNative({ cfg: params.cfg, agentId: params.agentId })) {
    if (!params.callerSuppliedLiveness) {
      return { status: "unavailable", error: "caller supplied no request liveness" };
    }
    const memory = await getActiveMemoryProviderCore({
      cfg: params.cfg,
      agentId: params.agentId,
      context: params.context,
    });
    if (!memory.provider) {
      return { status: "unavailable", error: memory.error ?? "no active memory provider" };
    }
    try {
      const { hits } = await memory.provider.search({
        query: params.query,
        maxResults: params.config.maxResults,
        sources: params.config.sources,
      });
      params.context.assertCurrent();
      return { status: "hits", hits: hits.map(toNativeFastContextHit) };
    } finally {
      await memory.provider.close();
      params.context.assertCurrent();
    }
  }

  const memory = await getActiveMemorySearchManagerCore({
    cfg: params.cfg,
    agentId: params.agentId,
  });
  params.context.assertCurrent();
  if (!memory.manager) {
    return {
      status: "unavailable",
      error: memory.error ?? "no active memory manager",
    };
  }
  const rawHits = await memory.manager.search(params.query, {
    maxResults: params.config.maxResults,
    sessionKey: params.sessionKey,
    sources: params.config.sources,
  });
  params.context.assertCurrent();
  const hits = await authorizeActiveMemorySearchHits({
    cfg: params.cfg,
    agentId: params.agentId,
    requesterSessionKey: params.sessionKey,
    sandboxed: false,
    hits: rawHits,
  });
  params.context.assertCurrent();
  return {
    status: "hits",
    hits: hits.map((hit) => ({
      source: hit.source,
      location: `${hit.path}:${hit.startLine}-${hit.endLine}`,
      snippet: hit.snippet,
    })),
  };
}

export async function resolveRealtimeVoiceFastContextConsult(params: {
  cfg: OpenClawConfig;
  agentId: string;
  sessionKey: string;
  config: RealtimeVoiceFastContextConfig;
  args: unknown;
  logger: Logger;
  labels?: Partial<RealtimeVoiceFastContextLabels>;
  liveness?: RealtimeVoiceFastContextLiveness;
}): Promise<RealtimeVoiceFastContextConsultResult> {
  if (!params.config.enabled) {
    return { handled: false };
  }

  const labels = {
    audienceLabel: params.labels?.audienceLabel?.trim() || "person",
    contextName: params.labels?.contextName?.trim() || "OpenClaw memory context",
  };
  const parsed = parseRealtimeVoiceAgentConsultArgs(params.args);
  const query = [parsed.question, parsed.context].filter(Boolean).join("\n\n");
  const lookupLifetime = new AbortController();
  const signal = params.liveness?.signal
    ? AbortSignal.any([params.liveness.signal, lookupLifetime.signal])
    : lookupLifetime.signal;
  const context: MemoryCallerContext = {
    authority: { kind: "session", sessionKey: params.sessionKey, sandboxed: false },
    signal,
    assertCurrent() {
      if (lookupLifetime.signal.aborted) {
        throw new Error("voice context request has ended");
      }
      signal.throwIfAborted();
      params.liveness?.assertCurrent();
    },
  };
  try {
    const timeoutMs = resolveTimerTimeoutMs(params.config.timeoutMs, 1);
    const lookup = await withTimeout(
      lookupFastContext({
        cfg: params.cfg,
        agentId: params.agentId,
        sessionKey: params.sessionKey,
        config: params.config,
        query,
        context,
        callerSuppliedLiveness: params.liveness !== undefined,
      }),
      timeoutMs,
      { createError: () => new Error(`fast context lookup timed out after ${timeoutMs}ms`) },
    );
    context.assertCurrent();
    if (lookup.status === "unavailable") {
      params.logger.debug?.(`[talk] fast context unavailable: ${lookup.error}`);
    } else if (lookup.hits.length > 0) {
      return {
        handled: true,
        result: { text: buildContextText({ query, hits: lookup.hits, labels }) },
      };
    }
  } catch (error) {
    const message = formatErrorMessage(error);
    params.logger.debug?.(`[talk] fast context lookup failed: ${message}`);
  } finally {
    lookupLifetime.abort(new Error("voice context request has ended"));
  }
  return params.config.fallbackToConsult
    ? { handled: false }
    : { handled: true, result: { text: buildMissText(query, labels) } };
}
