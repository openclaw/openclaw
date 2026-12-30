import { isOpenClawRuntimeContextCustomMessage } from "openclaw/plugin-sdk/agent-harness-runtime";
import {
  selectQaActiveSessionTranscriptEvents,
  wrapPromptDataBlock,
} from "openclaw/plugin-sdk/qa-runtime";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { extractGatewayMessageText } from "./gateway-log-sentinel.js";

export async function findSubagentHandoffReply(
  visibleMessages: readonly unknown[],
  childSessionKey: string,
  childReply: string,
  readRequesterTranscript: () => Promise<readonly unknown[]>,
): Promise<string | undefined> {
  const visible = new Map<string, string>();
  const resultBlock = wrapPromptDataBlock({
    label: "Child result",
    text: childReply,
    encoding: "verbatim",
  });
  if (!resultBlock) {
    return undefined;
  }
  const expected = resultBlock.split("\n").slice(2, -1).join("\n");
  for (const message of visibleMessages) {
    if (!isRecord(message) || message.role !== "assistant" || message.phase === "commentary") {
      continue;
    }
    const meta = message["__openclaw"];
    if (!isRecord(meta)) {
      continue;
    }
    const identities = [
      typeof meta.id === "string" && meta.id ? `id:${meta.id}` : undefined,
      typeof meta.runId === "string" && meta.runId ? `run:${meta.runId}` : undefined,
    ].filter((value): value is string => Boolean(value));
    if (identities.length === 0) {
      continue;
    }
    const text = extractGatewayMessageText(message);
    const label = /^Delegated task:[\s\S]*?^Result:[ \t]*(?:\r?\n)?/im.exec(text);
    const result = label && text.slice(label.index + label[0].length).trimStart();
    if (
      result &&
      [expected, `- ${expected}`].some(
        (value) =>
          result.startsWith(value) && /^[ \t]*\r?\n\s*Evidence:/i.test(result.slice(value.length)),
      )
    ) {
      for (const identity of identities) {
        visible.set(identity, text);
      }
    }
  }
  if (visible.size === 0) {
    return undefined;
  }

  const activeEvents = selectQaActiveSessionTranscriptEvents(await readRequesterTranscript());
  let delivered = false;
  let previousIndex = -1;
  for (const { event, index } of activeEvents) {
    if (index <= previousIndex) {
      delivered = false;
    }
    previousIndex = index;
    if (!isRecord(event)) {
      continue;
    }
    if (
      event.type === "reset" ||
      event.type === "compaction" ||
      (event.type === "custom_message" &&
        !isOpenClawRuntimeContextCustomMessage({
          role: "custom",
          customType: event.customType,
          details: event.details,
        }))
    ) {
      delivered = false;
      continue;
    }
    if (event.type !== "message" || !isRecord(event.message)) {
      continue;
    }
    const { id, message } = event;
    if (message.role === "user") {
      delivered = false;
      const p = message.provenance;
      if (
        typeof id === "string" &&
        isRecord(p) &&
        p.kind === "inter_session" &&
        p.sourceChannel === "internal" &&
        p.sourceSessionKey === childSessionKey &&
        p.sourceTool === "subagent_settle"
      ) {
        const [result, another] = extractGatewayMessageText(message).matchAll(
          /^status: ([^\n]+)\n(Child result:\n<prompt-data>\n[\s\S]*?\n<\/prompt-data>)$/gm,
        );
        if (!another && result?.[1] === "ok" && result[2] === resultBlock) {
          delivered = true;
        }
      }
    } else if (delivered && typeof id === "string") {
      const meta = isRecord(message["__openclaw"]) ? message["__openclaw"] : undefined;
      const reply =
        visible.get(`id:${id}`) ??
        (typeof meta?.runId === "string" ? visible.get(`run:${meta.runId}`) : undefined);
      if (reply && message.role === "assistant" && extractGatewayMessageText(message) === reply) {
        return reply;
      }
    }
  }
  return undefined;
}
