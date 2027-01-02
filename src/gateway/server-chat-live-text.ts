import { asOptionalRecord as readRecord } from "@openclaw/normalization-core/record-coerce";
import { Value } from "typebox/value";
import {
  ChatStatusEventSchema,
  projectChatErrorDetail,
  type ChatEvent,
  type ChatStatusEvent,
} from "../../packages/gateway-protocol/src/schema/logs-chat.js";
import { TOOL_CALL_RAW_TOOL_NAME } from "../agents/tool-search-protocol.js";
import type { AgentEventPayload, AgentEventRuntimePayload } from "../infra/agent-events.js";
import { readAutomationDisplayState } from "../infra/agent-run-registry.automation.js";
import { ASSISTANT_DISPLAY_CONTENT_FIELD } from "../shared/assistant-display-content.js";
import { resolvePublicLifecycleErrorNotice } from "../shared/assistant-error-format.js";
import {
  renderProviderErrorWithoutDetails,
  stripProviderErrorDetails,
} from "../shared/provider-run-failure-presentation.js";
import { setSafeTimeout } from "../utils/timer-delay.js";
import { resolveAssistantTextInput } from "./agent-event-assistant-text.js";
import {
  appendChatCanvasBlocks,
  appendChatCanvasBlocksToMessage,
  type ChatCanvasBlock,
  webFetchPreviewDetails,
} from "./chat-display-projection.canvas.js";
import { projectPluginInlineView } from "./chat-display-projection.inline-view.js";
import type { GatewayBroadcastOpts } from "./server-broadcast-types.js";
import type { ChatRunState } from "./server-chat-state.js";

type ChatRunRecord = ReturnType<ChatRunState["getOrCreate"]>;
type LiveTextStream = "chat" | "agent";

type LiveTextDelivery = NonNullable<GatewayBroadcastOpts["liveText"]>;

const CHAT_RETRY_REASONS = new Set<string>(
  ChatStatusEventSchema.properties.retry.properties.reason.anyOf.map((reason) => reason.const),
);

export function projectChatStatusEvent(
  event: Pick<AgentEventPayload, "seq" | "data">,
  identity: { runId: string; sessionKey: string; agentId?: string; spawnedBy?: string | null },
): ChatStatusEvent | undefined {
  if (
    event.data.phase === "retrying" &&
    (event.data.reason === "offline" || event.data.reason === "silent")
  ) {
    return undefined;
  }
  const payload = {
    runId: identity.runId,
    sessionKey: identity.sessionKey,
    ...(identity.agentId ? { agentId: identity.agentId } : {}),
    ...(identity.spawnedBy ? { spawnedBy: identity.spawnedBy } : {}),
    seq: event.seq,
    state: "status" as const,
    ...(event.data.phase === "retrying"
      ? {
          phase: "starting_model",
          ...(CHAT_RETRY_REASONS.has(String(event.data.reason))
            ? {
                retry: {
                  attempt: event.data.attempt,
                  maxAttempts: event.data.maxAttempts,
                  reason: event.data.reason,
                  ...(typeof event.data.retryAt === "number" && Number.isFinite(event.data.retryAt)
                    ? { retryAt: event.data.retryAt }
                    : {}),
                },
              }
            : {}),
        }
      : {
          phase: event.data.phase,
          ...(event.data.phase === "waiting_for_model" ? { waitReason: event.data.reason } : {}),
        }),
  };
  return Value.Check(ChatStatusEventSchema, payload) ? payload : undefined;
}

function chatDeliveryDelta(value: unknown) {
  // SAFETY: the private delivery key binds this callback to the typed chat producer.
  return value as Extract<ChatEvent, { state: "delta" }>;
}

function projectChatWireDelta(value: unknown): ChatEvent {
  const { message: _message, ...payload } = chatDeliveryDelta(value);
  return payload;
}

