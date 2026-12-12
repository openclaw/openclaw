/**
 * Dispatches serialized embedded-agent subscription events to specific handlers.
 */
import { isPromiseLike } from "@openclaw/normalization-core/promise-like";
import {
  type AgentAssistantSourceReceipt,
  bindAgentAssistantSource,
} from "../infra/agent-events.js";
import { resolveAssistantReplySource } from "./embedded-agent-reply-source.js";
import {
  handleAgentEnd,
  handleAgentStart,
  handleCompactionEnd,
  handleCompactionStart,
} from "./embedded-agent-subscribe.handlers.lifecycle.js";
import {
  handleMessageStart,
  handleMessageEnd,
} from "./embedded-agent-subscribe.handlers.messages.lifecycle.js";
import {
  isSubscribeTranscriptOnlyOpenClawAssistantMessage,
  shouldSuppressDeterministicApprovalOutput,
  shouldSuppressSourceReplyOutput,
} from "./embedded-agent-subscribe.handlers.messages.stream.js";
import { handleMessageUpdate } from "./embedded-agent-subscribe.handlers.messages.update.js";
import { handleToolExecutionEnd } from "./embedded-agent-subscribe.handlers.tools.completion.js";
import { handleToolExecutionUpdate } from "./embedded-agent-subscribe.handlers.tools.progress.js";
import { handleToolExecutionStart } from "./embedded-agent-subscribe.handlers.tools.start.js";
import type { EmbeddedAgentSubscribeContext } from "./embedded-agent-subscribe.handlers.types.js";
import { recordEmbeddedToolTrajectoryEvent } from "./embedded-agent-subscribe.trajectory.js";
import { prepareToolResult } from "./embedded-agent-tool-results.js";
import {
  createWidgetInputPreviewCapture,
  emitWidgetInputPreview,
} from "./embedded-agent-widget-preview.js";
import type { AgentSessionEvent } from "./sessions/index.js";
import { extractToolCallsFromAssistant } from "./tool-call-id.js";
import { hasEligiblePreToolText, type WithheldPreToolRecord } from "./withheld-pre-tool-text.js";

