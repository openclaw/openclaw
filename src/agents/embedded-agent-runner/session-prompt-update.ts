import { isRecord } from "@openclaw/normalization-core/record-coerce";
import {
  isUserMessage,
  omitRecordedModelPrompt,
  prepareModelPromptProjection,
  readModelPromptProjection,
} from "../../sessions/user-turn-transcript.message.js";
import { getOpenClawSystemUpdateKind } from "../internal-runtime-context.js";
import type { AgentMessage } from "../runtime/index.js";
import type { SessionEntry } from "../sessions/session-manager-types.js";

export const SYSTEM_PROMPT_UPDATE_HEADER =
  "System prompt update. The sections below replace their earlier versions; everything else in the system prompt is unchanged.";

export function retireUserRowPromptUpdates(
  messages: AgentMessage[],
  entries: readonly SessionEntry[],
  restart: boolean,
  options?: { beforeHistoryLimit?: boolean; retired?: WeakSet<object> },
): AgentMessage[] {
  const rebuild = restart
    ? Infinity
    : Date.parse(
        entries.findLast(
          (entry) =>
            entry.type === "custom" &&
            entry.customType === "openclaw.system-prompt" &&
            isRecord(entry.data) &&
            entry.data.restart === true,
        )?.timestamp ?? "",
      );
  let changed = false;
  const retained = messages.flatMap((message): AgentMessage[] => {
    if (restart && getOpenClawSystemUpdateKind(message) === "prompt-update") {
      changed = true;
      return [];
    }
    if (!isUserMessage(message) || !(message.timestamp < rebuild)) {
      return [message];
    }
    const recorded = message["__openclaw"]?.modelPromptProjection;
    if (isRecord(recorded) && options?.retired?.has(recorded)) {
      return [message];
    }
    let projection: string | undefined;
    try {
      projection = readModelPromptProjection(message);
    } catch (error) {
      if (options?.beforeHistoryLimit) {
        return [message];
      }
      throw error;
    }
    const at = projection?.lastIndexOf(`\n\n${SYSTEM_PROMPT_UPDATE_HEADER}`) ?? -1;
    if (projection === undefined || at < 0) {
      return [message];
    }
    const rest = projection.slice(0, at);
    const shown =
      typeof message.content === "string"
        ? message.content
        : message.content.find((block) => block.type === "text")?.text;
    changed = true;
    const retired = omitRecordedModelPrompt(message);
    const next = rest === shown ? undefined : prepareModelPromptProjection(retired, rest);
    const replacement = next?.["__openclaw"]?.modelPromptProjection;
    if (isRecord(replacement)) {
      options?.retired?.add(replacement);
    }
    return [next ?? retired];
  });
  return changed ? retained : messages;
}
