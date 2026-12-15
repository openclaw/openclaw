import { resolveSessionAgentId } from "../agents/agent-scope.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.js";
import { formatErrorMessage } from "../infra/errors.js";
import { stripExtractedFileImageMetadata } from "../media-understanding/extracted-file-images.js";
import { resolveFileExtractionLimits } from "../media-understanding/file-extraction-limits.js";
import { AttachmentTooLargeError } from "../media/attachment-processor.js";
import type { MediaFact } from "../media/media-facts.js";
import type { PromptImageOrderEntry } from "../media/prompt-image-order.js";
import { deleteMediaBuffer } from "../media/store.js";
import { DEVICE_FOLDER_ATTACHMENTS_UNSUPPORTED } from "../worker/node-workspace-protocol.js";
import { resolveChatAttachmentMaxBytes } from "./chat-attachment-policy.js";
import {
  type ChatAttachment,
  UnsupportedAttachmentError,
  parseMessageWithAttachments,
} from "./chat-attachments.js";
import { isNodeEventConnectionCurrent } from "./server-node-event-source.js";
import type { NodeEventContext, NodeEventHandlerOptions } from "./server-node-events-types.js";
import { resolveGatewayModelSupportsImages, resolveSessionModelRef } from "./session-utils.js";

export async function cleanupNodeEventMedia(
  media: Iterable<{ id: string }>,
  ctx: Pick<NodeEventContext, "logGateway">,
): Promise<void> {
  for (const { id } of media) {
    try {
      await deleteMediaBuffer(id);
    } catch (cleanupErr) {
      ctx.logGateway.warn(
        `Failed to cleanup orphaned media ${id}: ${formatErrorMessage(cleanupErr)}`,
      );
    }
  }
}

export async function prepareNodeAgentMedia({
  ctx,
  cfg,
  entry,
  sessionKey,
  message: originalMessage,
  normalizedAttachments,
  opts,
}: {
  ctx: NodeEventContext;
  cfg: OpenClawConfig;
  entry?: SessionEntry;
  sessionKey: string;
  message: string;
  normalizedAttachments: ChatAttachment[];
  opts?: NodeEventHandlerOptions;
}) {
  let message = originalMessage;
  let images: Awaited<ReturnType<typeof parseMessageWithAttachments>>["images"] = [];
  let imageOrder: PromptImageOrderEntry[] = [];
  let documents: MediaFact[] = [];
  let documentContext = "";
  let documentImages: typeof images = [];
  let offloadedRefs: Awaited<ReturnType<typeof parseMessageWithAttachments>>["offloadedRefs"] = [];
  if (!message && normalizedAttachments.length === 0) {
    return { error: "empty_message" } as const;
  }
  if (message.length > 20_000) {
    return { error: "message_too_large" } as const;
  }
  if (normalizedAttachments.length > 0) {
    const sessionAgentId = resolveSessionAgentId({ sessionKey, config: cfg });
    const modelRef = resolveSessionModelRef(cfg, entry, sessionAgentId);
    const supportsInlineImages = await resolveGatewayModelSupportsImages({
      loadGatewayModelCatalog: ctx.loadGatewayModelCatalog,
      loadGatewayModelCatalogSnapshot: ctx.loadGatewayModelCatalogSnapshot,
      agentId: sessionAgentId,
      provider: modelRef?.provider,
      model: modelRef?.model,
    });
    if (!(await isNodeEventConnectionCurrent(opts))) {
      return { error: "pairing_changed" } as const;
    }
    try {
      const parsed = await parseMessageWithAttachments(message, normalizedAttachments, {
        maxBytes: resolveChatAttachmentMaxBytes(cfg),
        log: ctx.logGateway,
        supportsInlineImages,
        ...(entry?.deviceFolder
          ? {
              acceptNonImage: false,
              imagesForModelOnly: { refusal: DEVICE_FOLDER_ATTACHMENTS_UNSUPPORTED },
            }
          : { acceptNonImage: resolveFileExtractionLimits(cfg) }),
      });
      if (!(await isNodeEventConnectionCurrent(opts))) {
        await cleanupNodeEventMedia(parsed.offloadedRefs ?? [], ctx);
        return { error: "pairing_changed" } as const;
      }
      message = parsed.message.trim();
      images = parsed.images;
      imageOrder = parsed.imageOrder;
      offloadedRefs = parsed.offloadedRefs;
      if (message.length > 20_000) {
        ctx.logGateway.warn(
          `agent.request message exceeds limit after attachment parsing (length=${message.length})`,
        );
        await cleanupNodeEventMedia(offloadedRefs, ctx);
        return { error: "message_too_large" } as const;
      }
      if (offloadedRefs.some((ref) => !ref.mimeType.startsWith("image/"))) {
        documents = parsed.media.filter((fact) => !fact.contentType?.startsWith("image/"));
        const { renderInboundDocumentContext } =
          await import("../media-understanding/file-context.js");
        const rendered = await renderInboundDocumentContext({
          cfg,
          ctx: { media: documents, Provider: "node" },
        });
        documentContext = rendered.text;
        if (supportsInlineImages) {
          documentImages = rendered.images.map(stripExtractedFileImageMetadata);
        }
      }
    } catch (err) {
      await cleanupNodeEventMedia(offloadedRefs, ctx);
      const reason =
        err instanceof AttachmentTooLargeError &&
        normalizedAttachments.some((a) => a.type !== "image" && !a.mimeType?.startsWith("image/"))
          ? "attachment_too_large"
          : (err instanceof UnsupportedAttachmentError && err.reason === "unsupported-non-image") ||
              formatErrorMessage(err) === DEVICE_FOLDER_ATTACHMENTS_UNSUPPORTED
            ? "unsupported_attachment_type"
            : "invalid_attachments";
      ctx.logGateway.warn(`agent.request attachment parse failed: ${formatErrorMessage(err)}`);
      return { error: reason } as const;
    }
  }

  if (!message && images.length === 0) {
    return { error: "empty_message" } as const;
  }

  return {
    images,
    offloadedRefs,
    agentContent: {
      ...(!message && !documentContext ? { gatewayImageOnlyTurn: true as const } : {}),
      message: documentContext ? [message, documentContext].join("\n\n") : message,
      images: documentImages.length ? [...images, ...documentImages] : images,
      imageOrder: documentImages.length
        ? [...imageOrder, ...documentImages.map(() => "inline" as const)]
        : imageOrder,
      ...(documents.length ? { media: documents } : {}),
    },
  };
}