function projectAssistantWireDelta(value: unknown): AgentEventPayload {
  // SAFETY: only the typed assistant producer supplies this projection; its input stays intact.
  const payload = value as AgentEventPayload;
  const { text: _text, ...data } = payload.data;
  return { ...payload, data };
}

export function liveTextDelivery(
  state: ChatRunState,
  runId: string,
  coalesce?: LiveTextDelivery["coalesce"],
  isCurrent?: () => boolean,
  projection?: LiveTextDelivery["projection"],
): GatewayBroadcastOpts["liveText"] {
  const run = coalesce || projection ? state.getOrCreate(runId) : state.runs.get(runId);
  const group =
    run &&
    (coalesce || projection ? (run.liveTextGroup ??= new AbortController()) : run.liveTextGroup);
  return group
    ? {
        group: group.signal,
        sourceEpoch: run?.liveTextEpoch,
        coalesce,
        projection,
        isCurrent: coalesce || projection ? isCurrent : undefined,
      }
    : undefined;
}

export function chatWireProjection(params: {
  key: string;
  text: string;
  now: number;
  canvasBlocks?: ChatCanvasBlock[];
  replace?: true;
}): LiveTextDelivery["projection"] {
  return {
    key: params.key,
    delta: projectChatWireDelta,
    version: params.canvasBlocks,
    snapshot: params.replace,
    snapshotBytes: (_payload, deltaBytes) =>
      deltaBytes +
      Buffer.byteLength(',"message":') +
      params.text.length * 6 +
      Buffer.byteLength(
        JSON.stringify(
          appendChatCanvasBlocksToMessage(
            { role: "assistant", content: [{ type: "text", text: "" }], timestamp: params.now },
            params.canvasBlocks ?? [],
          ),
        ),
      ),
  };
}

export function projectChatTerminalMessage(params: {
  runId: string;
  text: string;
  displayText?: string;
  timestamp: number;
  canvasBlocks: ChatCanvasBlock[];
  idempotencyKey?: string;
}) {
  const { text, displayText, timestamp, canvasBlocks, runId, idempotencyKey } = params;
  const content = (value: string) =>
    appendChatCanvasBlocks(value ? [{ type: "text" as const, text: value }] : [], canvasBlocks);
  return {
    role: "assistant" as const,
    content: content(text),
    timestamp,
    ...(displayText === undefined
      ? {}
      : { [ASSISTANT_DISPLAY_CONTENT_FIELD]: content(displayText) }),
    ...(idempotencyKey ? { __openclaw: { runId, idempotencyKey } } : {}),
  };
}

export function assistantWireProjection(
  payload: AgentEventPayload,
  sessionKey: string | undefined,
  agentId: string | undefined,
  controlUiVisible: boolean,
): LiveTextDelivery["projection"] {
  const text = payload.data.text;
  if (payload.stream !== "assistant" || typeof text !== "string") {
    return undefined;
  }
  return {
    key: JSON.stringify(["agent", "assistant", sessionKey, agentId, controlUiVisible]),
    version: payload.data.itemId,
    delta: projectAssistantWireDelta,
    text: {
      snapshot: text,
      delta: typeof payload.data.delta === "string" ? payload.data.delta : "",
    },
    snapshot:
      payload.data.replace === true ||
      typeof payload.data.delta !== "string" ||
      payload.data.delta === "" ||
      typeof payload.data.mediaUrl === "string" ||
      (Array.isArray(payload.data.mediaUrls) && payload.data.mediaUrls.length > 0),
    snapshotBytes: (_payload, deltaBytes) =>
      deltaBytes + Buffer.byteLength(',"text":""') + text.length * 6,
  };
}

