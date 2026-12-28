import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import { t } from "../../i18n/index.ts";
import { stripThinkingTags } from "../strip-thinking-tags.ts";
import type { NormalizedMessage } from "./chat-types.ts";
import { readHumanMentions } from "./human-mentions.ts";
import { normalizeMessage } from "./message-normalizer.ts";

const displayMarkdownCache = new WeakMap<NormalizedMessage, string>();

export function resolveMessageDisplayMarkdown(
  message: unknown,
  normalizedMessage: NormalizedMessage,
): string {
  const metadata = asNullableRecord(asNullableRecord(message)?.["__openclaw"]);
  if (metadata?.truncated === true && metadata.reason === "oversized") {
    return t("chat.messages.tooLargeToDisplay");
  }
  const cached = displayMarkdownCache.get(normalizedMessage);
  if (cached !== undefined) {
    return cached;
  }
  const markdown = normalizedMessage.content
    .flatMap((item) => (item.type === "text" ? (item.text ?? []) : []))
    .join("\n");
  const result =
    normalizedMessage.role.toLowerCase() === "assistant" ? stripThinkingTags(markdown) : markdown;
  displayMarkdownCache.set(normalizedMessage, result);
  return result;
}

export function prepareChatMessageRender(message: unknown) {
  const normalizedMessage = normalizeMessage(message);
  const displayMarkdown = resolveMessageDisplayMarkdown(message, normalizedMessage);
  const record = asNullableRecord(message);
  const metadata = asNullableRecord(record?.["__openclaw"]);
  let humanMentions: ReturnType<typeof readHumanMentions>;
  if ((record?.role === "user" || record?.role === "assistant") && metadata?.humanMentions) {
    const source =
      typeof record.content === "string"
        ? record.content
        : Array.isArray(record.content)
          ? record.content
              .flatMap((block: unknown) => {
                const item = asNullableRecord(block);
                return item?.type === "text" && typeof item.text === "string" ? [item.text] : [];
              })
              .join("\n")
          : null;
    if (source === displayMarkdown) {
      humanMentions = readHumanMentions(displayMarkdown, metadata.humanMentions);
    }
  }
  const sessionLinks: true | "status" =
    record?.role === "assistant" &&
    record.excludeFromContext === true &&
    metadata?.contextFreeCommand === true &&
    displayMarkdown.startsWith("🦞 OpenClaw ")
      ? "status"
      : true;
  return { message, normalizedMessage, displayMarkdown, humanMentions, sessionLinks };
}

export type ChatMessageRenderPreparation = ReturnType<typeof prepareChatMessageRender>;