/** Create the serialized event dispatcher for subscribed embedded-agent sessions. */
export function createEmbeddedAgentSessionEventHandler(ctx: EmbeddedAgentSubscribeContext) {
  const widgetInputs = createWidgetInputPreviewCapture();
  let assistantSource: AgentAssistantSourceReceipt | undefined;
  let assistantReplyToId: string | undefined;
  let withheldRecord: WithheldPreToolRecord | undefined;
  const scheduleEvent = (evt: AgentSessionEvent, handler: () => unknown): void | Promise<void> => {
    const record =
      evt.type === "message_start" || evt.type === "message_update" || evt.type === "message_end"
        ? withheldRecord
        : undefined;
    // Tool-result delivery must settle before later assistant or terminal events;
    // suppression flags would discard those events instead of preserving order.
    const run = () => {
      try {
        if (evt.type !== "message_update") {
          ctx.flushAssistantStream();
        }
        if (record) {
          ctx.state.withheldPreToolRecord = record;
        }
        return handler();
      } catch (err) {
        ctx.log.debug(`${evt.type} handler failed: ${String(err)}`);
        return undefined;
      }
    };

    const result = ctx.state.pendingEventChain ? ctx.state.pendingEventChain.then(run) : run();
    if (!isPromiseLike(result)) {
      return;
    }

    const settle = async () => {
      try {
        await result;
      } catch (err) {
        ctx.log.debug(`${evt.type} handler failed: ${String(err)}`);
      } finally {
        if (ctx.state.pendingEventChain === task) {
          ctx.state.pendingEventChain = null;
        }
      }
    };
    const task = settle();
    ctx.state.pendingEventChain = task;
    return task;
  };

  return (evt: AgentSessionEvent) => {
    const widgetPreview =
      evt.type === "message_update" &&
      evt.message.role === "assistant" &&
      ctx.params.clientCaps?.includes("inline-widgets") &&
      ctx.params.coreBuiltinToolNames?.has("show_widget") &&
      !ctx.params.suppressLiveStreamOutput
        ? widgetInputs.capture(evt.assistantMessageEvent, ctx.params.toolSearchCatalogRef)
        : undefined;
    if (evt.type === "agent_end" || evt.type === "compaction_start") {
      widgetInputs.clear();
    }
    if (
      (evt.type === "message_start" ||
        evt.type === "message_update" ||
        evt.type === "message_end") &&
      evt.message.role === "assistant" &&
      !isSubscribeTranscriptOnlyOpenClawAssistantMessage(evt.message)
    ) {
      if (evt.type === "message_start" || !assistantSource) {
        assistantSource = {};
        assistantReplyToId = resolveAssistantReplySource(
          ctx.params.getUserTranscriptContexts?.(),
          ctx.params.messageChannel,
        );
        withheldRecord = ctx.params.withheldPreToolTracker?.openRecord();
      }
      bindAgentAssistantSource(evt.message, assistantSource);
      if (evt.type === "message_end" && assistantReplyToId) {
        // Native persistence follows synchronous emit, before queued handlers can settle.
        evt.message.openclawDelivery = {
          ...evt.message.openclawDelivery,
          sourceMessageId: assistantReplyToId,
        };
      }
      if (
        evt.type === "message_end" &&
        ctx.params.withheldPreToolTracker &&
        withheldRecord &&
        evt.message.stopReason === "toolUse" &&
        !ctx.params.suppressLiveStreamOutput &&
        ctx.params.messageChannel !== "webchat" &&
        !ctx.params.silentExpected &&
        ctx.params.sourceReplyDeliveryMode !== "message_tool_only" &&
        !(
          ctx.params.blockStreamingEnabled !== false &&
          ctx.params.onBlockReply &&
          !ctx.state.deferBlockReplyDelivery
        ) &&
        !shouldSuppressDeterministicApprovalOutput(ctx.state) &&
        !shouldSuppressSourceReplyOutput(ctx, evt.message) &&
        hasEligiblePreToolText(evt.message)
      ) {
        ctx.params.withheldPreToolTracker.registerEligible(
          withheldRecord,
          evt.message,
          extractToolCallsFromAssistant(evt.message).map((c) => c.id),
        );
      }
    }
    // Model facts advance before persistence, independently of queued reply delivery.
    const assistantReasoning = ctx.captureModelEvent(evt);
    // Capture tool facts before reply delivery can delay their lifecycle handlers.
    const readResult =
      evt.type === "tool_execution_end" ? prepareToolResult(evt.result) : undefined;
    recordEmbeddedToolTrajectoryEvent(ctx, evt, readResult);
    switch (evt.type) {
      case "message_start": {
        // Delivery can delay lifecycle handlers; snapshot at the native event boundary.
        const sourceMessageId = assistantReplyToId;
        void scheduleEvent(evt, () => handleMessageStart(ctx, evt, sourceMessageId));
        return;
      }
      case "message_update":
        void scheduleEvent(evt, () => {
          emitWidgetInputPreview(ctx, widgetPreview);
          return handleMessageUpdate(ctx, evt);
        });
        return;
      case "message_end":
        void scheduleEvent(evt, () => handleMessageEnd(ctx, evt, assistantReasoning));
        return;
      case "turn_end":
        void scheduleEvent(evt, () => {
          ctx.noteLastAssistant(evt.message);
        });
        return;
      case "tool_execution_start": {
        const task = scheduleEvent(evt, () => handleToolExecutionStart(ctx, evt));
        if (task) {
          ctx.params.withheldPreToolTracker?.trackPending(withheldRecord, task);
        }
        return;
      }
      case "tool_execution_update":
        void scheduleEvent(evt, () => handleToolExecutionUpdate(ctx, evt));
        return;
      case "tool_execution_end":
        void scheduleEvent(evt, () => handleToolExecutionEnd(ctx, evt, readResult!));
        return;
      case "agent_start":
        void scheduleEvent(evt, () => handleAgentStart(ctx));
        return;
      case "compaction_start":
        void scheduleEvent(evt, () => handleCompactionStart(ctx, evt));
        return;
      case "compaction_end":
        // The attempt's replacement hook already recorded its private commit fact.
        // Keep public completion timing and standalone subscriber counting unchanged.
        void scheduleEvent(evt, () => handleCompactionEnd(ctx, evt));
        return;
      case "agent_end":
        return scheduleEvent(evt, () => handleAgentEnd(ctx, evt));
      default:
    }
  };
}