export function prepareAgentWirePayload(
  event: AgentEventRuntimePayload,
  clientRunId: string,
  state: ChatRunState,
  isCurrent: () => boolean,
  includeProviderDetails = true,
): AgentEventPayload {
  let payload = event.runId === clientRunId ? event : { ...event, runId: clientRunId };
  const phase = event.data.phase;
  if (
    event.stream === "lifecycle" &&
    (phase === "error" || phase === "end" || phase === "finishing")
  ) {
    const observation = readRecord(event.data.errorObservation);
    const notice = resolvePublicLifecycleErrorNotice(event.data);
    if (notice) {
      const facts = projectChatErrorDetail(observation) ?? {};
      if (notice.source !== "provider" || !includeProviderDetails) {
        delete facts.providerErrorMessagePreview;
      }
      const {
        error: _diagnostic,
        providerAuthoredErrorNotice: _noticeSource,
        ...data
      } = payload.data;
      return {
        ...payload,
        data: {
          ...data,
          ...(phase === "finishing"
            ? {}
            : {
                error: includeProviderDetails
                  ? notice.text
                  : stripProviderErrorDetails(notice.text),
              }),
          ...(!includeProviderDetails && typeof data.errorNotice === "string"
            ? { errorNotice: stripProviderErrorDetails(data.errorNotice) }
            : {}),
          errorObservation: facts,
        },
      };
    }
    if (!includeProviderDetails) {
      const data = { ...payload.data };
      const safeNotice =
        typeof data.errorNotice === "string"
          ? stripProviderErrorDetails(data.errorNotice)
          : undefined;
      for (const field of ["error", "errorNotice"] as const) {
        if (typeof data[field] === "string") {
          data[field] = safeNotice ?? renderProviderErrorWithoutDetails(data[field], observation);
        }
      }
      if (observation) {
        const { providerErrorMessagePreview: _, ...facts } = observation;
        data.errorObservation = facts;
      }
      return { ...payload, data };
    }
  }
  if (
    event.stream === "tool" &&
    event.data.phase === "result" &&
    event.data.name === TOOL_CALL_RAW_TOOL_NAME
  ) {
    const result = readRecord(event.data.result);
    const details = readRecord(result?.details);
    if (details) {
      const { tool: _tool, result: _result, ...liveDetails } = details;
      payload = {
        ...payload,
        data: { ...event.data, result: { ...result, details: liveDetails } },
      };
    }
  }
  if (event.stream === "tool" && event.data.phase === "start" && event.data.followsAssistantText) {
    const { followsAssistantText: _, ...data } = event.data;
    const buffer = state.resolveBuffer(clientRunId);
    payload = {
      ...payload,
      data:
        !buffer.suppress && buffer.text
          ? { ...data, textLengthBeforeTool: buffer.text.length }
          : data,
    };
  }
  if (event.stream === "tool" && event.data.phase === "result") {
    const result = readRecord(payload.data.result);
    const inline = !event.data.isError && projectPluginInlineView(result?.details, event.data);
    const details = readRecord(result?.details);
    const preview = details && webFetchPreviewDetails(details);
    if (result && (inline || preview !== details)) {
      payload = {
        ...payload,
        data: {
          ...payload.data,
          result: {
            ...result,
            details: inline ? { ...preview, pluginView: inline } : preview,
          },
        },
      };
    }
  }
  if (event.stream === "item" && event.data.kind === "preamble") {
    payload = {
      ...payload,
      preamble: event.assistantProjection?.replace
        ? { retainedText: event.assistantProjection.text }
        : {},
    };
  }
  if (event.stream === "assistant") {
    const input = resolveAssistantTextInput(event.data);
    if (input) {
      const run = state.getOrCreate(clientRunId);
      const textState = ((run.agentText ??= {}).assistant ??= {});
      const previous = textState.snapshot;
      const text =
        input.text ??
        (input.replace || previous?.itemId !== input.itemId ? "" : (previous?.text ?? "")) +
          (input.delta ?? "");
      textState.snapshot = { text, itemId: input.itemId };
      run.bufferIsCurrent = isCurrent;
      if (input.text === undefined) {
        payload = { ...payload, data: { ...event.data, text } };
      }
    }
  }
  if (
    (event.stream === "tool" || event.stream === "item") &&
    event.data.hideFromChannelProgress === true &&
    readAutomationDisplayState(event.runId) !== "ordinary"
  ) {
    payload = { ...payload, data: { ...payload.data, display: false } };
  }
  return payload;
}

