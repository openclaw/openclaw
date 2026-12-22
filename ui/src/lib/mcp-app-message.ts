import type { ContentBlock } from "@modelcontextprotocol/client";
import type { ApplicationContext } from "../app/context.ts";
import { t } from "../i18n/index.ts";
import { registerMcpAppEnglish } from "../i18n/locales/en-mcp-app.ts";
import {
  releaseChatAttachmentPayloads,
  registerChatAttachmentPayload,
  generateAttachmentId,
} from "../pages/chat/attachment-payload-store.ts";
import type { ChatPageHost } from "../pages/chat/chat-state-host.ts";
import {
  resolveChatAttachmentLimits,
  admitAttachmentFiles,
} from "../pages/chat/components/chat-attachment-admission.ts";
import { encodeTextAsDataUrl } from "../pages/chat/components/chat-attachment-text.ts";
import { chatAttachmentFromDataUrl } from "../pages/chat/components/chat-attachments.ts";
import { base64ToBytes } from "./bytes-base64.ts";
import type { ChatAttachment } from "./chat/chat-types.ts";
import { mcpAttachment, mcpAppMessageText } from "./mcp-app-message-content.ts";

registerMcpAppEnglish();

/** Translate only supported content; never drop an unknown block from a successful send. */
export function mcpAppMessageInput(
  content: ContentBlock[],
  context: Pick<ApplicationContext, "gateway">,
) {
  const text = mcpAppMessageText(content);
  const attachments: ChatAttachment[] = [];
  let bytes = 0;
  const attachFile = (file: File, dataUrl: () => string, fileName: string, origin?: "file") => {
    if (
      !admitAttachmentFiles(
        [file],
        resolveChatAttachmentLimits(context.gateway.snapshot.hello?.policy),
        bytes,
      ).length
    ) {
      throw new Error(t("mcpApp.errors.requestFailed"));
    }
    attachments.push(
      registerChatAttachmentPayload({
        attachment: {
          id: generateAttachmentId(),
          ...(origin ? { origin } : {}),
          mimeType: file.type,
          fileName,
          sizeBytes: file.size,
        },
        dataUrl: dataUrl(),
        file,
      }),
    );
    bytes += file.size;
  };
  const attachText = (value: string, title: string) =>
    attachFile(
      new File([value], title, { type: "text/plain" }),
      () => encodeTextAsDataUrl(value),
      title,
      "file",
    );
  try {
    for (const block of content) {
      const part = mcpAttachment(block);
      if (part === null) {
        throw new Error(t("mcpApp.errors.requestFailed"));
      }
      if (!part) {
        continue;
      }
      if (part.kind === "text") {
        attachText(part.value, part.name);
      } else if (part.kind === "binary") {
        const binary = base64ToBytes(part.value);
        const file = new File(
          [binary],
          part.name ?? (part.uri.split("/").at(-1) || t("mcpApp.resourceContent")),
          { type: part.mimeType || "application/octet-stream" },
        );
        attachFile(file, () => `data:${file.type};base64,${part.value}`, file.name);
      } else {
        const attachment = chatAttachmentFromDataUrl(
          `data:${part.mimeType};base64,${part.value}`,
          part.name ?? t("mcpApp.imageContent"),
          resolveChatAttachmentLimits(context.gateway.snapshot.hello?.policy),
          bytes,
        );
        if (!attachment) {
          throw new Error(t("mcpApp.errors.requestFailed"));
        }
        bytes += attachment.sizeBytes ?? 0;
        attachments.push(attachment);
      }
    }
    return { text, attachments, createdAt: Date.now() };
  } catch (error) {
    releaseChatAttachmentPayloads(attachments);
    throw error;
  }
}

export async function sendMcpAppActiveMessage(
  state: Pick<ChatPageHost, "handleSendChat">,
  context: ApplicationContext,
  content: ContentBlock[],
) {
  const turn = mcpAppMessageInput(content, context);
  let admitted = false;
  try {
    await state.handleSendChat(turn.text, {
      attachmentsOverride: turn.attachments,
      onOutboxAdmitted: () => {
        admitted = true;
      },
    });
    return admitted;
  } finally {
    if (!admitted) {
      releaseChatAttachmentPayloads(turn.attachments);
    }
  }
}
