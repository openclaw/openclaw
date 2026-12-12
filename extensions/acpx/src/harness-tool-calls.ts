import type { AcpRuntimeEvent } from "acpx/runtime";
import {
  createAgentHarnessToolCallMessage,
  createAgentHarnessToolResultMessage,
  truncateNativeToolTranscriptText,
} from "openclaw/plugin-sdk/agent-harness-attempt-runtime";
import {
  projectAgentToolActivity,
  type AgentHarnessAttemptParamsV2,
  type AgentMessage,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import { asOptionalRecord } from "openclaw/plugin-sdk/string-coerce-runtime";

type ToolCallEvent = Extract<AcpRuntimeEvent, { type: "tool_call" }>;
type AgentEvent = Parameters<NonNullable<AgentHarnessAttemptParamsV2["onAgentEvent"]>>[0];
type ToolCall = {
  id: string;
  name: string;
  args: Record<string, unknown>;
  title?: string;
  startedAt: number;
  result?: { text: string; isError: boolean; unknown: boolean; endedAt: number };
  observed?: {
    name?: string;
    title?: string;
    args?: Record<string, unknown>;
    rawOutput?: unknown;
  };
};

function readOutput(event: ToolCallEvent): string | undefined {
  const text = (event.content ?? [])
    .flatMap((block) =>
      block.type === "content" && block.content.type === "text" ? [block.content.text] : [],
    )
    .join("\n");
  if (text) {
    return text;
  }
  if (event.rawOutput === undefined || event.rawOutput === null) {
    return undefined;
  }
  return typeof event.rawOutput === "string" ? event.rawOutput : JSON.stringify(event.rawOutput);
}

export function createAcpToolCallProjection(params: {
  label: string;
  emit: (event: AgentEvent) => Promise<void>;
  resolveLoopbackToolName?: (title: string) => string | undefined;
  onResult?: (
    result: Parameters<NonNullable<AgentHarnessAttemptParamsV2["observeToolTerminal"]>>[0],
  ) => void;
}) {
  const calls = new Map<string, ToolCall>();
  const finish = async (call: ToolCall, result: NonNullable<ToolCall["result"]>) => {
    call.result = result;
    const meta = call.title ? { meta: call.title } : {};
    await params.emit({
      stream: "tool",
      data: {
        phase: "result",
        itemId: call.id,
        toolCallId: call.id,
        name: call.name,
        args: call.args,
        isError: result.isError,
        result: { content: [{ type: "text", text: result.text }] },
        ...meta,
      },
    });
    await params.emit({
      stream: "item",
      data: projectAgentToolActivity({
        toolCallId: call.id,
        name: call.name,
        phase: "result",
        args: call.args,
        ...meta,
        status: result.unknown ? "unknown" : result.isError ? "failed" : "completed",
        isError: result.isError,
      }),
    });
  };
  return {
    async observe(event: ToolCallEvent): Promise<void> {
      if (!event.toolCallId) {
        return;
      }
      let call = calls.get(event.toolCallId);
      if (!call) {
        call = {
          id: event.toolCallId,
          name: event.kind && event.kind !== "other" ? event.kind : "tool",
          args: asOptionalRecord(event.rawInput) ?? {},
          ...(event.title ? { title: event.title } : {}),
          startedAt: Date.now(),
        };
        calls.set(call.id, call);
        const meta = call.title ? { meta: call.title } : {};
        await params.emit({
          stream: "item",
          data: projectAgentToolActivity({
            toolCallId: call.id,
            name: call.name,
            phase: "start",
            args: call.args,
            ...meta,
          }),
        });
        await params.emit({
          stream: "tool",
          data: {
            phase: "start",
            itemId: call.id,
            toolCallId: call.id,
            name: call.name,
            args: call.args,
            ...meta,
          },
        });
      }
      if (call.result) {
        return;
      }
      const nextArgs = asOptionalRecord(event.rawInput);
      const observed = (call.observed = {
        name: event.kind && event.kind !== "other" ? event.kind : call.observed?.name,
        title: event.title || call.observed?.title,
        args: nextArgs && Object.keys(nextArgs).length > 0 ? nextArgs : call.observed?.args,
        rawOutput: event.rawOutput !== undefined ? event.rawOutput : call.observed?.rawOutput,
      });
      if (event.status !== "completed" && event.status !== "failed") {
        return;
      }
      const isError = event.status === "failed";
      const output = readOutput(event);
      const text = output
        ? truncateNativeToolTranscriptText(output, params.label)
        : `${call.name} ${isError ? "failed" : "completed"}`;
      await finish(call, { text, isError, unknown: false, endedAt: Date.now() });
      call.observed = undefined;
      const meta = observed.title ?? call.title;
      const loopbackName =
        (meta ? params.resolveLoopbackToolName?.(meta) : undefined) ??
        (call.title ? params.resolveLoopbackToolName?.(call.title) : undefined);
      params.onResult?.({
        toolCallId: call.id,
        toolName: loopbackName ?? observed.name ?? call.name,
        arguments: observed.args ?? call.args,
        ...(meta ? { meta } : {}),
        result: observed.rawOutput ?? { content: [{ type: "text", text }] },
        outcome: isError ? "failure" : "success",
        executionStarted: true,
        ...(loopbackName ? {} : { nativeMutation: { mutatingAction: true, replaySafe: false } }),
        ...(isError ? { failure: { error: output ? text : event.text?.trim() || text } } : {}),
      });
    },
    async settle(): Promise<void> {
      for (const call of calls.values()) {
        if (!call.result) {
          await finish(call, {
            text: `${params.label} did not report a result for this tool call.`,
            isError: true,
            unknown: true,
            endedAt: Date.now(),
          });
        }
      }
    },
    transcript(
      attribution: Parameters<typeof createAgentHarnessToolCallMessage>[0],
      requestId: string,
    ): Array<{ message: AgentMessage; idempotencyKey: string }> {
      return [...calls.values()].flatMap((call) => {
        const result = call.result;
        if (!result || result.unknown) {
          return [];
        }
        const key = `${requestId}:acp:tool:${call.id}`;
        return [
          {
            message: createAgentHarnessToolCallMessage(
              attribution,
              { id: call.id, name: call.name, arguments: call.args },
              call.startedAt,
            ),
            idempotencyKey: `${key}:call`,
          },
          {
            message: createAgentHarnessToolResultMessage(
              { id: call.id, name: call.name, text: result.text, isError: result.isError },
              result.endedAt,
            ),
            idempotencyKey: `${key}:result`,
          },
        ];
      });
    },
  };
}
