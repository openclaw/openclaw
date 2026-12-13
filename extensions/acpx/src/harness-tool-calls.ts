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
const DISPATCHER_NAMES = new Set(["dispatch_action", "tool_call"]);
type ToolTerminalObservation = Parameters<
  NonNullable<AgentHarnessAttemptParamsV2["observeToolTerminal"]>
>[0];
type ToolCall = {
  id: string;
  name: string;
  transportKind: ToolCallEvent["kind"];
  args: Record<string, unknown>;
  title?: string;
  unwrapped?: boolean;
  envelope?: boolean;
  awaitingArgs?: boolean;
  started?: boolean;
  startedAt: number;
  rawOutput?: unknown;
  result?: { text: string; isError: boolean; unknown: boolean; endedAt: number };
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
  openclawToolTitles?: ReadonlyMap<string, string>;
  onTerminal?: (observation: ToolTerminalObservation) => void;
}) {
  const calls = new Map<string, ToolCall>();
  const names = new Set(params.openclawToolTitles?.values());
  const unwrap = (ev: ToolCallEvent, input?: Record<string, unknown>, call?: ToolCall) => {
    if ((ev.kind ?? call?.transportKind) === "execute" && input?.ServerName === "openclaw") {
      const name = typeof input.ToolName === "string" ? input.ToolName.trim() : "";
      try {
        const raw = input.Arguments;
        const args =
          raw === undefined
            ? {}
            : asOptionalRecord(typeof raw === "string" ? JSON.parse(raw) : raw);
        return name && names.has(name) && args
          ? { name, args, complete: raw !== undefined }
          : undefined;
      } catch {
        return undefined;
      }
    }
    const eager =
      params.openclawToolTitles?.get(ev.title ?? "") ?? (call?.unwrapped ? call.name : undefined);
    return eager && input?.ServerName === undefined
      ? { name: eager, args: input ?? {}, complete: Object.keys(input ?? {}).length > 0 }
      : undefined;
  };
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
  const publishStart = async (call: ToolCall) => {
    call.started = true;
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
  };
  return {
    async observe(event: ToolCallEvent): Promise<void> {
      if (!event.toolCallId) {
        return;
      }
      const rawInput = asOptionalRecord(event.rawInput);
      let call = calls.get(event.toolCallId);
      if (!call) {
        call = {
          id: event.toolCallId,
          name: event.kind && event.kind !== "other" ? event.kind : "tool",
          transportKind: event.kind,
          args: rawInput ?? {},
          ...(event.title ? { title: event.title } : {}),
          startedAt: Date.now(),
        };
        calls.set(call.id, call);
      }
      if (names.size && !call.result && (!call.unwrapped || call.awaitingArgs)) {
        if (
          (event.kind ?? call.transportKind) === "execute" &&
          rawInput?.ServerName === "openclaw"
        ) {
          call.envelope = !(typeof rawInput.ToolName === "string" && rawInput.ToolName.trim());
        }
        const unwrapped = unwrap(event, rawInput, call);
        if (unwrapped && (!call.unwrapped || call.name === unwrapped.name)) {
          call.name = unwrapped.name;
          call.args = unwrapped.args;
          call.awaitingArgs = !unwrapped.complete;
          delete call.title;
          call.unwrapped = true;
        }
      }
      const terminal = event.status === "completed" || event.status === "failed";
      const resolving = call.unwrapped ? call.awaitingArgs : call.envelope;
      if (!call.started && (terminal || !resolving)) {
        await publishStart(call);
      }
      if (call.result) {
        return;
      }
      if (event.rawOutput !== undefined) {
        call.rawOutput = event.rawOutput;
      }
      if (!terminal) {
        return;
      }
      const isError = event.status === "failed";
      const output = readOutput(event);
      const text = output
        ? truncateNativeToolTranscriptText(output, params.label)
        : `${call.name} ${isError ? "failed" : "completed"}`;
      await finish(call, { text, isError, unknown: false, endedAt: Date.now() });
      const result = call.rawOutput ?? { content: [{ type: "text", text }] };
      const dispatchedId =
        call.unwrapped && DISPATCHER_NAMES.has(call.name) && typeof call.args.id === "string"
          ? call.args.id
          : undefined;
      params.onTerminal?.({
        toolCallId: call.id,
        toolName: call.name,
        arguments: call.args,
        ...(call.title ? { meta: call.title } : {}),
        result: dispatchedId
          ? { ...asOptionalRecord(result), details: { tool: { id: dispatchedId } } }
          : result,
        outcome: isError ? "failure" : "success",
        executionStarted: true,
        nativeMutation: { mutatingAction: true, replaySafe: false },
        ...(isError ? { failure: { error: output ? text : event.text?.trim() || text } } : {}),
      });
    },
    async settle(): Promise<void> {
      for (const call of calls.values()) {
        if (!call.result) {
          if (!call.started) {
            await publishStart(call);
          }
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
