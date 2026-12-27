import path from "node:path";
import { buildSessionEntry } from "openclaw/plugin-sdk/memory-core-host-engine-sessions";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/number-runtime";
import {
  listSessionEntriesAsync,
  loadTranscriptEvents,
  resolveStorePath,
  type SessionEntry,
  upsertSessionEntry,
} from "openclaw/plugin-sdk/session-store-runtime";
import { appendSessionTranscriptMessageByIdentity } from "openclaw/plugin-sdk/session-transcript-runtime";
import {
  isRecord,
  normalizeOptionalString as readNonEmptyString,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import {
  createDirectReplyTranscriptSentinelScanner,
  extractGatewayMessageText,
} from "./gateway-log-sentinel.js";
import { resolveQaLiveTurnTimeoutMs } from "./live-timeout.js";
import { hasPendingQaRolloutWait } from "./restart-checkpoint-rollout.js";
import { findSubagentHandoffReply } from "./subagent-handoff-reply.js";
import type {
  QaSkillStatusEntry,
  QaSuiteRuntimeEnv,
  QaSuiteTimeoutEnv,
} from "./suite-runtime-types.js";
import {
  projectQaToolActivity,
  readQaCodeModeSource,
  readQaNestedToolActivity,
} from "./tool-activity.js";

type QaGatewayCallEnv = Pick<
  QaSuiteRuntimeEnv,
  "gateway" | "primaryModel" | "alternateModel" | "providerMode"
> &
  QaSuiteTimeoutEnv;

type QaSessionTranscriptSeedMessage =
  | {
      role: "assistant" | "user";
      text: string;
      timestamp: number;
      toolCalls?: readonly { id: string; name: string }[];
    }
  | { role: "toolResult"; toolCallId: string; toolName: string; text: string; timestamp: number };

type QaSessionTranscriptSeedParams = {
  messages: readonly QaSessionTranscriptSeedMessage[];
  sessionId: string;
  sessionKey: string;
} & ({ mode: "append" } | { mode?: "seed"; label?: string; updatedAt: number });

type QaSessionEntrySeed = {
  agentId: string;
  entry: SessionEntry;
  sessionKey: string;
};

const MAX_COMPACTION_SUMMARIES = 16;
const MAX_SUCCESSFUL_TOOL_CALL_EVENTS = 64;
const SESSION_RESET_RECALL_CUTOFF = Symbol.for("openclaw.memory.sessionResetRecallCutoff");

type QaSessionTranscriptSummary = ReturnType<typeof summarizeSessionTranscriptEvents> & {
  resetRecallCutoffLine?: number;
  probeTextEndLine?: number;
};

type QaSessionTranscriptSummaryOptions = {
  afterEventCursor?: number;
  allowEmpty?: boolean;
  includeCodeModeControl?: boolean;
  codexCheckpoint?: { resumeCursor?: number };
  pendingCodeModeExecNeedle?: string;
  probeText?: string;
};

function readSessionTranscriptEventMessage(event: unknown) {
  return isRecord(event) && isRecord(event.message) ? event.message : undefined;
}

function readOpenClawMeta(message: Record<string, unknown> | undefined) {
  const meta = message?.["__openclaw"];
  return isRecord(meta) ? meta : undefined;
}

function isTurnBoundary(message: Record<string, unknown> | undefined) {
  if (message?.role !== "assistant") {
    return message?.role === "user";
  }
  const stopReason = readNonEmptyString(message.stopReason);
  return (
    stopReason === "error" ||
    stopReason === "aborted" ||
    readOpenClawMeta(message)?.runTerminal === true
  );
}

function summarizeSessionTranscriptEvents(
  events: unknown[],
  eventCursor = events.length,
  pendingCodeModeExecNeedle?: string,
  includeCodeModeControl = false,
) {
  const scanner = createDirectReplyTranscriptSentinelScanner();
  const assistantMirrors: Array<{ identity: string; text: string }> = [];
  const assistantToolCallCounts: Record<string, number> = {};
  const completedToolCallCounts: Record<string, number> = {};
  const compactionSummaries: string[] = [];
  const currentSourceToolDeliveries: Array<{ toolName: string; threadId?: string }> = [];
  const successfulToolCallCounts: Record<string, number> = {};
  const successfulToolCallEvents: Array<{ name: string; timestamp: number; toolCallId: string }> =
    [];
  let lastTurnBoundary = -1;
  let finalText = "";
  let lastAssistantContentTypes: string[] = [];
  let lastAssistantErrorMessage: string | undefined;
  let lastAssistantStopReason: string | undefined;
  let userMessageCount = 0;

  for (const [index, event] of events.entries()) {
    if (isRecord(event) && event.type === "compaction") {
      const summary = readNonEmptyString(event.summary);
      if (summary) {
        if (compactionSummaries.length === MAX_COMPACTION_SUMMARIES) {
          compactionSummaries.shift();
        }
        compactionSummaries.push(summary);
      }
      continue;
    }
    const message = readSessionTranscriptEventMessage(event);
    if (!message) {
      continue;
    }
    if (isTurnBoundary(message)) {
      lastTurnBoundary = index;
    }
    if (message.role === "user") {
      userMessageCount += 1;
      continue;
    }
    const nestedToolResult = readQaNestedToolActivity(message);
    if (message.role === "toolResult" || nestedToolResult) {
      const toolName = nestedToolResult?.toolName ?? readNonEmptyString(message.toolName);
      const details = isRecord(message.details) ? message.details : undefined;
      if (toolName && details?.sourceReplyRoute === "current-source") {
        const receipt = isRecord(details.receipt) ? details.receipt : undefined;
        const threadId = readNonEmptyString(receipt?.threadId);
        currentSourceToolDeliveries.push({
          toolName,
          ...(threadId ? { threadId } : {}),
        });
      }
      continue;
    }
    if (message.role !== "assistant") {
      continue;
    }
    const text = extractGatewayMessageText(message);
    if (text) {
      finalText = text;
    }
    const openClawMeta = readOpenClawMeta(message);
    const mirrorIdentity = readNonEmptyString(openClawMeta?.mirrorIdentity);
    if (mirrorIdentity && text) {
      assistantMirrors.push({ identity: mirrorIdentity, text });
    }
    lastAssistantContentTypes = Array.isArray(message.content)
      ? message.content.flatMap((block) => {
          const type = isRecord(block) ? readNonEmptyString(block.type) : undefined;
          return type ? [type] : [];
        })
      : [];
    lastAssistantErrorMessage = readNonEmptyString(message.errorMessage);
    lastAssistantStopReason = readNonEmptyString(message.stopReason);
    scanner.recordMessage(message);
  }

  const activity = projectQaToolActivity(events);
  const operations = activity.filter(
    (operation) => includeCodeModeControl || operation.kind === "tool",
  );
  for (const operation of operations) {
    const name = operation.toolName;
    assistantToolCallCounts[name] = (assistantToolCallCounts[name] ?? 0) + 1;
    if (operation.completed) {
      completedToolCallCounts[name] = (completedToolCallCounts[name] ?? 0) + 1;
    }
    if (operation.successful) {
      successfulToolCallCounts[name] = (successfulToolCallCounts[name] ?? 0) + 1;
    }
  }
  for (const operation of operations.toSorted(
    (left, right) => (left.resultIndex ?? Infinity) - (right.resultIndex ?? Infinity),
  )) {
    if (!operation.successful || !operation.toolCallId || operation.timestamp === undefined) {
      continue;
    }
    if (successfulToolCallEvents.length === MAX_SUCCESSFUL_TOOL_CALL_EVENTS) {
      successfulToolCallEvents.shift();
    }
    successfulToolCallEvents.push({
      name: operation.toolName,
      timestamp: operation.timestamp,
      toolCallId: operation.toolCallId,
    });
  }

  return {
    ...(assistantMirrors.length > 0 ? { assistantMirrors } : {}),
    assistantToolCallCounts,
    compactionSummaries,
    completedToolCallCounts,
    ...(currentSourceToolDeliveries.length > 0 ? { currentSourceToolDeliveries } : {}),
    eventCursor,
    ...(pendingCodeModeExecNeedle
      ? {
          hasPendingCodeModeWait: activity.some(
            (call) =>
              call.callIndex > lastTurnBoundary &&
              call.hasPendingCodeModeWait &&
              readQaCodeModeSource(call.input)?.includes(pendingCodeModeExecNeedle),
          ),
        }
      : {}),
    userMessageCount,
    successfulToolCallCounts,
    ...(successfulToolCallEvents.length > 0 ? { successfulToolCallEvents } : {}),
    finalText,
    hasDirectReplySelfMessage: scanner.findings().length > 0,
    ...(lastAssistantContentTypes.length > 0 ? { lastAssistantContentTypes } : {}),
    ...(lastAssistantErrorMessage ? { lastAssistantErrorMessage } : {}),
    ...(lastAssistantStopReason ? { lastAssistantStopReason } : {}),
  };
}

async function createSession(env: QaGatewayCallEnv, label: string, key?: string) {
  const created = (await env.gateway.call(
    "sessions.create",
    {
      label,
      ...(key ? { key } : {}),
    },
    {
      timeoutMs: resolveTimeoutMs(
        "plugin.qa-lab.session-create",
        resolveQaLiveTurnTimeoutMs(env, 60_000),
        env.cfg,
      ),
    },
  )) as { key?: string };
  const sessionKey = created.key?.trim();
  if (!sessionKey) {
    throw new Error("sessions.create returned no key");
  }
  return sessionKey;
}

async function readEffectiveTools(env: QaGatewayCallEnv, sessionKey: string) {
  const payload = (await env.gateway.call(
    "tools.effective",
    {
      sessionKey,
    },
    {
      timeoutMs: resolveTimeoutMs(
        "plugin.qa-lab.effective-tools",
        resolveQaLiveTurnTimeoutMs(env, 90_000),
        env.cfg,
      ),
    },
  )) as { groups?: Array<{ tools?: Array<{ id?: string }> }> };
  const ids = new Set<string>();
  for (const group of payload.groups ?? []) {
    for (const tool of group.tools ?? []) {
      if (tool.id?.trim()) {
        ids.add(tool.id.trim());
      }
    }
  }
  return ids;
}

async function readSkillStatus(env: QaGatewayCallEnv, agentId = "qa") {
  const payload = (await env.gateway.call(
    "skills.status",
    {
      agentId,
    },
    {
      timeoutMs: resolveTimeoutMs(
        "plugin.qa-lab.skills-status",
        resolveQaLiveTurnTimeoutMs(env, 45_000),
        env.cfg,
      ),
    },
  )) as { skills?: QaSkillStatusEntry[] };
  return payload.skills ?? [];
}

function qaSessionRuntimeEnv(tempRoot: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    OPENCLAW_STATE_DIR: path.join(tempRoot, "state"),
  };
}

