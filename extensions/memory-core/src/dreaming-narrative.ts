import path from "node:path";
import { getAsyncWorkSignal } from "openclaw/plugin-sdk/concurrency-runtime";
import {
  extractErrorCode,
  formatErrorMessage,
  RequestScopedSubagentRuntimeError,
  readErrorName,
  SUBAGENT_RUNTIME_REQUEST_SCOPE_ERROR_CODE,
} from "openclaw/plugin-sdk/error-runtime";
import { formatMemoryDreamingDay } from "openclaw/plugin-sdk/memory-core-host-status";
import type { PluginRuntime } from "openclaw/plugin-sdk/runtime-store";
import {
  appendNarrativeEntry,
  clampDreamDiaryContextEntry,
  FALLBACK_NARRATIVE,
  hasScheduledDiaryEntry,
} from "./dreaming-dreams-file.js";
import type { NarrativePhaseData, PreparedDreamNarrative } from "./dreaming-phase-types.js";
import type { WorkspaceFileMode } from "./workspace-file-mode.js";

export type DreamingCompletion = Pick<PluginRuntime["subagent"], "complete">;

type Logger = {
  info: (message: string) => void;
  warn: (message: string) => void;
  error: (message: string) => void;
};

const NARRATIVE_SYSTEM_PROMPT = [
  "You are keeping a dream diary. Write a single entry in first person.",
  "",
  "Voice & tone:",
  "- You are a curious, gentle, slightly whimsical mind reflecting on the day.",
  "- Write like a poet who happens to be a programmer — sensory, warm, occasionally funny.",
  "- Mix the technical and the tender: code and constellations, APIs and afternoon light.",
  "- Let the fragments surprise you into unexpected connections and small epiphanies.",
  "",
  "What you might include (vary each entry, never all at once):",
  "- A tiny poem or haiku woven naturally into the prose",
  "- A small sketch described in words — a doodle in the margin of the diary",
  "- A quiet rumination or philosophical aside",
  "- Sensory details: the hum of a server, the color of a sunset in hex, rain on a window",
  "- Gentle humor or playful wordplay",
  "- An observation that connects two distant memories in an unexpected way",
  "",
  "Rules:",
  "- Draw from the memory fragments provided — weave them into the entry.",
  '- Never say "I\'m dreaming", "in my dream", "as I dream", or any meta-commentary about dreaming.',
  '- Never mention "AI", "agent", "LLM", "model", "language model", or any technical self-reference.',
  "- Do NOT use markdown headers, bullet points, or any formatting — just flowing prose.",
  "- Keep it between 80-180 words. Quality over quantity.",
  "- Output ONLY the diary entry. No preamble, no sign-off, no commentary.",
].join("\n");

const RECENT_DIARY_CONTEXT_LIMIT = 3;
function isRequestScopedSubagentRuntimeError(err: unknown): boolean {
  return (
    err instanceof RequestScopedSubagentRuntimeError ||
    (err instanceof Error &&
      err.name === "RequestScopedSubagentRuntimeError" &&
      extractErrorCode(err) === SUBAGENT_RUNTIME_REQUEST_SCOPE_ERROR_CODE)
  );
}

function formatFallbackWriteFailure(err: unknown): string {
  const code = extractErrorCode(err);
  const name = readErrorName(err);
  return (
    [code && `code=${code}`, name && `name=${name}`].filter(Boolean).join(" ") || "unknown error"
  );
}

async function appendFallbackNarrativeEntry(params: {
  workspaceDir: string;
  workspaceFileMode?: WorkspaceFileMode;
  data: NarrativePhaseData;
  nowMs: number;
  timezone?: string;
  logger: Logger;
  reason: string;
  scheduledDay?: string;
  signal?: AbortSignal;
}): Promise<"completed" | "skipped" | "degraded"> {
  try {
    const written = await appendNarrativeEntry({
      workspaceDir: params.workspaceDir,
      workspaceFileMode: params.workspaceFileMode,
      // Raw snippets and promotions are pre-processing memory staging fragments.
      // Keep fallback diary text generic so DREAMS.md never leaks staging content.
      narrative: FALLBACK_NARRATIVE,
      scheduledDay: params.scheduledDay,
      signal: params.signal,
      nowMs: params.nowMs,
      timezone: params.timezone,
    });
    if (!written) {
      return "skipped";
    }
    params.logger.info(
      `memory-core: narrative generation used fallback for ${params.data.phase} phase because ${params.reason}.`,
    );
    return "completed";
  } catch (fallbackErr) {
    params.logger.warn(
      `memory-core: narrative fallback failed for ${params.data.phase} phase (${formatFallbackWriteFailure(fallbackErr)})`,
    );
    return "degraded";
  }
}

