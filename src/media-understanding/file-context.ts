import {
  attachmentClassFromMime,
  type AttachmentClassification,
} from "@openclaw/media-core/attachment-classify";
import { mimeTypeFromFilePath, normalizeMimeType } from "@openclaw/media-core/mime";
import { isMediaUnderstandingSkipError } from "../../packages/media-understanding-common/src/errors.js";
import {
  applyAttachmentMarkerBudget,
  type AttachmentContextBlock,
} from "../../packages/media-understanding-common/src/format.js";
import type { MsgContext } from "../auto-reply/templating.js";
import type { OpenClawConfig } from "../config/types.js";
import { logVerbose, shouldLogVerbose } from "../globals.js";
import { renderFileContextBlock } from "../media/file-context.js";
import { extractFileContentFromBuffer } from "../media/input-files.js";
import type { MediaFact } from "../media/media-facts.js";
import { classifyMediaReferenceSource } from "../media/media-reference.js";
import { resolveAttachmentKind } from "./attachments.normalize.js";
import type { ExtractedFileImage } from "./extracted-file-images.js";
import {
  type FileAttachmentOutcome,
  isSkippedFileOutcome,
  renderFileAttachmentOutcome,
  resolveFileExtractionOutcome,
  sanitizeMimeType,
} from "./file-attachment-outcomes.js";
import {
  type FileExtractionLimits,
  resolveFileExtractionLimits,
} from "./file-extraction-limits.js";
import {
  createMediaAttachmentCache,
  createScopedMediaAttachmentCache,
  normalizeMediaAttachments,
} from "./runner.attachments.js";
import type { MediaAttachment } from "./types.js";

function attachmentUrlDisplayName(url: string): string | undefined {
  try {
    const base = new URL(url).pathname.split("/").findLast((segment) => segment.length > 0);
    return base || undefined;
  } catch {
    return undefined;
  }
}

