import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import { resolveIntegerOption, resolveTimerTimeoutMs } from "openclaw/plugin-sdk/number-runtime";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/time-runtime";
import { QaSuiteInfraError } from "./errors.js";
import { extractGatewayMessageText } from "./gateway-log-sentinel.js";
import { resolveQaLiveTurnTimeoutMs } from "./live-timeout.js";
import { runQaCli } from "./qa-cli-process.js";
import { readSessionTranscriptSummary } from "./suite-runtime-agent-session.js";
import { waitForGatewayHealthy, waitForTransportReady } from "./suite-runtime-gateway.js";
import type { QaSuiteRuntimeEnv, QaSuiteTimeoutEnv } from "./suite-runtime-types.js";
import { resolveQaGatewayTimeoutWithGraceMs } from "./timer-timeouts.js";

type QaMemorySearchResult = {
  results?: Array<{ snippet?: string; text?: string; path?: string }>;
};

type QaCronJob = {
  delivery?: { mode?: string };
  description?: string;
  id?: string;
  name?: string;
  payload?: { kind?: string; message?: string; text?: string; lightContext?: boolean };
  sessionTarget?: string;
  state?: { nextRunAtMs?: number };
};

type QaChatHistoryResponse = {
  messages?: unknown[];
};

type QaAgentTerminalReply =
  | { disposition: "visible"; text: string }
  | { disposition: "silent" }
  | { disposition: "empty" };

type QaAgentWaitResult = {
  status?: string;
  error?: string;
  stopReason?: string;
  terminalDelivery?: {
    status: "sent" | "suppressed" | "partial_failed" | "failed";
    resultCount: number;
  };
  terminalReceipt?: Record<string, unknown>;
  terminalReply?: QaAgentTerminalReply;
};

const QA_HISTORY_RETRY_DEFAULT_MS = 250;
const QA_HISTORY_RETRY_MIN_MS = 100;
const QA_HISTORY_RETRY_MAX_MS = 5_000;
const QA_TRANSCRIPT_EVIDENCE_POLL_MS = 50;

async function startAgentRun(
  env: Pick<QaSuiteRuntimeEnv, "gateway" | "transport"> & QaSuiteTimeoutEnv,
  params: {
    sessionKey: string;
    message: string;
    to?: string;
    threadId?: string;
    provider?: string;
    model?: string;
    taskTracking?: boolean;
    timeoutMs?: number;
    attachments?: Array<{
      mimeType: string;
      fileName: string;
      content: string;
    }>;
  },
) {
  const target = params.to ?? "dm:qa-operator";
  const delivery = env.transport.buildAgentDelivery({
    target,
    ...(params.threadId ? { threadId: params.threadId } : {}),
  });
  const taskTracking = params.taskTracking !== false;
  const started = (await env.gateway.call(
    taskTracking ? "agent" : "chat.send",
    {
      idempotencyKey: randomUUID(),
      sessionKey: params.sessionKey,
      message: params.message,
      deliver: true,
      ...(taskTracking
        ? {
            agentId: "qa",
            channel: delivery.channel,
            to: delivery.to ?? target,
            replyChannel: delivery.replyChannel,
            replyTo: delivery.replyTo,
            ...((delivery.threadId ?? params.threadId)
              ? { threadId: delivery.threadId ?? params.threadId }
              : {}),
            ...(params.provider ? { provider: params.provider } : {}),
            ...(params.model ? { model: params.model } : {}),
            ...(params.attachments ? { attachments: params.attachments } : {}),
          }
        : {
            originatingChannel: delivery.replyChannel,
            originatingTo: delivery.replyTo,
            originatingThreadId: delivery.threadId ?? params.threadId,
          }),
    },
    {
      timeoutMs: params.timeoutMs ?? resolveTimeoutMs("plugin.qa-lab.agent-start", 30_000, env.cfg),
    },
  )) as { runId?: string; status?: string };
  if (!started.runId) {
    throw new Error(
      `${taskTracking ? "agent call" : "chat.send"} did not return a runId: ${JSON.stringify(started)}`,
    );
  }
  return started;
}

async function waitForAgentRun(
  env: Pick<QaSuiteRuntimeEnv, "gateway"> & QaSuiteTimeoutEnv,
  runId: string,
  timeoutMs?: number,
) {
  const waitTimeoutMs = resolveTimerTimeoutMs(
    timeoutMs,
    resolveTimeoutMs("plugin.qa-lab.agent-wait", 30_000, env.cfg),
  );
  try {
    return (await env.gateway.call(
      "agent.wait",
      {
        runId,
        timeoutMs: waitTimeoutMs,
      },
      {
        timeoutMs: resolveQaGatewayTimeoutWithGraceMs(waitTimeoutMs, env.cfg),
      },
    )) as QaAgentWaitResult;
  } catch (error) {
    throw new QaSuiteInfraError(
      "agent_wait_failed",
      `agent.wait failed: ${formatErrorMessage(error)}`,
      { cause: error },
    );
  }
}

