import type { AgentMessage } from "openclaw/plugin-sdk/agent-core";
import { isSilentReplyText } from "openclaw/plugin-sdk/reply-runtime";
import { asOptionalRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import type { CodexAppServerClient } from "./client.js";
import { isCodexDurableCustomMessage } from "./context-engine-projection.js";
import { readMirrorIdentity } from "./upstream-prompt-provenance.js";

export function resolveCodexPromptContinuity(params: {
  initialNativeThreadId?: string;
  nativeThreadAction?: "started" | "resumed" | "forked";
  currentNativeThreadId?: string;
  historyIncluded: boolean;
}) {
  const resumed = params.nativeThreadAction
    ? params.nativeThreadAction !== "started"
    : Boolean(params.currentNativeThreadId);
  return {
    state: resumed ? "resumed" : params.initialNativeThreadId ? "invalidated" : "fresh",
    history: params.historyIncluded ? "included" : "none",
  } as const;
}

export function hasCodexContinuity(messages: readonly AgentMessage[], freshThread: boolean) {
  return messages.some(
    (message) =>
      message.role === "user" ||
      isCodexDurableCustomMessage(message) ||
      (freshThread &&
        (message.role === "compactionSummary" ||
          message.role === "branchSummary" ||
          (message.role === "assistant" &&
            message.content.some((part) => part.type === "text" && part.text.trim())))),
  );
}

export function selectFreshHistory(messages: readonly AgentMessage[]): AgentMessage[] {
  const history: AgentMessage[] = [];
  const outputs = new Map<string, number>();
  for (let index = messages.length - 1; index >= 0; index--) {
    const reply = messages[index]!;
    const result = compactSilentExecSuccess(messages[index - 1], reply, index, outputs);
    if (result) {
      history.push(result);
      index--;
    } else {
      history.push(reply);
    }
  }
  return history.toReversed();
}

function compactSilentExecSuccess(
  notice: AgentMessage | undefined,
  reply: AgentMessage,
  number: number,
  outputs: Map<string, number>,
) {
  if (
    notice?.role !== "user" ||
    typeof notice.content !== "string" ||
    reply.role !== "assistant" ||
    reply.stopReason !== "stop" ||
    reply.content.length !== 1 ||
    reply.content[0]?.type !== "text" ||
    !isSilentReplyText(reply.content[0].text) ||
    "openclawDisplayContent" in reply
  ) {
    return undefined;
  }
  const provenance = asOptionalRecord("provenance" in notice ? notice.provenance : undefined);
  const promptId = readMirrorIdentity(notice);
  if (
    provenance?.kind !== "internal_system" ||
    provenance.sourceTool !== "exec" ||
    asOptionalRecord(Reflect.get(notice, "__openclaw"))?.media ||
    asOptionalRecord(Reflect.get(reply, "__openclaw"))?.media ||
    !promptId?.endsWith(":prompt") ||
    readMirrorIdentity(reply) !== `${promptId.slice(0, -":prompt".length)}:assistant` ||
    /\nExec (?:completed|failed) \(/u.test(notice.content)
  ) {
    return undefined;
  }
  const match = /^Exec completed \(([^,()\n]+, code 0(?:, [^()\n]+)?)\)/u.exec(notice.content);
  if (!match) {
    return undefined;
  }
  let output = notice.content.slice(match[0].length);
  const later = outputs.get(output);
  if (later === undefined) {
    outputs.set(output, number);
  } else {
    const reference = `: same output as #${later}`;
    if (reference.length < output.length) {
      output = reference;
    }
  }
  return {
    ...notice,
    content: `Silent exec #${number} (${match[1]})${output}`,
  };
}

export function selectCodexStaleBindingDelta(
  messages: readonly AgentMessage[],
  binding: { threadId: string; historyCoveredThrough?: string },
  /** Whether the caller renders tool payloads; elided results would only take budget. */
  options: { toolResults: boolean },
) {
  const cutoff = Date.parse(binding.historyCoveredThrough ?? "");
  const nativeThreadPrefix = `codex-app-server:${binding.threadId}:`;
  // A missed tool call arrives with its result, even one recorded after later calls. Each result
  // is taken once, so a covered call reusing a consumed id keeps its result out.
  const pendingCallIds = new Set<string>();
  return messages.filter((message) => {
    if (message.role === "toolResult") {
      return options.toolResults && pendingCallIds.delete(message.toolCallId);
    }
    if (
      message.role !== "user" &&
      message.role !== "assistant" &&
      !isCodexDurableCustomMessage(message)
    ) {
      return false;
    }
    const mirrorIdentity = readMirrorIdentity(message);
    const timestamp =
      typeof message.timestamp === "number"
        ? message.timestamp
        : typeof message.timestamp === "string"
          ? Date.parse(message.timestamp)
          : Number.NaN;
    const missed =
      !(
        "idempotencyKey" in message &&
        typeof message.idempotencyKey === "string" &&
        message.idempotencyKey.startsWith(nativeThreadPrefix)
      ) &&
      !mirrorIdentity?.startsWith(nativeThreadPrefix) &&
      Number.isFinite(timestamp) &&
      timestamp > (Number.isFinite(cutoff) ? cutoff : 0);
    if (missed && message.role === "assistant") {
      for (const part of message.content) {
        if (part.type === "toolCall") {
          pendingCallIds.add(part.id);
        }
      }
    }
    return missed;
  });
}

export async function omitCodexAcceptedMessages(
  messages: AgentMessage[],
  threadId: string,
  connection: { appServer: { requestTimeoutMs: number }; runAbortController: AbortController },
  client?: Pick<CodexAppServerClient, "request">,
) {
  const readKey = (message: AgentMessage) =>
    message.role === "user" ? Reflect.get(message, "idempotencyKey") : undefined;
  if (!client || !messages.some(readKey)) {
    return messages;
  }
  const { signal } = connection.runAbortController;
  const options = { timeoutMs: connection.appServer.requestTimeoutMs, signal };
  const list = async (itemsView: "summary" | "full", limit: number) => {
    const query = { threadId, sortDirection: "desc", itemsView, limit } as const;
    const page = await client.request("thread/turns/list", query, options).catch(() => undefined);
    return page?.data.flatMap((turn) => turn.items) ?? [];
  };
  const items = (await Promise.all([list("summary", 100), list("full", 5)])).flat();
  const accepted = new Set(items.flatMap(({ clientId }) => String(clientId).split("\n")));
  return messages.filter((message) => !accepted.has(JSON.stringify(readKey(message))));
}
