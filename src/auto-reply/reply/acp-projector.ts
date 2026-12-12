import type { AcpRuntimeEvent, AcpSessionUpdateTag } from "@openclaw/acp-core/runtime/types";
import {
  normalizeOptionalLowercaseString,
  normalizeOptionalString,
} from "@openclaw/normalization-core/string-coerce";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { buildCodeSpanIndex } from "../../../packages/markdown-core/src/code-spans.js";
import { resolveAcpToolTerminalOutcome } from "../../acp/tool-status.js";
import { EmbeddedBlockChunker } from "../../agents/embedded-agent-block-chunker.js";
import { createVerifiedConversationContextStreamFilter } from "../../agents/embedded-agent-helpers/sanitize-user-facing-text.js";
import { formatToolSummary, resolveToolDisplay } from "../../agents/tool-display.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { prefixSystemMessage } from "../../infra/system-message.js";
import { truncateUtf16WithEllipsis as truncateText } from "../../shared/text-truncate.js";
import { copyReplyPayloadMetadata, setReplyPayloadMetadata } from "../reply-payload.js";
import type { ReplyPayload } from "../types.js";
import { isAcpTagVisible, resolveAcpProjectionSettings } from "./acp-stream-settings.js";
import { createBlockReplyPipeline } from "./block-reply-pipeline.js";
import { resolveEffectiveBlockStreamingConfig } from "./block-streaming.js";
import type { AcpDispatchDeliveryMeta } from "./dispatch-acp-delivery.types.js";
import type { ReplyDispatchKind } from "./reply-dispatcher.types.js";

const ACP_BLOCK_REPLY_TIMEOUT_MS = 15_000;
const ACP_MAX_OUTPUT_CHARS = 24_000;
const ACP_MAX_SESSION_UPDATE_CHARS = 320;
const ACP_LIVE_IDLE_FLUSH_FLOOR_MS = 750;
const ACP_LIVE_IDLE_MIN_CHARS = 80;
const ACP_LIVE_SOFT_FLUSH_CHARS = 220;
const ACP_LIVE_HARD_FLUSH_CHARS = 480;

const HIDDEN_BOUNDARY_TAGS = new Set<AcpSessionUpdateTag>(["tool_call", "tool_call_update"]);

type ToolLifecycleState = {
  started: boolean;
  terminal: boolean;
  lastRenderedHash?: string;
};

type BufferedToolDelivery = {
  payload: ReplyPayload;
  meta?: AcpDispatchDeliveryMeta;
};

