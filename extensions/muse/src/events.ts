import type { FoldedItem, SessionFoldView, Turn } from "@muse-code/sdk";
import {
  emitAgentHarnessAttemptEvent,
  makeZeroUsageSnapshot,
} from "openclaw/plugin-sdk/agent-harness-attempt-runtime";
import {
  embeddedAgentLog,
  projectAgentToolActivity,
  type AgentHarnessAttemptParamsV2,
  type AgentHarnessAttemptResult,
  type AgentMessage,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";

export type MuseAssistant = Extract<AgentMessage, { role: "assistant" }>;

function assistantMessage(
  params: AgentHarnessAttemptParamsV2,
  content: MuseAssistant["content"],
  stopReason: MuseAssistant["stopReason"] = "stop",
): MuseAssistant {
  return {
    role: "assistant",
    api: params.model.api,
    provider: "meta",
    model: params.modelId,
    content,
    stopReason,
    timestamp: Date.now(),
    usage: makeZeroUsageSnapshot(),
  };
}

export async function consumeTurn(
  turn: Pick<Turn, "completed" | "deltas" | "items">,
  params: AgentHarnessAttemptParamsV2,
  record: (itemId: string, messages: AgentMessage[]) => Promise<void>,
  itemFields: SessionFoldView["items"],
) {
  const items = new Map<string, FoldedItem>();
  const emitted = new Map<string, number>();
  const settled = new Set<string>();
  const foregroundItems = new Set<string>();
  let answerRecorded = false;
  let finalizing = false;
  let visibleText = "";
  let lastToolError: AgentHarnessAttemptResult["lastToolError"];
  let messageStarted = false;
  let streamQueue = Promise.resolve();
  const emitEvent = (
    event: Parameters<NonNullable<AgentHarnessAttemptParamsV2["onAgentEvent"]>>[0],
  ) => emitAgentHarnessAttemptEvent(params, event, { label: "Muse", log: embeddedAgentLog });
  const emitField = (item: FoldedItem, field: string, value: string) => {
    streamQueue = streamQueue.then(async () => {
      const key = `${item.itemId}:${field}`;
      const offset = emitted.get(key) ?? 0;
      if (value.length <= offset) {
        return;
      }
      const delta = value.slice(offset);
      emitted.set(key, value.length);
      if (item.kind === "agentMessage" && field === "text") {
        if (!messageStarted) {
          messageStarted = true;
          await params.onAssistantMessageStart?.();
        }
        await emitEvent({ stream: "assistant", data: { itemId: item.itemId, delta, text: value } });
      } else if (item.kind === "reasoning" && (field === "text" || field.startsWith("summary."))) {
        await params.onReasoningStream?.({ text: delta });
      }
    });
    return streamQueue;
  };
  const deltas = (async () => {
    for await (const delta of turn.deltas()) {
      const field = delta.field ?? "text";
      // Deltas are live-only; the SDK fold also owns prefixes received before subscription.
      const value = itemFields.accumulated(delta.itemId, field);
      const item = items.get(delta.itemId);
      if (item && value !== undefined) {
        await emitField(item, field, value);
      }
    }
  })();
  const projections = (async () => {
    for await (const item of turn.items()) {
      const first = !items.has(item.itemId);
      items.set(item.itemId, item);
      if (item.kind !== "reminderChild" && item.kind !== "userMessage") {
        if (item.status === "inProgress") {
          foregroundItems.add(item.itemId);
        } else {
          foregroundItems.delete(item.itemId);
        }
        if (first) {
          answerRecorded = false;
          finalizing = false;
        }
      }
      // Post-answer reminder generation is Muse's background work, not another
      // model response. A completed text item alone cannot establish this: it
      // may be followed by foreground tools.
      if (
        first &&
        item.kind === "reminderChild" &&
        item.status === "inProgress" &&
        answerRecorded &&
        foregroundItems.size === 0 &&
        !finalizing
      ) {
        await emitEvent({ stream: "lifecycle", data: { phase: "finishing" } });
        finalizing = true;
      }
      if (first) {
        for (const field of itemFields.accumulatedFields(item.itemId)) {
          await emitField(item, field, itemFields.accumulated(item.itemId, field) ?? "");
        }
      }
      if (item.kind === "toolCall" && first) {
        await emitEvent({
          stream: "item",
          data: projectAgentToolActivity({
            toolCallId: item.callId ?? item.itemId,
            name: item.tool ?? "muse_tool",
            phase: "start",
          }),
        });
      }
      if (item.status === "inProgress" || settled.has(item.itemId)) {
        continue;
      }
      settled.add(item.itemId);
      const messages: AgentMessage[] = [];
      if (item.kind === "toolCall") {
        const toolName = item.tool ?? "muse_tool";
        let args: Record<string, unknown> = {};
        if (item.args) {
          try {
            const decoded: unknown = JSON.parse(item.args);
            args = isRecord(decoded) ? decoded : { rawArgs: item.args };
          } catch {
            args = { rawArgs: item.args };
          }
        }
        const id = item.callId ?? item.itemId;
        messages.push(
          assistantMessage(
            params,
            [{ type: "toolCall", id, name: toolName, arguments: args }],
            "toolUse",
          ),
        );
        messages.push({
          role: "toolResult",
          toolCallId: id,
          toolName,
          content: [{ type: "text", text: item.visibleOutput ?? item.failureReason ?? "" }],
          isError: item.status !== "completed",
          timestamp: Date.now(),
        });
        const resolution = params.observeToolTerminal?.({
          toolCallId: id,
          toolName,
          arguments: args,
          result: item.visibleOutput,
          outcome: item.status === "completed" ? "success" : "failure",
          executionStarted: true,
          nativeMutation: { mutatingAction: true, replaySafe: false },
        });
        lastToolError = resolution?.lastToolError;
        params.onAgentToolResult?.({
          toolName,
          result: item.visibleOutput,
          isError: item.status !== "completed",
        });
        await emitEvent({
          stream: "item",
          data: projectAgentToolActivity({ toolCallId: id, name: toolName, phase: "result" }),
        });
      } else if (item.kind === "agentMessage") {
        // The completed item is authoritative; streamed deltas only drive live UI.
        // Append the notice so an already-streamed partial reply also exposes the cutoff.
        const text = `${item.text ?? ""}${item.cutOff ? "\n\n[Response incomplete: the provider stream ended unexpectedly. You can send a follow-up message to ask for the rest.]" : ""}`;
        await emitField(item, "text", text);
        visibleText += text;
        messages.push(assistantMessage(params, [{ type: "text", text }]));
      } else if (item.kind === "reasoning") {
        if (item.summary) {
          for (const [index, value] of item.summary.entries()) {
            await emitField(item, `summary.${index}`, value);
          }
        }
        messages.push(
          assistantMessage(params, [
            { type: "thinking", thinking: item.text ?? item.summary?.join("\n") ?? "" },
          ]),
        );
        await params.onReasoningEnd?.();
      } else if (item.kind !== "userMessage") {
        await emitEvent({
          stream: "item",
          data: {
            type: String(item.kind),
            status: String(item.status),
            text: item.fallbackText ?? String(item.kind),
            id: item.itemId,
          },
        });
      }
      if (messages.length) {
        await record(item.itemId, messages);
        if (item.kind === "agentMessage") {
          answerRecorded = true;
        }
      }
    }
  })();
  await Promise.all([projections, deltas]);
  return { visibleText, lastToolError, outcome: await turn.completed };
}