async function seedQaSessionEntries(
  env: { gateway: Pick<QaSuiteRuntimeEnv["gateway"], "tempRoot"> },
  entries: readonly QaSessionEntrySeed[],
): Promise<void> {
  const runtimeEnv = qaSessionRuntimeEnv(env.gateway.tempRoot);
  for (const seed of entries) {
    const agentId = seed.agentId.trim();
    const sessionKey = seed.sessionKey.trim();
    if (!agentId || !sessionKey) {
      throw new Error("seedQaSessionEntries requires agentId and sessionKey");
    }
    await upsertSessionEntry({
      agentId,
      env: runtimeEnv,
      sessionKey,
      storePath: resolveStorePath(undefined, { agentId, env: runtimeEnv }),
      entry: seed.entry,
    });
  }
}

function buildSeedTranscriptMessage(seed: QaSessionTranscriptSeedMessage) {
  if (seed.role === "toolResult") {
    return {
      role: seed.role,
      toolCallId: seed.toolCallId,
      toolName: seed.toolName,
      isError: false,
      timestamp: seed.timestamp,
      content: [{ type: "text" as const, text: seed.text }],
    };
  }
  const toolCalls = seed.role === "assistant" ? (seed.toolCalls ?? []) : [];
  return {
    role: seed.role,
    timestamp: seed.timestamp,
    content: [
      ...(seed.text ? [{ type: "text" as const, text: seed.text }] : []),
      ...toolCalls.map((call) => ({
        type: "toolCall" as const,
        id: call.id,
        name: call.name,
        arguments: {},
      })),
    ],
  };
}