export function createAcpReplyProjector(params: {
  cfg: OpenClawConfig;
  shouldSendToolSummaries: () => Promise<boolean>;
  shouldSendFullToolDetails: () => Promise<boolean>;
  deliver: (
    kind: ReplyDispatchKind,
    payload: ReplyPayload,
    meta?: AcpDispatchDeliveryMeta,
  ) => Promise<boolean>;
  getConversationContext?: () => string | undefined;
  onProgress?: () => void;
  provider?: string;
  accountId?: string;
}) {
  const settings = resolveAcpProjectionSettings(params.cfg);
  const isLive = settings.deliveryMode === "live";
  const hiddenBoundarySeparator = isLive ? " " : "\n\n";
  const streaming = resolveEffectiveBlockStreamingConfig({
    cfg: params.cfg,
    provider: params.provider,
    accountId: params.accountId,
    maxChunkChars: 1800,
    coalesceIdleMs: 350,
  });
  let hasAcceptedSourceBlock = false;
  const blockReplyPipeline = createBlockReplyPipeline({
    onBlockReply: async (payload) => {
      // The chunker emits disjoint pieces, not replacement snapshots.
      setReplyPayloadMetadata(payload, {
        streamedSourceBoundary:
          hasAcceptedSourceBlock && payload.text?.startsWith("\n") ? true : undefined,
      });
      const accepted = await params.deliver(
        "block",
        copyReplyPayloadMetadata(payload, { ...payload, textMode: "delta" }),
      );
      hasAcceptedSourceBlock ||= accepted && Boolean(payload.text?.trim());
    },
    timeoutMs: ACP_BLOCK_REPLY_TIMEOUT_MS,
    coalescing: isLive ? undefined : streaming.coalescing,
  });
  const chunker = new EmbeddedBlockChunker(
    isLive ? { ...streaming.chunking, minChars: 1 } : streaming.chunking,
  );
  const filterConversationContext = createVerifiedConversationContextStreamFilter(
    params.getConversationContext,
  );
  const liveIdleFlushMs = Math.max(streaming.coalescing.idleMs, ACP_LIVE_IDLE_FLUSH_FLOOR_MS);

  let emittedOutputChars = 0;
  let truncationNoticeEmitted = false;
  let lastStatusHash: string | undefined;
  let lastToolHash: string | undefined;
  let lastUsageTuple: string | undefined;
  let lastVisibleOutputTail: string | undefined;
  let pendingHiddenBoundary = false;
  let bufferedText = "";
  let bufferedTextStartsAtLineStart = true;
  let liveIdleTimer: NodeJS.Timeout | undefined;
  const pendingToolDeliveries: BufferedToolDelivery[] = [];
  const toolLifecycleById = new Map<string, ToolLifecycleState>();

  const clearLiveIdleTimer = () => {
    clearTimeout(liveIdleTimer);
    liveIdleTimer = undefined;
  };

  const drainChunker = () => {
    chunker.drain({
      force: true,
      emit: (chunk, source) => {
        // Distinct source pieces may contain identical text.
        blockReplyPipeline.enqueue(
          setReplyPayloadMetadata({ text: chunk }, { blockSourceText: source?.sourceText }),
        );
      },
    });
  };

  const flushLiveBuffer = (reason: "idle" | "stream" | "final"): boolean => {
    if (!bufferedText) {
      return false;
    }
    const idleText = reason === "idle" ? bufferedText.trimEnd() : "";
    const endsWithSentence = /[.!?][)"'`]*$/.test(idleText);
    if (
      reason === "idle" &&
      !(
        bufferedText.length >= ACP_LIVE_IDLE_MIN_CHARS ||
        endsWithSentence ||
        bufferedText.includes("\n")
      )
    ) {
      return false;
    }
    let end = bufferedText.length;
    if (reason !== "final") {
      const code = buildCodeSpanIndex(bufferedText, undefined, {
        atLineStart: bufferedTextStartsAtLineStart,
      });
      // Leave unfinished text in the buffer. The chunker can emit a prefix
      // within the channel limit as a single block without splitting it again.
      end = Math.min(
        end - (code.fenceState.pendingLine?.text.length ?? 0),
        streaming.chunking.maxChars,
      );
      const completeIdleSentence =
        endsWithSentence && end === bufferedText.length && !code.isInside(idleText.length - 1);
      if (!completeIdleSentence) {
        while (
          end > 0 &&
          (!/[ \t\n]/.test(bufferedText.charAt(end - 1)) || code.isInside(end - 1))
        ) {
          end--;
        }
      }
    }
    const text = bufferedText.slice(0, end);
    if (reason !== "final" && !text.trim()) {
      return false;
    }
    bufferedText = bufferedText.slice(end);
    bufferedTextStartsAtLineStart = text.endsWith("\n");
    chunker.append(text);
    drainChunker();
    return true;
  };

  const scheduleLiveIdleFlush = () => {
    clearLiveIdleTimer();
    if (!bufferedText) {
      return;
    }
    liveIdleTimer = setTimeout(() => {
      liveIdleTimer = undefined;
      flushLiveBuffer("idle");
    }, liveIdleFlushMs);
  };

  const flush = async (): Promise<void> => {
    if (isLive) {
      clearLiveIdleTimer();
      flushLiveBuffer("final");
      drainChunker();
    } else {
      if (await params.shouldSendToolSummaries()) {
        for (const entry of pendingToolDeliveries.splice(0)) {
          await params.deliver("tool", entry.payload, entry.meta);
        }
      } else {
        pendingToolDeliveries.length = 0;
      }
      if (bufferedText.trim().length > 0) {
        const text = bufferedText;
        bufferedText = "";
        await params.deliver("final", { text });
      }
    }
    await blockReplyPipeline.flush({ force: true });
  };
  const deliverTool = async (text: string, meta?: AcpDispatchDeliveryMeta) => {
    if (!isLive) {
      pendingToolDeliveries.push({ payload: { text }, ...(meta ? { meta } : {}) });
    } else {
      await flush();
      await params.deliver("tool", { text }, meta);
    }
  };

  const emitSystemStatus = async (text: string, opts?: { dedupe?: boolean }) => {
    if (!(await params.shouldSendToolSummaries())) {
      return;
    }
    const bounded = truncateText(text.trim(), ACP_MAX_SESSION_UPDATE_CHARS);
    if (!bounded) {
      return;
    }
    const formatted = prefixSystemMessage(bounded);
    const hash = formatted.trim();
    const shouldDedupe = settings.repeatSuppression && opts?.dedupe !== false;
    if (shouldDedupe && lastStatusHash === hash) {
      return;
    }
    await deliverTool(formatted);
    lastStatusHash = hash;
  };

  const markHiddenToolBoundary = (event: Extract<AcpRuntimeEvent, { type: "tool_call" }>) => {
    if (!event.tag || !HIDDEN_BOUNDARY_TAGS.has(event.tag)) {
      return;
    }
    const isTerminal = resolveAcpToolTerminalOutcome(event.status) !== undefined;
    pendingHiddenBoundary = pendingHiddenBoundary || event.tag === "tool_call" || isTerminal;
  };

  const emitToolSummary = async (event: Extract<AcpRuntimeEvent, { type: "tool_call" }>) => {
    if (!(await params.shouldSendToolSummaries())) {
      markHiddenToolBoundary(event);
      return;
    }
    const shouldSendFullToolDetails = await params.shouldSendFullToolDetails();
    const showDetails =
      shouldSendFullToolDetails || normalizeOptionalLowercaseString(event.kind) !== "execute";
    const title = showDetails ? normalizeOptionalString(event.title) : undefined;
    const toolStatus = normalizeOptionalString(event.status);
    const fallback = showDetails ? normalizeOptionalString(event.text) : undefined;
    const display = resolveToolDisplay({
      name: "tool_call",
      meta:
        [title, toolStatus && `status=${toolStatus}`].filter(Boolean).join(" · ") ||
        fallback ||
        "tool call",
    });
    const renderedToolSummary = formatToolSummary(display);
    const toolSummary = truncateText(renderedToolSummary, ACP_MAX_SESSION_UPDATE_CHARS);
    const hash = renderedToolSummary.trim();
    const toolCallId = normalizeOptionalString(event.toolCallId);
    const status = normalizeOptionalLowercaseString(event.status);
    const isTerminal = resolveAcpToolTerminalOutcome(status) !== undefined;
    const isStart = status === "in_progress" || event.tag === "tool_call";

    if (settings.repeatSuppression) {
      if (toolCallId) {
        const state = toolLifecycleById.get(toolCallId) ?? {
          started: false,
          terminal: false,
        };
        if (
          (isTerminal && state.terminal) ||
          (isStart && state.started) ||
          state.lastRenderedHash === hash
        ) {
          return;
        }
        state.started ||= isStart;
        state.terminal ||= isTerminal;
        state.lastRenderedHash = hash;
        toolLifecycleById.set(toolCallId, state);
      } else if (lastToolHash === hash) {
        return;
      }
    }

    const deliveryMeta: AcpDispatchDeliveryMeta = {
      ...(toolCallId ? { toolCallId } : {}),
      allowEdit: Boolean(toolCallId && event.tag === "tool_call_update"),
    };
    await deliverTool(toolSummary, deliveryMeta);
    if (!isLive) {
      markHiddenToolBoundary(event);
    }
    lastToolHash = hash;
  };

  const emitTruncationNotice = async () => {
    if (truncationNoticeEmitted) {
      return;
    }
    truncationNoticeEmitted = true;
    await emitSystemStatus("output truncated", { dedupe: false });
  };

  // One projector serves one dispatch; terminal settlement belongs to tryDispatchAcpReply.
  const onEvent = async (event: AcpRuntimeEvent): Promise<void> => {
    params.onProgress?.();
    if (event.type === "text_delta") {
      if (event.stream && event.stream !== "output") {
        return;
      }
      if (!isAcpTagVisible(settings, event.tag)) {
        return;
      }
      let text = event.text;
      if (!text) {
        return;
      }
      if (
        pendingHiddenBoundary &&
        lastVisibleOutputTail &&
        !/^\s/.test(text) &&
        (hiddenBoundarySeparator === " "
          ? !/\s$/.test(lastVisibleOutputTail)
          : !lastVisibleOutputTail.endsWith("\n"))
      ) {
        text = `${hiddenBoundarySeparator}${text}`;
      }
      pendingHiddenBoundary = false;
      if (emittedOutputChars >= ACP_MAX_OUTPUT_CHARS) {
        await emitTruncationNotice();
        return;
      }
      const remaining = ACP_MAX_OUTPUT_CHARS - emittedOutputChars;
      const accepted = remaining < text.length ? truncateUtf16Safe(text, remaining) : text;
      if (accepted.length > 0) {
        emittedOutputChars += accepted.length;
        const safeText = filterConversationContext(accepted);
        lastVisibleOutputTail = safeText.slice(-1) || lastVisibleOutputTail;
        bufferedText += safeText;
        if (isLive) {
          if (
            bufferedText.length >= ACP_LIVE_HARD_FLUSH_CHARS ||
            bufferedText.endsWith("\n\n") ||
            /[.!?][)"'`]*\s$/.test(bufferedText) ||
            (bufferedText.length >= ACP_LIVE_SOFT_FLUSH_CHARS && /\s$/.test(bufferedText))
          ) {
            while (flushLiveBuffer("stream") && bufferedText.length >= ACP_LIVE_HARD_FLUSH_CHARS) {
              // A single delta can contain several complete channel-sized blocks.
            }
          }
          scheduleLiveIdleFlush();
        }
      }
      if (accepted.length < text.length) {
        // A split code point can leave the accepted prefix shorter than the remaining budget.
        // Exhaust it after any drop so later deltas cannot skip past omitted text.
        emittedOutputChars = ACP_MAX_OUTPUT_CHARS;
        await emitTruncationNotice();
      }
      return;
    }

    if (event.type === "status") {
      if (!isAcpTagVisible(settings, event.tag)) {
        return;
      }
      if (event.tag === "usage_update" && settings.repeatSuppression) {
        const usageTuple =
          event.used !== undefined && event.size !== undefined
            ? `${event.used}/${event.size}`
            : event.text.trim();
        if (usageTuple === lastUsageTuple) {
          return;
        }
        lastUsageTuple = usageTuple;
      }
      await emitSystemStatus(event.text);
      return;
    }

    if (event.type === "tool_call") {
      if (!isAcpTagVisible(settings, event.tag)) {
        markHiddenToolBoundary(event);
        return;
      }
      await emitToolSummary(event);
    }
  };

  return {
    onEvent,
    flush,
  };
}