function isSuccessfulAgentWaitResult(waited: QaAgentWaitResult) {
  if (waited.status === "ok" || waited.status === "completed" || waited.status === "succeeded") {
    return true;
  }
  return waited.status === "error" && waited.error?.trim().toLowerCase() === "completed";
}

function readLatestAssistantTextFromHistory(history: QaChatHistoryResponse | undefined) {
  for (const message of (history?.messages ?? []).toReversed()) {
    if (!isRecord(message) || message.role !== "assistant") {
      continue;
    }
    const text = extractGatewayMessageText(message);
    if (text) {
      return text;
    }
  }
  return undefined;
}

function resolveRetryableHistoryDelayMs(error: unknown) {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && isRecord(current); depth += 1) {
    const code = current.gatewayCode ?? current.code;
    if (code === "UNAVAILABLE" && current.retryable === true) {
      const details = isRecord(current.details) ? current.details : undefined;
      if (
        details?.method === "chat.history" ||
        (details?.method === undefined && details?.code === "agent-database-inspection-pending")
      ) {
        return resolveIntegerOption(current.retryAfterMs, QA_HISTORY_RETRY_DEFAULT_MS, {
          min: QA_HISTORY_RETRY_MIN_MS,
          max: QA_HISTORY_RETRY_MAX_MS,
        });
      }
    }
    current = current.cause;
  }
  return null;
}

async function waitForAgentHistory<T>(
  env: Pick<QaSuiteRuntimeEnv, "gateway"> & QaSuiteTimeoutEnv,
  sessionKey: string,
  select: (history: QaChatHistoryResponse) => T | undefined | Promise<T | undefined>,
  timeoutMs = resolveTimeoutMs("plugin.qa-lab.agent-history", 30_000, env.cfg),
  intervalMs = 250,
  options = {
    limit: 100,
    requestTimeoutMs: resolveTimeoutMs("plugin.qa-lab.agent-history-request", 30_000, env.cfg),
  },
) {
  const startedAt = Date.now();
  let lastRetryableHistoryError: unknown;
  while (Date.now() - startedAt < timeoutMs) {
    let delayMs = intervalMs;
    let history: QaChatHistoryResponse | undefined;
    try {
      history = (await env.gateway.call(
        "chat.history",
        { sessionKey, limit: options.limit },
        { timeoutMs: options.requestTimeoutMs, deadlineMs: startedAt + timeoutMs },
      )) as QaChatHistoryResponse;
      lastRetryableHistoryError = undefined;
    } catch (error) {
      const retryDelayMs = resolveRetryableHistoryDelayMs(error);
      if (retryDelayMs === null) {
        throw error;
      }
      lastRetryableHistoryError = error;
      delayMs = retryDelayMs;
    }
    if (history) {
      const selected = await select(history);
      if (selected !== undefined) {
        return selected;
      }
    }
    const remainingMs = timeoutMs - (Date.now() - startedAt);
    if (remainingMs <= 0) {
      break;
    }
    await sleep(Math.min(delayMs, remainingMs));
  }
  const message = `timed out after ${timeoutMs}ms`;
  throw lastRetryableHistoryError === undefined
    ? new Error(message)
    : new Error(message, { cause: lastRetryableHistoryError });
}

async function waitForAgentHistoryReply(
  env: Pick<QaSuiteRuntimeEnv, "gateway"> & QaSuiteTimeoutEnv,
  sessionKey: string,
  predicate: (text: string) => boolean | Promise<boolean>,
  timeoutMs?: number,
  intervalMs = 250,
) {
  return waitForAgentHistory(
    env,
    sessionKey,
    async (history) => {
      const text = readLatestAssistantTextFromHistory(history);
      return text && (await predicate(text)) ? { text } : undefined;
    },
    timeoutMs,
    intervalMs,
    {
      limit: 12,
      requestTimeoutMs: resolveTimeoutMs(
        "plugin.qa-lab.agent-history-reply-request",
        10_000,
        env.cfg,
      ),
    },
  );
}

async function listCronJobs(env: Pick<QaSuiteRuntimeEnv, "gateway"> & QaSuiteTimeoutEnv) {
  const payload = (await env.gateway.call(
    "cron.list",
    {
      includeDisabled: true,
      limit: 200,
      sortBy: "name",
      sortDir: "asc",
    },
    { timeoutMs: resolveTimeoutMs("plugin.qa-lab.cron-list", 30_000, env.cfg) },
  )) as {
    jobs?: QaCronJob[];
  };
  return payload.jobs ?? [];
}

async function waitForMemorySearchMatch(params: {
  search: (remainingMs: number) => Promise<QaMemorySearchResult>;
  expectedNeedle: string;
  timeoutMs: number;
}) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < params.timeoutMs) {
    const result = await params.search(Math.max(1, startedAt + params.timeoutMs - Date.now()));
    const haystack = JSON.stringify(result.results ?? []);
    if (haystack.includes(params.expectedNeedle)) {
      return result;
    }
    const remainingMs = startedAt + params.timeoutMs - Date.now();
    if (remainingMs > 0) {
      await sleep(Math.min(500, remainingMs));
    }
  }
  throw new Error(`memory index missing expected fact after reindex: ${params.expectedNeedle}`);
}

