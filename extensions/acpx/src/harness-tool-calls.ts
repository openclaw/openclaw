import { randomUUID } from "node:crypto";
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
type AgentEvent = Parameters<NonNullable<AgentHarnessAttemptParamsV2["onAgentEvent"]>>[0];
type ToolCall = {
  id: string;
  name: string;
  transportKind: ToolCallEvent["kind"];
  args: Record<string, unknown>;
  input?: Record<string, unknown>;
  title?: string;
  unwrapped?: boolean;
  envelope?: boolean;
  awaitingArgs?: boolean;
  started?: boolean;
  startedAt: number;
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
  /** Saves a finished call with its result. */
  save: (messages: Array<AgentMessage & { idempotencyKey: string }>) => Promise<unknown>;
  attribution: Parameters<typeof createAgentHarnessToolCallMessage>[0];
  requestId: string;
  /** Whether the host cancelled the prompt because the final reply was delivered. */
  isPromptStopped?: () => boolean;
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
  let reply: ToolCall | undefined;
  let coveredByReply: ToolCall | undefined;
  const sentAs = ({ args, input }: ToolCall, delivered: Record<string, unknown>) =>
    [args, args.args, input, input?.args].some((sent) => isDeepStrictEqual(sent, delivered));
  const finish = async (call: ToolCall, result: NonNullable<ToolCall["result"]>) => {
    call.result = result;
    let unsaved: ToolCall | undefined = call;
    const mayCover = result.isError
      ? !coveredByReply && params.isPromptStopped?.()
      : !coveredByReply || coveredByReply.result?.isError;
    const isTool = (name: string) =>
      call.unwrapped ? call.name === name : call.title === `mcp__openclaw__${name}`;
    const id = call.args.id ?? call.input?.id;
    const receiptOnly = !Object.keys(call.args).length && result.text === reply?.result?.text;
    if (
      reply &&
      mayCover &&
      (isTool(reply.name) ||
        (isTool("dispatch_action") &&
          (id === reply.name || id === `openclaw:core:${reply.name}`))) &&
      (receiptOnly || sentAs(call, reply.args))
    ) {
      [unsaved, coveredByReply] = [coveredByReply, call];
    }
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
    if (unsaved) {
      await saveRow(unsaved);
    }
  };
  const saveRow = async ({ result, ...call }: ToolCall, save = params.save) => {
    if (result && !result.unknown) {
      const key = `${params.requestId}:acp:tool:${call.id}`;
      await save([
        {
          ...createAgentHarnessToolCallMessage(
            params.attribution,
            { id: call.id, name: call.name, arguments: call.args },
            call.startedAt,
          ),
          idempotencyKey: `${key}:call`,
        },
        {
          ...createAgentHarnessToolResultMessage(
            { id: call.id, name: call.name, text: result.text, isError: result.isError },
            result.endedAt,
          ),
          idempotencyKey: `${key}:result`,
        },
      ]);
    }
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
    isNew: (toolCallId: string | undefined) => Boolean(toolCallId && !calls.has(toolCallId)),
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
      call.input = rawInput ?? call.input;
      const terminal = event.status === "completed" || event.status === "failed";
      const resolving = call.unwrapped ? call.awaitingArgs : call.envelope;
      if (!call.started && (terminal || !resolving)) {
        await publishStart(call, params.takeFollowsAssistantText?.() === true);
      }
      if (call.result || !terminal) {
        return;
      }
      const isError = event.status === "failed";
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
    async saveReply(
      { text, ...sent }: Pick<ToolCall, "name" | "args"> & { text: string },
      save: typeof params.save,
    ): Promise<void> {
      const now = Date.now();
      const output = text || `${sent.name} completed`;
      const receipt = truncateNativeToolTranscriptText(output, params.label);
      const result = { text: receipt, isError: false, unknown: false, endedAt: now };
      const row = { ...sent, id: randomUUID(), transportKind: undefined, startedAt: now, result };
      reply = row;
      await saveRow(row, save);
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
  };
}