export function mergeAgentTextPayload(previous: unknown, next: unknown): AgentEventPayload {
  // SAFETY: this callback only merges the same typed agent producer and stream/item key.
  const payload = next as AgentEventPayload;
  // SAFETY: the coalescing key prevents mixing agent payloads with other event shapes.
  const prior = previous as AgentEventPayload;
  if (
    payload.stream === "item" &&
    payload.data.kind === "preamble" &&
    payload.preamble?.retainedText === undefined &&
    prior.preamble?.retainedText !== undefined
  ) {
    return { ...payload, preamble: prior.preamble };
  }
  const delta = prior.data.delta;
  const nextDelta = payload.data.delta;
  return payload.stream !== "item" && typeof delta === "string" && typeof nextDelta === "string"
    ? { ...payload, data: { ...payload.data, delta: `${delta}${nextDelta}` } }
    : payload;
}

export function mergeChatTextPayload(previous: unknown, next: unknown): ChatEvent {
  const payload = chatDeliveryDelta(next);
  if (payload.replace) {
    return payload;
  }
  const prior = chatDeliveryDelta(previous);
  return {
    ...payload,
    ...(prior.replace ? { replace: true } : {}),
    deltaText: `${prior.deltaText}${payload.deltaText}`,
  };
}

export function cancelPendingLiveTextFlush(
  run: ChatRunRecord | undefined,
  stream: LiveTextStream,
): void {
  const pending = run?.pendingTextFlushes?.[stream];
  delete run?.openingSlot?.[stream];
  if (!run || !pending) {
    return;
  }
  clearTimeout(pending.timer);
  delete run.pendingTextFlushes?.[stream];
  if (run.pendingTextFlushes && Object.keys(run.pendingTextFlushes).length === 0) {
    delete run.pendingTextFlushes;
  }
}

const LIVE_TEXT_PACING_MS = 75;
const BURST_PACING_MS = 40;
const BURST_CHARS = 192;

export function scheduleLiveTextFlush(
  run: ChatRunRecord,
  stream: LiveTextStream,
  lastSentAt: number,
  growth: { deltaChars: number; textChars: number } | undefined,
  flush: () => void,
): void {
  const pendingFlushes = (run.pendingTextFlushes ??= {});
  const existing = pendingFlushes[stream];
  const pendingChars = (existing?.pendingChars ?? 0) + (growth?.deltaChars ?? 0);
  const dense = growth !== undefined && pendingChars >= BURST_CHARS;
  const openingBurst = dense && growth.textChars - pendingChars < BURST_CHARS;
  const anchor = existing?.lastSentAt ?? lastSentAt;
  const ordinaryAnchor = dense ? Math.max(anchor, run.openingSlot?.[stream] ?? anchor) : anchor;
  const dueAt = openingBurst ? anchor + BURST_PACING_MS : ordinaryAnchor + LIVE_TEXT_PACING_MS;
  if (existing && existing.dueAt === dueAt && existing.openingBurst === openingBurst) {
    existing.pendingChars = pendingChars;
    existing.flush = flush;
    return;
  }
  if (existing) {
    clearTimeout(existing.timer);
  }
  const timer = setSafeTimeout(() => {
    const pending = run.pendingTextFlushes?.[stream];
    if (!pending || pending.timer !== timer) {
      return;
    }
    cancelPendingLiveTextFlush(run, stream);
    pending.flush();
    if (pending.openingBurst) {
      (run.openingSlot ??= {})[stream] = pending.lastSentAt + LIVE_TEXT_PACING_MS;
    }
  }, dueAt - Date.now()).unref();
  pendingFlushes[stream] = { timer, pendingChars, lastSentAt: anchor, dueAt, openingBurst, flush };
}
