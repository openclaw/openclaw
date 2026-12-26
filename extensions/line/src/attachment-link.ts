import type { messagingApi } from "@line/bot-sdk";
import { uriAction } from "./actions.js";

const attachmentUrl = Symbol("line.attachmentUrl");

export function getLineAttachmentUrl(message: messagingApi.Message): string | undefined {
  return attachmentUrl in message && typeof message[attachmentUrl] === "string"
    ? message[attachmentUrl]
    : undefined;
}

export function intactLineAttachmentText(url: string): messagingApi.TextMessage {
  return Object.assign({ type: "text" as const, text: url }, { [attachmentUrl]: url });
}

export function createLineAttachmentLink(url: string, limit: number): messagingApi.Message {
  if (url.length <= limit) {
    return { type: "text", text: url };
  }
  const action = uriAction("Open attachment", url);
  if (action.type !== "uri") {
    return intactLineAttachmentText(url);
  }
  const message: messagingApi.TemplateMessage = {
    type: "template",
    altText: "Attachment",
    template: { type: "buttons", text: "Attachment", actions: [action] },
  };
  return Object.assign(message, { [attachmentUrl]: url });
}
