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
import { isSubscribeTranscriptOnlyOpenClawAssistantMessage } from "./embedded-agent-subscribe.handlers.messages.stream.js";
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

export function createEmbeddedAgentSessionEventHandler(ctx: EmbeddedAgentSubscribeContext) {
  const widgetInputs = createWidgetInputPreviewCapture();
  let assistantSource: AgentAssistantSourceReceipt | undefined;
  let assistantReplyToId: string | undefined;
  const scheduleEvent = (evt: AgentSessionEvent, handler: () => unknown): void | Promise<void> => {
    const run = (): unknown => {
      if (
        ctx.state.unsubscribed &&
        evt.type !== "tool_execution_end" &&
        evt.type !== "tool_execution_start" &&
        evt.type !== "message_start" &&
        evt.type !== "message_end"
      ) {
        return undefined;
      }
      if (
        ctx.state.presentationClosed &&
        (evt.type === "message_update" || evt.type === "tool_execution_update")
      ) {
        return undefined;
      }
      if (evt.type === "agent_end" && ctx.state.approvalDelivery) {
        return ctx.state.approvalDelivery.settled.promise.then(run);
      }
      try {
        if (!ctx.state.presentationClosed && evt.type !== "message_update") {
          ctx.flushAssistantStream();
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
    if (ctx.state.unsubscribed) {
      return;
    }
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
      }
      bindAgentAssistantSource(evt.message, assistantSource);
      if (evt.type === "message_end" && assistantReplyToId) {
        evt.message.openclawDelivery = {
          ...evt.message.openclawDelivery,
          sourceMessageId: assistantReplyToId,
        };
      }
    }
    const assistantReasoning = ctx.captureModelEvent(evt);
    const readResult =
      evt.type === "tool_execution_end" ? prepareToolResult(evt.result) : undefined;
    recordEmbeddedToolTrajectoryEvent(ctx, evt, readResult);
    switch (evt.type) {
      case "message_start": {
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
      case "tool_execution_start":
        void scheduleEvent(evt, () => handleToolExecutionStart(ctx, evt));
        return;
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
        void scheduleEvent(evt, () => handleCompactionEnd(ctx, evt));
        return;
      case "agent_end": {
        ctx.state.terminalPhase = "queued";
        const terminal = scheduleEvent(evt, () => {
          ctx.state.terminalPhase = "deciding";
          ctx.state.terminalApprovalWait = undefined;
          return handleAgentEnd(ctx, evt);
        });
        if (ctx.state.approvalDelivery) {
          ctx.state.boundApprovalWait(ctx.params.runAbortSignal);
        }
        return terminal;
      }
      default:
    }
  };
}