export async function extractFileContext(params: {
  attachments: ReturnType<typeof normalizeMediaAttachments>;
  cache: ReturnType<typeof createMediaAttachmentCache>;
  cfg: OpenClawConfig;
  limits: FileExtractionLimits;
  skipAttachmentIndexes?: Set<number>;
  assertCurrent?: () => void;
  signal?: AbortSignal;
  selfServePathsEnabled: boolean;
}) {
  const { attachments, cache, cfg, limits, skipAttachmentIndexes } = params;
  async function classifyFileAttachment(attachment: MediaAttachment): Promise<{
    outcome: FileAttachmentOutcome;
    filename?: string;
    mimeType?: string;
  }> {
    const assertCurrent = params.assertCurrent;
    assertCurrent?.();
    const attachmentFilename =
      attachment.path ?? (attachment.url ? attachmentUrlDisplayName(attachment.url) : undefined);
    const displayFilename = attachment.fileName ?? attachmentFilename;
    if (skipAttachmentIndexes?.has(attachment.index)) {
      return { outcome: { kind: "claimed-elsewhere" } };
    }
    const extensionMime = mimeTypeFromFilePath(attachmentFilename);
    const forcedTextMime =
      attachmentClassFromMime(extensionMime) === "text" ? extensionMime : undefined;
    const kind = forcedTextMime ? "document" : resolveAttachmentKind(attachment);
    if (!forcedTextMime && (kind === "image" || kind === "video" || kind === "audio")) {
      return { outcome: { kind: "claimed-elsewhere" } };
    }
    if (
      !limits.allowUrl &&
      attachment.url &&
      !attachment.path &&
      !classifyMediaReferenceSource(attachment.url).isMediaStoreUrl
    ) {
      if (shouldLogVerbose()) {
        logVerbose(`media: file attachment skipped (url disabled) index=${attachment.index}`);
      }
      return { outcome: { kind: "url-sources-disabled" }, filename: displayFilename };
    }
    let bufferResult: Awaited<ReturnType<typeof cache.getBuffer>>;
    try {
      bufferResult = await cache.getBuffer({
        attachmentIndex: attachment.index,
        maxBytes: limits.maxBytes,
        timeoutMs: limits.timeoutMs,
        signal: params.signal,
      });
    } catch (err) {
      if (shouldLogVerbose()) {
        logVerbose(`media: file attachment skipped (buffer): ${String(err)}`);
      }
      if (isMediaUnderstandingSkipError(err) && err.reason === "maxBytes") {
        return {
          outcome: { kind: "too-large", limitBytes: limits.maxBytes },
          filename: displayFilename,
        };
      }
      return { outcome: { kind: "read-failure" }, filename: displayFilename };
    }
    assertCurrent?.();
    const filename = attachment.fileName ?? bufferResult.fileName;
    const classification: AttachmentClassification = bufferResult.classification;
    const mimeType = sanitizeMimeType(classification.mime);
    const binaryMime = sanitizeMimeType(normalizeMimeType(attachment.mime)) ?? mimeType;
    const selfServeLocalPath = bufferResult.localPath;
    if (
      classification.class !== "text" &&
      !(classification.class === "document" && classification.mime === "application/pdf")
    ) {
      if (limits.allowedMimesConfigured && !(mimeType && limits.allowedMimes.has(mimeType))) {
        return {
          outcome: { kind: "policy-rejected", mime: mimeType ?? binaryMime },
          filename,
          mimeType: mimeType ?? binaryMime,
        };
      }
      return {
        outcome: {
          kind: "unsupported-format",
          mime: binaryMime,
          ...(selfServeLocalPath ? { localPath: selfServeLocalPath } : {}),
        },
        filename,
        mimeType: binaryMime,
      };
    }
    if (
      classification.class === "text" &&
      attachment.mime &&
      normalizeMimeType(attachment.mime) !== classification.mime
    ) {
      logVerbose(
        `media: MIME override from "${attachment.mime}" to "${classification.mime}" for index=${attachment.index}`,
      );
    }
    if (!mimeType) {
      if (shouldLogVerbose()) {
        logVerbose(`media: file attachment skipped (unknown mime) index=${attachment.index}`);
      }
      return { outcome: { kind: "unsupported-format" }, filename };
    }
    const allowedMimes = new Set(limits.allowedMimes);
    if (!limits.allowedMimesConfigured && classification.class === "text") {
      allowedMimes.add(mimeType);
    }
    if (!allowedMimes.has(mimeType)) {
      if (shouldLogVerbose()) {
        logVerbose(
          `media: file attachment skipped (unsupported mime ${mimeType}) index=${attachment.index}`,
        );
      }
      const outcome: FileAttachmentOutcome = limits.allowedMimesConfigured
        ? { kind: "policy-rejected", mime: mimeType }
        : {
            kind: "unsupported-format",
            mime: mimeType,
            ...(selfServeLocalPath ? { localPath: selfServeLocalPath } : {}),
          };
      return { outcome, filename, mimeType };
    }
    let extracted: Awaited<ReturnType<typeof extractFileContentFromBuffer>>;
    try {
      const { allowedMimesConfigured: _allowedMimesConfigured, ...baseLimits } = limits;
      extracted = await extractFileContentFromBuffer({
        buffer:
          mimeType === "application/pdf" ? Buffer.from(bufferResult.buffer) : bufferResult.buffer,
        filename: bufferResult.fileName,
        limits: { ...baseLimits, allowedMimes },
        config: cfg,
        classification,
        mimeType: attachment.mime,
        signal: params.signal,
      });
    } catch (err) {
      if (shouldLogVerbose()) {
        logVerbose(`media: file attachment skipped (extract): ${String(err)}`);
      }
      return { outcome: { kind: "read-failure" }, filename, mimeType };
    }
    assertCurrent?.();
    return {
      outcome: resolveFileExtractionOutcome({
        text: extracted?.text?.trimEnd(),
        images: extracted?.images,
        metadata: extracted?.metadata,
      }),
      filename,
      mimeType,
    };
  }

  const blocks: AttachmentContextBlock[] = [];
  const images: ExtractedFileImage[] = [];
  const localPathSelfServeUpgrades: Array<{
    attachmentIndex: number;
    fallback: string;
    render: (path?: string) => string | undefined;
  }> = [];
  for (const attachment of attachments) {
    const { outcome, filename, mimeType } = await classifyFileAttachment(attachment).finally(() =>
      cache.releaseBuffer(attachment.index),
    );
    params.assertCurrent?.();
    if (outcome.kind === "extracted" || outcome.kind === "rendered-to-images") {
      images.push(
        ...outcome.images.map((image) => ({
          ...image,
          attachmentIndex: attachment.index,
        })),
      );
    }
    const blockText = renderFileAttachmentOutcome(outcome, {
      selfServeLocalPath: params.selfServePathsEnabled ? undefined : false,
    });
    if (blockText === null) {
      continue;
    }
    const renderBlock = (content: string) =>
      renderFileContextBlock({
        filename,
        fallbackName: `file-${attachment.index + 1}`,
        mimeType,
        content,
      });
    const text = renderBlock(blockText);
    blocks.push({
      text,
      consumesMarkerBudget: isSkippedFileOutcome(outcome),
    });
    if (outcome.kind === "unsupported-format" && outcome.localPath) {
      const fallback = renderFileAttachmentOutcome(outcome, { selfServeLocalPath: false });
      const selfServe = renderFileAttachmentOutcome(outcome);
      if (fallback && selfServe) {
        localPathSelfServeUpgrades.push({
          attachmentIndex: attachment.index,
          fallback: renderBlock(fallback),
          render: (path) => {
            const rendered = renderFileAttachmentOutcome(
              outcome,
              path ? { selfServeLocalPath: path } : undefined,
            );
            return rendered ? renderBlock(rendered) : undefined;
          },
        });
      }
    }
  }
  return { blocks, images, localPathSelfServeUpgrades };
}