async function forceMemoryIndex(params: {
  env: Pick<
    QaSuiteRuntimeEnv,
    "gateway" | "transport" | "primaryModel" | "alternateModel" | "providerMode" | "repoRoot"
  > &
    QaSuiteTimeoutEnv;
  query: string;
  expectedNeedle: string;
}) {
  if (!params.env.gateway.restartAfterStateMutation) {
    throw new Error("qa gateway cannot stop for offline memory indexing");
  }
  await params.env.gateway.restartAfterStateMutation(async () => {
    await runQaCli(params.env, ["memory", "index", "--agent", "qa", "--force"], {
      timeoutMs: resolveTimeoutMs(
        "plugin.qa-lab.memory-index",
        resolveQaLiveTurnTimeoutMs(params.env, 60_000),
        params.env.cfg,
      ),
    });
  });
  await waitForGatewayHealthy(
    params.env,
    resolveTimeoutMs("plugin.qa-lab.gateway-ready", 60_000, params.env.cfg),
  );
  await waitForTransportReady(
    params.env,
    resolveTimeoutMs("plugin.qa-lab.transport-ready", 60_000, params.env.cfg),
  );
  return await waitForMemorySearchMatch({
    expectedNeedle: params.expectedNeedle,
    timeoutMs: resolveTimeoutMs(
      "plugin.qa-lab.memory-search-match",
      resolveQaLiveTurnTimeoutMs(params.env, 20_000),
      params.env.cfg,
    ),
    search: async (remainingMs) =>
      (await runQaCli(
        params.env,
        ["memory", "search", "--agent", "qa", "--json", "--query", params.query],
        {
          timeoutMs: Math.min(
            remainingMs,
            resolveTimeoutMs(
              "plugin.qa-lab.memory-search-cli",
              resolveQaLiveTurnTimeoutMs(params.env, 60_000),
              params.env.cfg,
            ),
          ),
          json: true,
        },
      )) as QaMemorySearchResult,
  });
}

async function waitForPersistedTranscriptToolEvidence(
  env: Pick<QaSuiteRuntimeEnv, "gateway"> & QaSuiteTimeoutEnv,
  params: {
    sessionKey: string;
    toolName: string;
    requireSuccessfulResult: boolean;
    timeoutMs: number;
  },
) {
  const startedAt = Date.now();
  let lastError: unknown;
  while (Date.now() - startedAt < params.timeoutMs) {
    try {
      const summary = await readSessionTranscriptSummary(env, params.sessionKey, {
        allowEmpty: true,
      });
      const completedCount = summary.completedToolCallCounts[params.toolName] ?? 0;
      const successfulCount = summary.successfulToolCallCounts[params.toolName] ?? 0;
      if (completedCount > 0 && (!params.requireSuccessfulResult || successfulCount > 0)) {
        return;
      }
      lastError = undefined;
    } catch (error) {
      lastError = error;
    }
    const remainingMs = params.timeoutMs - (Date.now() - startedAt);
    if (remainingMs <= 0) {
      break;
    }
    await sleep(Math.min(QA_TRANSCRIPT_EVIDENCE_POLL_MS, remainingMs));
  }
  throw new Error(
    `timed out after ${params.timeoutMs}ms waiting for persisted ${params.toolName} transcript evidence`,
    lastError === undefined ? undefined : { cause: lastError },
  );
}

async function runAgentPrompt(
  env: Pick<QaSuiteRuntimeEnv, "gateway" | "transport"> & QaSuiteTimeoutEnv,
  params: Parameters<typeof startAgentRun>[1] & {
    transcriptToolName?: string;
    requireSuccessfulTranscriptToolResult?: boolean;
  },
) {
  const started = await startAgentRun(env, params);
  const waited = await waitForAgentRun(env, started.runId!, params.timeoutMs);
  if (!isSuccessfulAgentWaitResult(waited)) {
    throw new Error(
      `agent.wait returned ${waited.status ?? "unknown"}: ${waited.error ?? "no error"}`,
    );
  }
  if (params.transcriptToolName) {
    await waitForPersistedTranscriptToolEvidence(env, {
      sessionKey: params.sessionKey,
      toolName: params.transcriptToolName,
      requireSuccessfulResult: params.requireSuccessfulTranscriptToolResult === true,
      timeoutMs: resolveTimerTimeoutMs(
        params.timeoutMs,
        resolveTimeoutMs("plugin.qa-lab.transcript-tool-evidence", 30_000, env.cfg),
      ),
    });
  }
  return {
    started,
    waited,
  };
}

export {
  forceMemoryIndex,
  listCronJobs,
  runAgentPrompt,
  startAgentRun,
  waitForAgentHistory,
  waitForAgentHistoryReply,
  waitForAgentRun,
};
