import { sanitizeForPlainText } from "openclaw/plugin-sdk/channel-outbound";
import {
  chunkTextForOutbound,
  sanitizeAssistantVisibleText,
} from "openclaw/plugin-sdk/text-chunking";

const fileNote = "(file not sent because this chat only supports links)";
export function ircLink(url: string) {
  return /^https?:\/\//i.test(url.trim()) && URL.canParse(url) ? url : fileNote;
}

export function sanitizeIrcAssistantText(text: string): string {
  return sanitizeForPlainText(sanitizeAssistantVisibleText(text));
}

export const ircOutboundBaseAdapter = {
  deliveryMode: "direct" as const,
  chunker: chunkTextForOutbound,
  chunkerMode: "markdown" as const,
  textChunkLimit: 350,
  sanitizeText: ({ text }: { text: string }) => sanitizeIrcAssistantText(text),
};
