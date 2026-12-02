import { sliceUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { extractAssistantPhaseText } from "../../../src/shared/chat-message-content.js";
import { stripAssistantMessageText } from "../lib/chat/assistant-message-text.ts";
import { createSidebarNarrationState } from "./app-sidebar-narration-state.ts";
import {
  createSidebarNarrationSubscriptions,
  type SidebarNarrationSubscriptions,
} from "./app-sidebar-narration-subscriptions.ts";
import {
  deriveSidebarNarrationLine,
  stripSidebarInternalRuntimeFragment,
} from "./sidebar-narration-line.ts";
import { readSidebarToolActivity } from "./sidebar-tool-activity.ts";

const SIDEBAR_NARRATION_THROTTLE_MS = 2_000;
const SIDEBAR_NARRATION_BUFFER_CHARS = 16_384;

export function createSidebarNarration(
  subscriptions: SidebarNarrationSubscriptions,
  state = createSidebarNarrationState(subscriptions),
) {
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
  const throttles = new Map<
    string,
    {
      lastPublishedAt: number;
      pending: string | null;
      timer: ReturnType<typeof globalThis.setTimeout> | null;
    }
  >();

  function handleChatEvent(record: Record<string, unknown>, key: string): void {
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

  function publishText(
    key: string,
    update: { streamLength: number; fragment: string; reset: boolean; immediate?: boolean },
  ): void {
    if (update.streamLength <= 0) {
      if (update.reset) {
        // An empty replacement retracts prior content; a stale line must not
        // outlive it (the draft it showed may have been withdrawn).
        clearStream(key);
        state.setLine(key, "");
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
      if (update.reset) {
        state.setLine(key, "");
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
    const { tools, runIds } = state.read();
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
        const next = new Map(tools);
        next.delete(key);
        state.setTools(next);
      }
      return;
    }
    if (!activity) {
      return;
    }
    state.observeRun(key, runId);
    const current = state.read().tools;
    const previous = current.get(key);
    if (
      previous?.name !== activity.name ||
      previous.itemId !== activity.itemId ||
      previous.toolCallId !== activity.toolCallId ||
      previous.text !== activity.text
    ) {
      state.setTools(new Map(current).set(key, activity));
    }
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
        state.setLine(key, deriveSidebarNarrationLine(pending));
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
    state.setLine(key, deriveSidebarNarrationLine(text));
  }

  function clearStream(key: string): void {
    streams.delete(key);
    const throttle = throttles.get(key);
    if (throttle?.timer) {
      globalThis.clearTimeout(throttle.timer);
    }
    throttles.delete(key);
  }

  state.attach({
    chat: handleChatEvent,
    agent: handleAgentEvent,
    digest(key, text) {
      streams.delete(key);
      publishImmediate(key, text);
    },
    clearStream,
  });
  return state;
}

export function createStandaloneSidebarNarration() {
  const subscriptions = createSidebarNarrationSubscriptions((key) => {
    narration.clearLine(key);
  });
  const narration = createSidebarNarration(subscriptions);
  return { ...narration, sync: subscriptions.sync, disconnect: subscriptions.disconnect };
}

export type SidebarNarration = ReturnType<typeof createSidebarNarration>;