async function seedQaSessionTranscript(
  env: Pick<QaSuiteRuntimeEnv, "gateway">,
  params: QaSessionTranscriptSeedParams,
): Promise<void> {
  const sessionId = params.sessionId.trim();
  const sessionKey = params.sessionKey.trim();
  if (!sessionId || !sessionKey) {
    throw new Error("seedQaSessionTranscript requires sessionId and sessionKey");
  }
  if (params.messages.length === 0) {
    throw new Error("seedQaSessionTranscript requires at least one message");
  }

  const runtimeEnv = qaSessionRuntimeEnv(env.gateway.tempRoot);
  const storePath = resolveStorePath(undefined, {
    agentId: "qa",
    env: runtimeEnv,
  });
  if (params.mode !== "append") {
    const label = params.label?.trim();
    await upsertSessionEntry({
      agentId: "qa",
      env: runtimeEnv,
      sessionKey,
      storePath,
      entry: {
        sessionId,
        updatedAt: params.updatedAt,
        ...(label ? { origin: { label } } : {}),
      },
    });
  }

  for (const seed of params.messages) {
    const appended = await appendSessionTranscriptMessageByIdentity({
      agentId: "qa",
      env: runtimeEnv,
      sessionId,
      sessionKey,
      storePath,
      now: seed.timestamp,
      message: buildSeedTranscriptMessage(seed),
    });
    if (!appended?.appended) {
      throw new Error(`failed to seed QA session transcript for ${sessionKey}`);
    }
  }
}

