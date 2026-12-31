import { isDeepStrictEqual } from "node:util";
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
type FinalReply = { toolName: string; args: Record<string, unknown>; text: string };
type AgentEvent = Parameters<NonNullable<AgentHarnessAttemptParamsV2["onAgentEvent"]>>[0];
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
  result?: { text: string; isError: boolean; unknown: boolean; endedAt: number };
};

function matchesFinalReply(call: ToolCall, reply: FinalReply) {
  return call.unwrapped && call.name === reply.toolName && isDeepStrictEqual(call.args, reply.args);
}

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
  /** Reports whether assistant text was published since the previous tool start. */
  takeFollowsAssistantText?: () => boolean;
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
  const publishStart = async (call: ToolCall, followsAssistantText = false) => {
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
        // Lets clients show the text streamed before this tool as commentary.
        ...(followsAssistantText ? { followsAssistantText: true } : {}),
      },
    });
  };
  return {
    async observe(event: ToolCallEvent, finalReply?: FinalReply): Promise<void> {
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
        await publishStart(call, params.takeFollowsAssistantText?.() === true);
      }
      if (call.result || !terminal) {
        return;
      }
      const isError = event.status === "failed";
      if (isError && finalReply && matchesFinalReply(call, finalReply)) {
        return;
      }
      const output = readOutput(event);
      await finish(call, {
        text: output
          ? truncateNativeToolTranscriptText(output, params.label)
          : `${call.name} ${isError ? "failed" : "completed"}`,
        isError,
        unknown: false,
        endedAt: Date.now(),
      });
    },
    async settle(finalReply?: FinalReply): Promise<void> {
      const matches = finalReply
        ? [...calls.values()].filter(
            (call) => !call.result?.isError && matchesFinalReply(call, finalReply),
          )
        : [];
      for (const call of calls.values()) {
        if (!call.result) {
          if (!call.started) {
            await publishStart(call);
          }
          const delivered = matches.length === 1 && matches[0] === call ? finalReply : undefined;
          await finish(call, {
            text: delivered
              ? truncateNativeToolTranscriptText(
                  delivered.text || "message completed",
                  params.label,
                )
              : `${params.label} did not report a result for this tool call.`,
            isError: !delivered,
            unknown: !delivered,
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
