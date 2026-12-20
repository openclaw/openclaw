import {
  createAgentHarnessAssistantMessage,
  emitAgentHarnessAttemptEvent,
  makeZeroUsageSnapshot,
} from "openclaw/plugin-sdk/agent-harness-attempt-runtime";
import {
  embeddedAgentLog,
  projectAgentToolActivity,
  type AgentHarnessAttemptParamsV2,
  type AgentHarnessAttemptResult,
  type AgentMessage,
  type NormalizedUsage,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import {
  appendSessionTranscriptMessagesByIdentity,
  publishSessionTranscriptUpdateByIdentity,
} from "openclaw/plugin-sdk/session-transcript-runtime";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";

type Entry = Record<string, unknown>;
type VibeAssistant = Extract<AgentMessage, { role: "assistant" }>;

const SETTLED_EFFECT = new Set(["completed", "failed", "cancelled", "denied", "error"]);
export const CLIENT_TOOL_PREFIX = "openclaw.";

function appendText(current: unknown, value: unknown) {
  return (typeof current === "string" ? current : "") + (typeof value === "string" ? value : "");
}

function applyPatch(entry: Entry, patch: unknown[]) {
  for (const op of patch) {
    if (!isRecord(op) || typeof op.path !== "string" || typeof op.op !== "string") {
      throw new Error("Invalid Vibe history patch");
    }
    const keys = op.path
      .split("/")
      .slice(1)
      .map((part) => part.replaceAll("~1", "/").replaceAll("~0", "~"));
    const last = keys.pop();
    if (last === undefined) {
      continue;
    }
    let target: unknown = entry;
    for (const key of keys) {
      if (Array.isArray(target)) {
        target = target[Number(key)];
      } else if (isRecord(target)) {
        target[key] ??= {};
        target = target[key];
      }
    }
    if (Array.isArray(target)) {
      const index = last === "-" ? target.length : Number(last);
      if (op.op === "remove") {
        target.splice(index, 1);
      } else if (op.op === "append") {
        target[index] = appendText(target[index], op.value);
      } else {
        target[index] = op.value;
      }
    } else if (isRecord(target)) {
      if (op.op === "remove") {
        delete target[last];
      } else if (op.op === "append") {
        target[last] = appendText(target[last], op.value);
      } else {
        target[last] = op.value;
      }
    }
  }
}

function blockText(block: unknown) {
  return isRecord(block) && typeof block.text === "string" ? block.text : "";
}

function entryText(entry: Entry): string {
  if (typeof entry.text === "string") {
    return entry.text;
  }
  const content = entry.content;
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return "";
  }
  return content.map(blockText).join("");
}

function effectOutputText(state: Record<string, unknown>): string {
  if (typeof state.outputText === "string" && state.outputText) {
    return state.outputText;
  }
  const output = state.output;
  if (isRecord(output) && Array.isArray(output.content)) {
    const text = output.content.map(blockText).join("\n");
    if (text) {
      return text;
    }
  }
  if (typeof state.reason === "string") {
    return state.reason;
  }
  return output === undefined ? "" : JSON.stringify(output);
}

function assistantMessage(
  params: AgentHarnessAttemptParamsV2,
  content: VibeAssistant["content"],
  stopReason: VibeAssistant["stopReason"] = "stop",
): VibeAssistant {
  return {
    role: "assistant",
    api: params.model.api,
    provider: "mistral",
    model: params.modelId,
    content,
    stopReason,
    timestamp: Date.now(),
    usage: makeZeroUsageSnapshot(),
  };
}

type TranscriptTarget = NonNullable<AgentHarnessAttemptParamsV2["sessionTarget"]> & {
  sessionId: string;
  sessionKey: string;
  storePath: string;
};