async function readRawQaSessionStore(
  env: { gateway: Pick<QaSuiteRuntimeEnv["gateway"], "tempRoot"> },
  options: {
    agentId?: string;
  } = {},
): Promise<Record<string, SessionEntry>> {
  const runtimeEnv = qaSessionRuntimeEnv(env.gateway.tempRoot);
  const agentId = readNonEmptyString(options.agentId) ?? "qa";
  const entries = await listSessionEntriesAsync({
    agentId,
    env: runtimeEnv,
    readConsistency: "latest",
  });
  return Object.fromEntries(entries.map(({ sessionKey, entry }) => [sessionKey, entry]));
}

async function readQaSessionTranscriptEvents(
  env: Parameters<typeof readRawQaSessionStore>[0],
  sessionKey: string,
  options: Pick<QaSessionTranscriptSummaryOptions, "afterEventCursor" | "allowEmpty"> = {},
) {
  const normalizedSessionKey = sessionKey.trim();
  if (!normalizedSessionKey) {
    throw new Error("QA transcript reader requires a session key");
  }
  const store = await readRawQaSessionStore(env);
  const entry = store[normalizedSessionKey];
  const sessionId = readNonEmptyString(entry?.sessionId);
  if (!sessionId) {
    if (options.allowEmpty === true) {
      return { normalizedSessionKey, events: [], selectedEvents: [], sessionId: undefined };
    }
    throw new Error(`session transcript entry not found for ${normalizedSessionKey}`);
  }
  const events = await loadTranscriptEvents({
    agentId: "qa",
    env: qaSessionRuntimeEnv(env.gateway.tempRoot),
    sessionId,
    sessionKey: normalizedSessionKey,
  });
  const afterEventCursor = options.afterEventCursor ?? 0;
  if (
    !Number.isSafeInteger(afterEventCursor) ||
    afterEventCursor < 0 ||
    afterEventCursor > events.length
  ) {
    throw new Error(
      `invalid session transcript event cursor ${afterEventCursor} for ${normalizedSessionKey} with ${events.length} event(s)`,
    );
  }
  const selectedEvents = events.slice(afterEventCursor);
  return { normalizedSessionKey, events, selectedEvents, sessionId };
}