export async function prepareFileContextFromMedia(params: {
  media: readonly MediaFact[];
  config: OpenClawConfig;
  workspaceDir: string;
  channelId?: string;
  accountId?: string;
  maxChars: number;
  assertCurrent: () => void;
  signal?: AbortSignal;
}) {
  return await renderInboundDocumentContext({
    ctx: {
      media: [...params.media],
      Provider: params.channelId,
      AccountId: params.accountId,
    },
    cfg: params.config,
    workspaceDir: params.workspaceDir,
    maxChars: params.maxChars,
    assertCurrent: params.assertCurrent,
    signal: params.signal,
  });
}

export type InboundDocumentContext = { text: string; images: ExtractedFileImage[] };

export async function renderInboundDocumentContext(params: {
  ctx: MsgContext;
  cfg: OpenClawConfig;
  workspaceDir?: string;
  maxChars?: number;
  assertCurrent?: () => void;
  signal?: AbortSignal;
}): Promise<InboundDocumentContext> {
  params.assertCurrent?.();
  const { ctx, cfg } = params;
  const limits = resolveFileExtractionLimits(cfg);
  const attachments = normalizeMediaAttachments(ctx);
  const cache = createScopedMediaAttachmentCache(attachments, params);
  try {
    const context = await extractFileContext({
      attachments,
      cache,
      cfg,
      limits:
        params.maxChars === undefined
          ? limits
          : { ...limits, maxChars: Math.min(limits.maxChars, params.maxChars) },
      selfServePathsEnabled: false,
      assertCurrent: params.assertCurrent,
      signal: params.signal,
    });
    params.assertCurrent?.();
    return {
      text: applyAttachmentMarkerBudget(context.blocks).join("\n\n"),
      images: context.images,
    };
  } finally {
    await cache.cleanup();
  }
}