export function projectVibeTurn(
  params: AgentHarnessAttemptParamsV2,
  turnId: () => string | undefined,
  transcriptTarget: TranscriptTarget,
  sessionId: () => string | undefined,
) {
  const messages: AgentMessage[] = [];
  let finalKey: string | undefined;
  let finalEntryId: string | undefined;
  async function record(entryId: string, group: AgentMessage[]) {
    const batch = group.map((message, index) => {
      const idempotencyKey = `vibe:${sessionId()}:${entryId}:${index}`;
      if (message.role === "assistant" && message.stopReason !== "toolUse") {
        finalKey = idempotencyKey;
      }
      return {
        message: { ...message, idempotencyKey, __openclaw: { runId: params.runId } },
        idempotencyLookup: "scan" as const,
      };
    });
    params.hostCapabilities.assertActive();
    const written = await appendSessionTranscriptMessagesByIdentity({
      ...transcriptTarget,
      messages: batch,
      config: params.config,
    });
    const committed = written.at(-1);
    if (committed) {
      if (committed.message.role === "assistant" && committed.message.stopReason !== "toolUse") {
        finalEntryId = committed.messageId;
      }
      await publishSessionTranscriptUpdateByIdentity({
        ...transcriptTarget,
        update: {
          message: committed.message,
          messageId: committed.messageId,
          ...(committed.anchor ? { messageSeq: committed.anchor.activeMessagePosition + 1 } : {}),
          runId: params.runId,
          ...(committed.message.role === "assistant" ? { assistantItemIds: [entryId] } : {}),
        },
      });
    }
    messages.push(...group);
  }

  const entries = new Map<string, Entry>();
  const emitted = new Map<string, number>();
  const started = new Set<string>();
  const settled = new Set<string>();
  const texts: string[] = [];
  let lastToolError: AgentHarnessAttemptResult["lastToolError"];
  let pendingText: { id: string; text: string } | undefined;
  async function commitText(tokenUsage?: NormalizedUsage, aborted = false, promptError?: Error) {
    if (!pendingText) {
      return;
    }
    const { id, text } = pendingText;
    pendingText = undefined;
    await record(id, [
      createAgentHarnessAssistantMessage(
        { api: params.model.api, provider: params.provider, modelId: params.modelId },
        text,
        { aborted, tokenUsage, promptError },
      ),
    ]);
  }
  let messageStarted = false;
  let queue = Promise.resolve();
  const streaming = new Set<string>();
  const steers: Array<{ save: () => Promise<void>; done: PromiseWithResolvers<void> }> = [];
  async function drainSteers() {
    if (!steers.length || streaming.size) {
      return;
    }
    await commitText();
    for (const { save, done } of steers.splice(0)) {
      await save().then(done.resolve, done.reject);
    }
  }
  const emit = (event: Parameters<NonNullable<AgentHarnessAttemptParamsV2["onAgentEvent"]>>[0]) =>
    emitAgentHarnessAttemptEvent(params, event, { label: "Vibe", log: embeddedAgentLog });

  const visit = async (id: string, entry: Entry) => {
    if (pendingText && pendingText.id !== id) {
      await commitText();
    }
    const type = entry.type;
    const status = entry.generationStatus;
    if (type === "message" && entry.role === "assistant") {
      if (settled.has(id)) {
        return;
      }
      const text = entryText(entry);
      const offset = emitted.get(id) ?? 0;
      if (text.length > offset) {
        streaming.add(id);
        emitted.set(id, text.length);
        if (!messageStarted) {
          messageStarted = true;
          await params.onAssistantMessageStart?.();
        }
        await emit({ stream: "assistant", data: { itemId: id, delta: text.slice(offset), text } });
      }
      if (status === "completed") {
        streaming.delete(id);
        settled.add(id);
        if (text) {
          texts.push(text);
          pendingText = { id, text };
        }
        await drainSteers();
      }
      return;
    }
    if (type === "reasoning") {
      const text = entryText(entry);
      const offset = emitted.get(id) ?? 0;
      if (text.length > offset) {
        emitted.set(id, text.length);
        const delta = text.slice(offset);
        await emit({ stream: "thinking", data: { itemId: id, text, delta } });
        await params.onReasoningStream?.({ text: delta });
      }
      if (status === "completed" && !settled.has(id)) {
        settled.add(id);
        await params.onReasoningEnd?.();
        if (text) {
          await record(id, [assistantMessage(params, [{ type: "thinking", thinking: text }])]);
        }
      }
      return;
    }
    if (type !== "effect") {
      return;
    }
    const detail = isRecord(entry.detail) ? entry.detail : {};
    const state = isRecord(entry.state) ? entry.state : {};
    const nativeName = typeof detail.toolName === "string" ? detail.toolName : "vibe_tool";
    const clientTool = nativeName.startsWith(CLIENT_TOOL_PREFIX);
    const toolName = clientTool ? nativeName.slice(CLIENT_TOOL_PREFIX.length) : nativeName;
    const toolCallId = typeof entry.toolCallId === "string" ? entry.toolCallId : id;
    if (!started.has(id)) {
      started.add(id);
      await emit({
        stream: "item",
        data: projectAgentToolActivity({ toolCallId, name: toolName, phase: "start" }),
      });
    }
    const effectStatus = typeof state.status === "string" ? state.status : "";
    if (!SETTLED_EFFECT.has(effectStatus) || settled.has(id)) {
      return;
    }
    settled.add(id);
    const args = isRecord(detail.input) ? detail.input : {};
    const output = effectOutputText(state);
    const isError = effectStatus !== "completed";
    if (!clientTool) {
      const resolution = params.observeToolTerminal?.({
        toolCallId,
        toolName,
        arguments: args,
        result: output,
        outcome: isError ? "failure" : "success",
        executionStarted: state.decision !== "deny" && state.decision !== "skip",
        nativeMutation: { mutatingAction: detail.kind !== "tool", replaySafe: false },
      });
      lastToolError = resolution?.lastToolError ?? lastToolError;
      params.onAgentToolResult?.({ toolName, result: output, isError });
    }
    await emit({
      stream: "item",
      data: projectAgentToolActivity({ toolCallId, name: toolName, phase: "result", isError }),
    });
    await record(id, [
      assistantMessage(
        params,
        [{ type: "toolCall", id: toolCallId, name: toolName, arguments: args }],
        "toolUse",
      ),
      {
        role: "toolResult",
        toolCallId,
        toolName,
        content: [{ type: "text", text: output }],
        isError,
        timestamp: Date.now(),
      },
    ]);
  };

  const handle = (method: string, event: Record<string, unknown>) => {
    const current = turnId();
    if (method === "history/entryAdded" && isRecord(event.entry)) {
      const entry = event.entry;
      if (current && entry.turnId !== current) {
        return;
      }
      const id = typeof entry.id === "string" ? entry.id : undefined;
      if (!id) {
        return;
      }
      const copy = structuredClone(entry);
      entries.set(id, copy);
      queue = queue.then(() => visit(id, copy));
    } else if (method === "history/entryUpdated" && typeof event.entryId === "string") {
      const id = event.entryId;
      const entry = entries.get(id);
      if (!entry || !Array.isArray(event.patch)) {
        return;
      }
      const patch = event.patch;
      queue = queue.then(() => {
        applyPatch(entry, patch);
        return visit(id, entry);
      });
    }
  };

  return {
    handle,
    persistSteer: (save: () => Promise<void>) => {
      const done = Promise.withResolvers<void>();
      queue = queue.then(async () => {
        steers.push({ save, done });
        await drainSteers();
      });
      void queue.catch(done.reject);
      return done.promise;
    },
    flush: async (usage?: NormalizedUsage, aborted?: boolean, error?: Error) => {
      try {
        await queue;
        for (const id of streaming) {
          const entry = entries.get(id);
          if (!entry) {
            continue;
          }
          await commitText();
          const text = entryText(entry);
          texts.push(text);
          pendingText = { id, text };
        }
        streaming.clear();
        await commitText(usage, aborted, error);
        await drainSteers();
      } catch (cause) {
        for (const { done } of steers) {
          done.reject(cause);
        }
        throw cause;
      }
    },
    texts,
    messages,
    get finalKey() {
      return finalKey;
    },
    get finalEntryId() {
      return finalEntryId;
    },
    get lastToolError() {
      return lastToolError;
    },
  };
}