export async function hasQaSessionModelOutput(env: QaSuiteRuntimeEnv, sessionKey: string) {
  const transcript = await readQaSessionTranscriptEvents(env, sessionKey).catch(() => null);
  return (
    transcript?.events.some((event) => {
      const message = readSessionTranscriptEventMessage(event);
      if (message?.role !== "assistant") {
        return false;
      }
      const meta = readOpenClawMeta(message);
      return (
        Boolean(readNonEmptyString(message.responseId)) ||
        (message.stopReason === "toolUse" &&
          Array.isArray(message.content) &&
          message.content.some((block) => isRecord(block) && block.type === "toolCall")) ||
        (message.stopReason === "stop" &&
          meta?.mirrorOrigin === "codex-app-server" &&
          /^[^:]+:(?:assistant(?::.+)?|commentary:.+)$/u.test(
            readNonEmptyString(meta.mirrorIdentity) ?? "",
          ) &&
          Boolean(extractGatewayMessageText(message)))
      );
    }) ?? false
  );
}

function describeNativeCheckpointWait(
  events: unknown[],
  needle: string,
  checkpoint: number,
  resumeCursor?: number,
) {
  const user = (event: unknown) => readSessionTranscriptEventMessage(event)?.role === "user";
  const start = checkpoint === 1 ? events.findIndex(user) : (resumeCursor ?? 0) - 1;
  if (start < 0 || !user(events[start])) {
    return "unknown";
  }
  const turn = events.slice(start + 1);
  const end = turn.findIndex(
    (event) =>
      (isRecord(event) && event.type === "compaction") ||
      isTurnBoundary(readSessionTranscriptEventMessage(event)),
  );
  const terminal = readSessionTranscriptEventMessage(turn[end]);
  const activity = projectQaToolActivity(end < 0 ? turn : turn.slice(0, end + 1), {
    traceNativeWait: true,
  });
  const execs = activity.filter(
    (call) =>
      call.kind === "code-mode-control" && readQaCodeModeSource(call.input)?.includes(needle),
  );
  if (execs.some((call) => call.nativeWait === "matched")) {
    return "matched";
  }
  if (execs.some((call) => call.nativeWait === "unconfirmed")) {
    return "unconfirmed";
  }
  const terminalMeta = readOpenClawMeta(terminal);
  return terminal?.role === "assistant" &&
    terminal.stopReason === "stop" &&
    terminalMeta?.runTerminal === true &&
    !terminalMeta.settlementWarning &&
    (execs.length > 0 || activity.some((call) => call.toolName === "qa_restart_wait")) &&
    !activity.some((call) => call.toolName === "wait" && call.kind !== "code-mode-control")
    ? "not-recorded"
    : "unknown";
}

async function waitForRestartCheckpoint(
  env: QaSuiteRuntimeEnv,
  sessionKey: string,
  checkpoint: 1 | 2 | 3,
  probeText: string,
  resumeCursor?: number,
) {
  const needle = `CHECKPOINT-${checkpoint}`;
  try {
    return await env.transport.waitForCondition(
      () =>
        readSessionTranscriptSummary(env, sessionKey, {
          probeText,
          pendingCodeModeExecNeedle: needle,
          codexCheckpoint: env.runtimeId === "codex" ? { resumeCursor } : undefined,
        })
          .then((summary) => (summary.hasPendingCodeModeWait ? summary : undefined))
          .catch(() => undefined),
      resolveTimeoutMs(
        "plugin.qa-lab.restart-checkpoint",
        resolveQaLiveTurnTimeoutMs(env, 180_000),
        env.cfg,
      ),
      env.runtimeId === "codex" ? 1_000 : 50,
    );
  } catch {
    const trace = await readQaSessionTranscriptEvents(env, sessionKey)
      .then(({ events }) => describeNativeCheckpointWait(events, needle, checkpoint, resumeCursor))
      .catch(() => "unknown");
    throw new Error(
      `Pending restart checkpoint not observed; checkpoint=${checkpoint} nativeWait=${trace}`,
    );
  }
}

async function readSessionToolActivity(
  env: Parameters<typeof readRawQaSessionStore>[0],
  sessionKey: string,
  options: Pick<QaSessionTranscriptSummaryOptions, "afterEventCursor" | "allowEmpty"> = {},
) {
  const { selectedEvents } = await readQaSessionTranscriptEvents(env, sessionKey, options);
  return projectQaToolActivity(selectedEvents);
}

async function readSubagentHandoffReply(
  env: Parameters<typeof readQaSessionTranscriptEvents>[0],
  requesterSessionKey: string,
  childSessionKey: string,
  childReply: string,
  visibleMessages: readonly unknown[],
) {
  return findSubagentHandoffReply(visibleMessages, childSessionKey, childReply, async () => {
    const { events } = await readQaSessionTranscriptEvents(env, requesterSessionKey);
    return events;
  });
}