function isConfiguredModelUnavailableNarrativeError(error: unknown): boolean {
  const errors: Error[] = [];
  for (
    let current = error;
    current instanceof Error && !errors.includes(current);
    current = current.cause
  ) {
    errors.push(current);
  }
  // Runtime wrappers retain provider causes, but denied authority never authorizes
  // a retry through the default model even if a nested cause names a missing model.
  if (errors.some((entry) => extractErrorCode(entry) === "LLM_COMPLETION_NOT_AUTHORIZED")) {
    return false;
  }
  return errors.some((entry) => isModelUnavailableMessage(entry.message));
}

function isModelUnavailableMessage(message: string): boolean {
  return (
    [
      /requested model may be(?: temporarily)? unavailable/i,
      /model unavailable/i,
      /no endpoints found for/i,
      /unknown model/i,
      /model(?:[_\-\s])?not(?:[_\-\s])?found/i,
      /not_found_error/i,
      /models\/[^\s]+ is not found/i,
      /unsupported model/i,
      /is not a valid model id/i,
    ].some((pattern) => pattern.test(message)) ||
    (/\b404\b/.test(message) && /not(?:[_\-\s])?found/i.test(message)) ||
    (/model/i.test(message) && /does not exist/i.test(message))
  );
}

function buildNarrativePrompt(data: NarrativePhaseData): string {
  const lines = [
    "Write a dream diary entry from these memory fragments:\n",
    ...data.snippets.slice(0, 12).map((snippet) => `- ${snippet}`),
  ];
  for (const [heading, entries, limit] of [
    ["\nRecurring themes:", data.themes, 6],
    ["\nMemories that crystallized into something lasting:", data.promotions, 5],
  ] as const) {
    if (entries?.length) {
      lines.push(heading, ...entries.slice(0, limit).map((entry) => `- ${entry}`));
    }
  }

  const currentDate = data.currentDate?.trim();
  const recentDiaryEntries = (data.recentDiaryEntries ?? [])
    .map(clampDreamDiaryContextEntry)
    .filter((entry) => entry.length > 0)
    .slice(0, RECENT_DIARY_CONTEXT_LIMIT);
  if (currentDate || recentDiaryEntries.length > 0) {
    lines.push("\nDiary continuity context:");
    if (currentDate) {
      lines.push(`- Current sweep: ${currentDate}`);
    }
    if (recentDiaryEntries.length > 0) {
      lines.push("- Recent diary entries already written:");
      for (const entry of recentDiaryEntries) {
        lines.push(`  - ${entry}`);
      }
    }
    lines.push(
      "- Prefer a fresh angle; do not replay the same first-day framing unless newer fragments change it.",
    );
  }

  return lines.join("\n");
}

export type DreamNarrativeRequest = PreparedDreamNarrative & {
  /** Agent whose configured model and credentials own the completion. */
  agentId: string;
  timeoutMs: number;
  subagent: DreamingCompletion;
  workspaceDir: string;
  workspaceFileMode?: WorkspaceFileMode;
  nowMs?: number;
  logger: Logger;
  runInBackground?: <T>(run: () => Promise<T>) => Promise<T>;
};

export type DreamNarrativeOutcome = {
  status: "completed" | "pending" | "skipped" | "degraded";
};

