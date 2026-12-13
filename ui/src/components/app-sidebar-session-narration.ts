import { sliceUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import type { SessionObserverDigest } from "../../../packages/gateway-protocol/src/schema/sessions.js";
import { extractAssistantPhaseText } from "../../../src/shared/chat-message-content.js";
import { createChangeListeners } from "../../../src/shared/listeners.js";
import type { GatewayEventFrame } from "../api/gateway.ts";
import { stripAssistantMessageText } from "../lib/chat/assistant-message-text.ts";
import { pickFreshestObserverDigest } from "../lib/observer-digest.ts";
import {
  isSessionNarrationEvent,
  isSessionObserverDigest,
} from "../lib/protocol-validators.generated/activity.js";
import {
  createSidebarNarrationSubscriptions,
  type SidebarNarrationSubscriptions,
} from "./app-sidebar-narration-subscriptions.ts";
import { sidebarNarrationPayload, type SidebarToolActivity } from "./app-sidebar-session-types.ts";
import {
  deriveSidebarNarrationLine,
  stripSidebarInternalRuntimeFragment,
} from "./sidebar-narration-line.ts";
import { readSidebarToolActivity } from "./sidebar-tool-activity.ts";

const SIDEBAR_NARRATION_THROTTLE_MS = 2_000;
const SIDEBAR_NARRATION_BUFFER_CHARS = 16_384;

export function createSidebarNarration(subscriptions: SidebarNarrationSubscriptions) {
  const listeners = createChangeListeners();
  const notify = listeners.publish;
  const streams = new Map<
    string,
    {
      // Keep the full stream length even after visibleText trims its bounded buffer.
      consumedLength: number;
      internalDepth: number;
      delimiterTail: string;
      visibleText: string;
    }
  >();
  const runIds = new Map<string, string>();
  const throttles = new Map<
    string,
    {
      lastPublishedAt: number;
      pending: string | null;
      timer: ReturnType<typeof globalThis.setTimeout> | null;
    }
  >();
  let lines = new Map<string, string>();
  let observerDigests = new Map<string, SessionObserverDigest>();
  let tools = new Map<string, SidebarToolActivity>();

  function handleEvent(event: GatewayEventFrame): void {
    const record = sidebarNarrationPayload(event);
    if (!record) {
      return;
    }
    if (event.event === "session.narration") {
      handleNarrationEvent(record);
      return;
    }
    const key = subscriptions.matchingDesiredKey(record.sessionKey, record.agentId);
    if (!key) {
      return;
    }
    if (event.event === "chat") {
      handleChatEvent(record, key);
      return;
    }
    if (event.event === "session.observer") {
      handleObserverEvent(record, key);
      return;
    }
    handleAgentEvent(record, key);
  }

  function handleChatEvent(record: Record<string, unknown>, key: string): void {
    observeRun(key, record.runId);
    if (observerDigests.has(key)) {
      return;
    }
    const immediate =
      record.state === "final" || record.state === "aborted" || record.state === "error";
    const message = record.message as Record<string, unknown> | undefined;
    if (message && typeof message.role === "string" && message.role !== "assistant") {
      return;
    }
    const deltaText = typeof record.deltaText === "string" ? record.deltaText : "";
    const messageText = message
      ? stripAssistantMessageText(message, extractAssistantPhaseText(message) ?? "", "narration")
      : null;
    const consumed = streams.get(key)?.consumedLength ?? 0;
    // A newly subscribed sidebar can join mid-run. Within one run the server's
    // cumulative snapshot grows monotonically, so length arithmetic decides
    // append vs rejoin without storing the raw stream.
    const replacement = record.replace === true;
    if (replacement || messageText !== null) {
      const snapshot = messageText ?? deltaText;
      const appends =
        !replacement &&
        deltaText !== "" &&
        consumed > 0 &&
        snapshot.length - deltaText.length === consumed;
      // An empty replacement still reaches publishText's clearing path.
      publishText(key, {
        streamLength: snapshot.length,
        fragment: appends ? deltaText : snapshot,
        reset: !appends,
        immediate,
      });
      return;
    }
    if (deltaText) {
      if (consumed > 0) {
        publishText(key, {
          streamLength: consumed + deltaText.length,
          fragment: deltaText,
          reset: false,
          immediate,
        });
      }
      // A bare delta cannot align a mid-run join inside an internal-context block.
      // Stay silent until a cumulative snapshot or replacement aligns the stream.
      return;
    }
    if (immediate) {
      const pending = throttles.get(key)?.pending;
      if (pending != null) {
        publishImmediate(key, pending);
      }
    }
  }

  function handleNarrationEvent(payload: unknown): void {
    if (!isSessionNarrationEvent(payload)) {
      return;
    }
    const key = subscriptions.matchingDesiredKey(payload.sessionKey, payload.agentId);
    if (!key) {
      return;
    }
    observeRun(key, payload.runId);
    if (observerDigests.has(key)) {
      return;
    }
    // The Gateway bounds already-sanitized text and owns digest pacing. Retire
    // any full-owner stream and pending tool line before publishing its snapshot.
    streams.delete(key);
    publishImmediate(key, payload.text);
  }

  function publishText(
    key: string,
    update: { streamLength: number; fragment: string; reset: boolean; immediate?: boolean },
  ): void {
    if (update.streamLength <= 0) {
      if (update.reset) {
        // An empty replacement retracts prior content; a stale line must not
        // outlive it (the draft it showed may have been withdrawn).
        clearNarration(key);
      }
      return;
    }
    const stream = streams.get(key) ?? {
      consumedLength: 0,
      internalDepth: 0,
      delimiterTail: "",
      visibleText: "",
    };
    stream.consumedLength = update.streamLength;
    streams.set(key, stream);
    if (update.reset) {
      stream.internalDepth = 0;
      stream.delimiterTail = "";
      stream.visibleText = "";
      // A replacement supersedes anything still queued behind the throttle;
      // otherwise a pre-replacement draft could republish after retraction.
      const throttle = throttles.get(key);
      if (throttle) {
        throttle.pending = null;
      }
    }
    const visibleFragment = stripSidebarInternalRuntimeFragment(stream, update.fragment);
    const nextVisibleText = `${stream.visibleText}${visibleFragment}`;
    if (!nextVisibleText) {
      if (update.reset && lines.has(key)) {
        lines = new Map(lines);
        lines.delete(key);
        notify();
      }
      return;
    }
    stream.visibleText =
      nextVisibleText.length > SIDEBAR_NARRATION_BUFFER_CHARS
        ? sliceUtf16Safe(nextVisibleText, -SIDEBAR_NARRATION_BUFFER_CHARS)
        : nextVisibleText;
    if (update.immediate) {
      publishImmediate(key, stream.visibleText);
    } else {
      publishThrottled(key, stream.visibleText);
    }
  }

  function handleAgentEvent(record: Record<string, unknown>, key: string): void {
    if (record.stream === "lifecycle") {
      observeRun(key, record.runId);
      return;
    }
    const runId = typeof record.runId === "string" ? record.runId.trim() : "";
    const sameRun = runId !== "" && runIds.get(key) === runId;
    const activity = readSidebarToolActivity(
      record.stream,
      record.data,
      !runId || sameRun ? tools.get(key) : undefined,
    );
    if (activity === null) {
      // A visibility change withdraws only the identified call in the current run.
      if (sameRun && tools.has(key)) {
        tools = new Map(tools);
        tools.delete(key);
        notify();
      }
      return;
    }
    if (!activity) {
      return;
    }
    observeRun(key, runId);
    const previous = tools.get(key);
    if (
      previous?.name !== activity.name ||
      previous.itemId !== activity.itemId ||
      previous.toolCallId !== activity.toolCallId ||
      previous.text !== activity.text
    ) {
      tools = new Map(tools).set(key, activity);
      notify();
    }
  }

  function handleObserverEvent(record: Record<string, unknown>, key: string): void {
    const runId = typeof record.runId === "string" ? record.runId.trim() : "";
    if (!runId) {
      return;
    }
    const digest = { ...record, runId };
    if (!isSessionObserverDigest(digest)) {
      return;
    }
    observeRun(key, runId);
    const previous = observerDigests.get(key);
    if (previous && pickFreshestObserverDigest(previous, digest) === previous) {
      return;
    }
    clearNarration(key);
    observerDigests = new Map(observerDigests).set(key, digest);
    notify();
  }

  function observeRun(key: string, runIdValue: unknown): void {
    const runId = typeof runIdValue === "string" ? runIdValue.trim() : "";
    if (!runId) {
      return;
    }
    const previousRunId = runIds.get(key);
    if (previousRunId && previousRunId !== runId) {
      clearLine(key);
    }
    runIds.set(key, runId);
  }

  function publishThrottled(key: string, text: string): void {
    const now = Date.now();
    const throttle = throttles.get(key);
    if (!throttle || now - throttle.lastPublishedAt >= SIDEBAR_NARRATION_THROTTLE_MS) {
      publishImmediate(key, text);
      return;
    }
    throttle.pending = text;
    if (throttle.timer) {
      return;
    }
    throttle.timer = globalThis.setTimeout(
      () => {
        throttle.timer = null;
        const pending = throttle.pending;
        throttle.pending = null;
        if (pending === null || !subscriptions.hasKey(key)) {
          return;
        }
        throttle.lastPublishedAt = Date.now();
        publishActivity(key, pending);
      },
      SIDEBAR_NARRATION_THROTTLE_MS - (now - throttle.lastPublishedAt),
    );
  }

  function publishImmediate(key: string, text: string): void {
    const timer = throttles.get(key)?.timer;
    if (timer) {
      globalThis.clearTimeout(timer);
    }
    throttles.set(key, { lastPublishedAt: Date.now(), pending: null, timer: null });
    publishActivity(key, text);
  }

  function publishActivity(key: string, text: string): void {
    const line = deriveSidebarNarrationLine(text);
    // A full visible buffer that normalizes to nothing retracts the prior line.
    const changed = line ? lines.get(key) !== line : lines.has(key);
    if (!changed) {
      return;
    }
    lines = new Map(lines);
    if (line) {
      lines.set(key, line);
    } else {
      lines.delete(key);
    }
    notify();
  }

  function clearLine(key: string): void {
    clearNarration(key);
    runIds.delete(key);
    if (tools.has(key)) {
      tools = new Map(tools);
      tools.delete(key);
      notify();
    }
    if (observerDigests.has(key)) {
      observerDigests = new Map(observerDigests);
      observerDigests.delete(key);
      notify();
    }
  }

  function clearNarration(key: string): void {
    streams.delete(key);
    const throttle = throttles.get(key);
    if (throttle?.timer) {
      globalThis.clearTimeout(throttle.timer);
    }
    throttles.delete(key);
    if (lines.has(key)) {
      lines = new Map(lines);
      lines.delete(key);
      notify();
    }
  }

  return {
    read: () => ({ lines, observerDigests, tools, runIds }),
    subscribe: listeners.subscribe,
    handleEvent,
    clearLine,
  };
}

export function createStandaloneSidebarNarration() {
  const subscriptions = createSidebarNarrationSubscriptions((key) => {
    narration.clearLine(key);
  });
  const narration = createSidebarNarration(subscriptions);
  return { ...narration, sync: subscriptions.sync, disconnect: subscriptions.disconnect };
}

export type SidebarNarration = ReturnType<typeof createSidebarNarration>;