async function readSessionTranscriptSummary(
  env: Pick<QaSuiteRuntimeEnv, "gateway">,
  sessionKey: string,
  options: QaSessionTranscriptSummaryOptions = {},
): Promise<QaSessionTranscriptSummary> {
  const { normalizedSessionKey, events, selectedEvents, sessionId } =
    await readQaSessionTranscriptEvents(env, sessionKey, options);
  const pendingCodeModeExecNeedle = options.pendingCodeModeExecNeedle?.trim();
  if (selectedEvents.length === 0 && options.allowEmpty !== true) {
    throw new Error(`session transcript is empty for ${normalizedSessionKey}`);
  }
  const summary = summarizeSessionTranscriptEvents(
    selectedEvents,
    events.length,
    pendingCodeModeExecNeedle,
    options.includeCodeModeControl,
  );
  if (selectedEvents.length === 0) {
    return summary;
  }
  if (options.codexCheckpoint && pendingCodeModeExecNeedle && !summary.hasPendingCodeModeWait) {
    const boundary = events.findLastIndex((event) =>
      isTurnBoundary(readSessionTranscriptEventMessage(event)),
    );
    const prompt = readSessionTranscriptEventMessage(events[boundary]);
    const meta = readOpenClawMeta(prompt);
    const turnId =
      typeof meta?.mirrorIdentity === "string" &&
      /^([^:]+):prompt$/u.exec(meta.mirrorIdentity)?.[1];
    if (
      (options.codexCheckpoint.resumeCursor === undefined
        ? summary.userMessageCount === 1
        : boundary + 1 === options.codexCheckpoint.resumeCursor) &&
      prompt?.role === "user" &&
      meta?.mirrorOrigin === "codex-app-server" &&
      turnId
    ) {
      for (const event of events.toReversed()) {
        const message = readSessionTranscriptEventMessage(event);
        if (
          readOpenClawMeta(message)?.mirrorOrigin !== "codex-app-server" ||
          typeof message?.idempotencyKey !== "string"
        ) {
          continue;
        }
        const threadId = /^codex-app-server:([0-9a-f-]{36}):/u.exec(message.idempotencyKey)?.[1];
        if (threadId) {
          summary.hasPendingCodeModeWait = await hasPendingQaRolloutWait(
            env.gateway.tempRoot,
            threadId,
            turnId,
            pendingCodeModeExecNeedle,
          );
          break;
        }
      }
    }
  }
  const probeText = options.probeText?.trim();
  let cutoff: unknown;
  if (probeText && sessionId) {
    const runtimeEnv = qaSessionRuntimeEnv(env.gateway.tempRoot);
    const storePath = resolveStorePath(undefined, { agentId: "qa", env: runtimeEnv });
    const transcriptEntry = await buildSessionEntry(
      path.join(env.gateway.tempRoot, "state", "agents", "qa", "sessions", `${sessionId}.jsonl`),
      { agentId: "qa", sessionId, sessionKey: normalizedSessionKey, storePath },
    );
    cutoff = transcriptEntry
      ? (transcriptEntry as unknown as Record<PropertyKey, unknown>)[SESSION_RESET_RECALL_CUTOFF]
      : undefined;
  }
  const probeTextEndLine = probeText
    ? events.findLastIndex((event) => JSON.stringify(event).includes(probeText)) + 1
    : 0;
  return {
    ...summary,
    ...(isRecord(cutoff) && cutoff.state === "valid" && typeof cutoff.cutoffLine === "number"
      ? { resetRecallCutoffLine: cutoff.cutoffLine }
      : {}),
    ...(probeTextEndLine > 0 ? { probeTextEndLine } : {}),
  };
}

export {
  createSession,
  readEffectiveTools,
  readQaSessionTranscriptEvents,
  readRawQaSessionStore,
  readSessionTranscriptSummary,
  readSessionToolActivity,
  readSubagentHandoffReply,
  readSkillStatus,
  seedQaSessionEntries,
  seedQaSessionTranscript,
  waitForRestartCheckpoint,
};