async function generateAndAppendDreamNarrative(
  params: DreamNarrativeRequest & { signal?: AbortSignal; scheduledDay?: string; nowMs: number },
): Promise<DreamNarrativeOutcome> {
  const { nowMs, signal } = params;
  const fallback = async (reason: string): Promise<DreamNarrativeOutcome> => ({
    status:
      (await appendFallbackNarrativeEntry({ ...params, reason })) === "skipped"
        ? "skipped"
        : "degraded",
  });
  try {
    // The writer checks again under the workspace lock if another sweep publishes during inference.
    if (
      params.scheduledDay &&
      (await hasScheduledDiaryEntry(params.workspaceDir, params.scheduledDay))
    ) {
      return { status: "skipped" };
    }
    const message = buildNarrativePrompt(params.data);
    const attemptModels = params.model ? [params.model, undefined] : [undefined];
    let narrative = "";
    for (const model of attemptModels) {
      try {
        signal?.throwIfAborted();
        const result = await params.subagent.complete({
          agentId: params.agentId,
          message,
          extraSystemPrompt: NARRATIVE_SYSTEM_PROMPT,
          ...(model ? { model } : {}),
          timeoutMs: params.timeoutMs,
          signal,
        });
        signal?.throwIfAborted();
        narrative = result.text.trim();
        break;
      } catch (error) {
        if (signal?.aborted || !model || !isConfiguredModelUnavailableNarrativeError(error)) {
          throw error;
        }
        params.logger.warn(
          `memory-core: narrative generation could not use configured model "${model}" for ${params.data.phase} phase; retrying with the agent default (${formatErrorMessage(error)}).`,
        );
      }
    }
    if (!narrative) {
      params.logger.warn(
        `memory-core: narrative generation produced no text for ${params.data.phase} phase; writing fallback diary entry.`,
      );
      return await fallback("the narrative run produced no text");
    }
    const dreamsPath = await appendNarrativeEntry({
      workspaceDir: params.workspaceDir,
      workspaceFileMode: params.workspaceFileMode,
      narrative,
      scheduledDay: params.scheduledDay,
      signal,
      nowMs,
      timezone: params.timezone,
      sourceEntryKeys: params.data.sourceEntryKeys,
      recentDiaryEntries: params.data.recentDiaryEntries,
    });
    if (dreamsPath === undefined) {
      params.logger.info(
        `memory-core: narrative publication skipped for ${params.data.phase} phase (already recorded, cancelled, or stale inputs).`,
      );
      return { status: "skipped" };
    }
    params.logger.info(
      `memory-core: dream diary entry written for ${params.data.phase} phase [workspace=${params.workspaceDir}].`,
    );
  } catch (error) {
    if (signal?.aborted) {
      return { status: "skipped" };
    }
    const requestScoped = isRequestScopedSubagentRuntimeError(error);
    if (!requestScoped) {
      params.logger.warn(
        `memory-core: narrative generation failed for ${params.data.phase} phase: ${formatErrorMessage(error)}`,
      );
    }
    return await fallback(
      requestScoped
        ? "subagent runtime is request-scoped"
        : `the narrative run failed (${formatErrorMessage(error)})`,
    );
  }
  return { status: "completed" };
}

// Each registered dreaming service has its own background dispatcher and pending completions.
const pendingSweeps = new WeakMap<
  NonNullable<DreamNarrativeRequest["runInBackground"]>,
  Map<string, AbortController>
>();

/**
 * Cron sweeps return before inference, but their service retains completion and
 * publication until settlement. Heartbeat callers await the same work.
 */
export async function runDreamNarrative(
  params: Omit<DreamNarrativeRequest, "agentId" | "subagent"> & {
    agentId?: string;
    subagent?: DreamingCompletion;
  },
): Promise<DreamNarrativeOutcome> {
  const { agentId, subagent, runInBackground, ...rest } = params;
  // Nothing to narrate is a no-op on every path; checking ownership first would let an
  // ownerless empty sweep append a diary entry for material that never existed.
  if (rest.data.snippets.length === 0 && !rest.data.promotions?.length) {
    return { status: "skipped" };
  }
  // Model and credential selection requires the workspace's owning agent.
  // Write the local diary fallback instead of skipping the entry without a trace, and
  // keep it on the same dispatch so a detached cron sweep never awaits a diary write.
  const nowMs =
    typeof rest.nowMs === "number" && Number.isFinite(rest.nowMs) ? rest.nowMs : Date.now();
  const job = async (
    scheduledDay?: string,
    retrySignal?: AbortSignal,
  ): Promise<DreamNarrativeOutcome> => {
    // Look up the owner after dispatch: normal cron return must not cancel detached work.
    const owner = getAsyncWorkSignal();
    const signal =
      retrySignal && owner ? AbortSignal.any([retrySignal, owner]) : (retrySignal ?? owner);
    if (signal?.aborted) {
      return { status: "skipped" };
    }
    const request = { ...rest, nowMs, scheduledDay, signal };
    if (agentId && subagent) {
      return await generateAndAppendDreamNarrative({ ...request, agentId, subagent });
    }
    return {
      status: await appendFallbackNarrativeEntry({
        ...request,
        reason: subagent
          ? "the dreaming sweep has no owning agent id"
          : "subagent runtime is unavailable",
      }),
    };
  };
  if (runInBackground) {
    void runInBackground(async () => {
      const scheduledDay = formatMemoryDreamingDay(nowMs, rest.timezone);
      const pending = pendingSweeps.get(runInBackground) ?? new Map<string, AbortController>();
      pendingSweeps.set(runInBackground, pending);
      const key = JSON.stringify([path.resolve(rest.workspaceDir), scheduledDay]);
      pending.get(key)?.abort();
      const current = new AbortController();
      pending.set(key, current);
      try {
        return await job(scheduledDay, current.signal);
      } finally {
        if (pending.get(key) === current) {
          pending.delete(key);
        }
      }
    }).catch((error: unknown) => {
      rest.logger.warn(
        `memory-core: detached dreaming narrative failed for ${rest.data.phase} phase: ${formatErrorMessage(error)}`,
      );
    });
    return { status: "pending" };
  }
  return await job();
}
