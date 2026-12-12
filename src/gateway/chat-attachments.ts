import { MIMEType } from "node:util";
import { classifyAttachmentBytes } from "@openclaw/media-core/attachment-classify";
import { MAX_IMAGE_BYTES, type MediaKind } from "@openclaw/media-core/constants";
import {
  extensionForMime,
  getFileExtension,
  mimeTypeFromFilePath,
  HEADERLESS_CSV_MIME_TYPE,
  kindFromMime,
  normalizeMimeType,
} from "@openclaw/media-core/mime";
import type { Static } from "typebox";
import type { SchemaContract } from "../../packages/gateway-protocol/src/schema-contract.js";
import type { ChatAttachmentSchema } from "../../packages/gateway-protocol/src/schema/logs-chat.js";
import { formatErrorMessage, formatUncaughtError } from "../infra/errors.js";
import { WorkerTaskError } from "../infra/worker-task-pool.js";
import type { ImageContent } from "../llm/types.js";
import type { SubsystemLogger } from "../logging/subsystem.js";
import { AttachmentTooLargeError, prepareMediaAttachment } from "../media/attachment-processor.js";
import {
  ATTACHMENT_OFFLOAD_THRESHOLD_BYTES,
  isGenericContainerMime,
} from "../media/attachment-processor.runtime.js";
import type { MediaFact } from "../media/media-facts.js";
import { probeMediaFilesWithinBudget } from "../media/media-probe.js";
import type { PromptImageOrderEntry } from "../media/prompt-image-order.js";
import { sniffMimeFromBase64 } from "../media/sniff-mime-from-base64.js";
import { deleteMediaBuffer, saveMediaBuffer, type SavedMedia } from "../media/store.js";
import { DEFAULT_CHAT_ATTACHMENT_MAX_BYTES } from "./chat-attachment-policy.js";
import { registerMediaCleanupDrain } from "./server-media-cleanup-lifecycle.js";
import { SessionMutationAuthorizationChangedError } from "./session-mutation-authorization-error.js";
import { formatForLog } from "./ws-log.js";

export type ChatAttachment = SchemaContract<Omit<Static<typeof ChatAttachmentSchema>, "origin">> & {
  origin?: MediaFact["origin"];
};

export type ChatImageContent = ImageContent;

type InlineImageMetadata = {
  fileName?: string;
  sourceIndex: number;
  width?: number;
  height?: number;
};

// Upload metadata belongs to persistence, never the serialized model-facing image part.
const inlineImageMetadata = new WeakMap<ChatImageContent, InlineImageMetadata>();

export type OffloadedRef = {
  mediaRef: string;
  id: string;
  path: string;
  kind: MediaKind;
  mimeType: string;
  label: string;
  origin?: MediaFact["origin"];
  sizeBytes: number;
  sourceIndex: number;
  durationMs?: number;
  width?: number;
  height?: number;
};

function projectOffloadedMediaFact(ref: OffloadedRef, durable: boolean): MediaFact {
  const fact: MediaFact = {
    ...(durable ? {} : { path: ref.path }),
    url: durable ? `media://inbound/${ref.id}` : ref.mediaRef,
    contentType: ref.mimeType,
    kind: ref.kind,
    fileName: ref.label,
    ...(ref.origin ? { origin: ref.origin } : {}),
    sizeBytes: ref.sizeBytes,
  };
  for (const field of ["durationMs", "width", "height"] as const) {
    // Durable facts preserve measured zeroes; parsed input retains its existing omission policy.
    if (durable ? ref[field] !== undefined : ref[field]) {
      fact[field] = ref[field];
    }
  }
  if (durable && !ref.mimeType.startsWith("image/")) {
    fact.hydrationSuppressed = true;
  }
  return fact;
}

/** Deletes prepared inbound files that never reached a durable owner. */
export async function discardPreparedInboundMedia(
  refs: readonly Pick<OffloadedRef, "id">[],
  log?: { warn: (message: string) => void },
): Promise<void> {
  const deletion = Promise.allSettled(refs.map((ref) => deleteMediaBuffer(ref.id, "inbound")));
  // Request cleanup can detach after ACK or rejection; shutdown still owns its file removals.
  registerMediaCleanupDrain(deletion.then(() => undefined));
  const results = await deletion;
  for (const [index, result] of results.entries()) {
    if (result.status === "rejected" && log) {
      log.warn(
        `failed to discard prepared inbound media ${refs[index]?.id}: ${formatErrorMessage(result.reason)}`,
      );
    }
  }
}

type AttachmentLog = {
  info?: (message: string) => void;
  warn: (message: string) => void;
};

type NormalizedAttachment = {
  label: string;
  mime: string;
  base64: string;
};

export const INLINE_IMAGE_DURABLE_OMISSION_MARKER =
  "[image attachment omitted: durable managed media claim unavailable]";

type PersistInboundImagesResult = {
  entries: Array<{
    id: string;
    path: string;
    sourceIndex: number;
    imageKind?: PromptImageOrderEntry;
    fact: MediaFact;
  }>;
  omission: "none" | "inline-image-save-failed";
};

const TEXT_ONLY_OFFLOAD_LIMIT = 10;
const MAX_CHAT_ATTACHMENT_MEDIA_PROBES = 8;
const CHAT_ATTACHMENT_MEDIA_PROBE_CONCURRENCY = 2;
const CHAT_ATTACHMENT_MEDIA_PROBE_BUDGET_MS = 3000;

async function enrichOffloadedMediaMetadata(refs: OffloadedRef[]): Promise<void> {
  const candidates = refs.flatMap((ref) => {
    const kind = kindFromMime(ref.mimeType);
    return kind === "audio" || kind === "video" ? [{ kind, ref }] : [];
  });
  const metadata = await probeMediaFilesWithinBudget(
    candidates.map(({ kind, ref }) => ({ filePath: ref.path, kind })),
    {
      budgetMs: CHAT_ATTACHMENT_MEDIA_PROBE_BUDGET_MS,
      concurrency: CHAT_ATTACHMENT_MEDIA_PROBE_CONCURRENCY,
      maxProbes: MAX_CHAT_ATTACHMENT_MEDIA_PROBES,
    },
  );
  for (const [index, candidate] of candidates.entries()) {
    Object.assign(candidate.ref, metadata[index]);
  }
}

export function logAttachmentFailure(
  log: Pick<SubsystemLogger, "error">,
  label: string,
  err: unknown,
): void {
  const primary = formatUncaughtError(err);
  const cause = err instanceof Error ? err.cause : undefined;
  const causeText = cause === undefined ? "" : formatUncaughtError(cause);
  log.error(label, {
    error: !causeText || causeText === primary ? primary : `${primary}\nCaused by: ${causeText}`,
    consoleMessage: `${label}: ${formatForLog(err)}`,
  });
}

export function stripImageMediaMarkers(message: string, refs: readonly OffloadedRef[]): string {
  return refs.reduce((projected, ref) => {
    const marker = ref.mimeType.startsWith("image/") ? `\n[media attached: ${ref.mediaRef}]` : "";
    const index = marker ? projected.lastIndexOf(marker) : -1;
    return index < 0
      ? projected
      : projected.slice(0, index) + projected.slice(index + marker.length);
  }, message);
}

export async function persistInboundImagesForTranscript(params: {
  images: ChatImageContent[];
  offloadedRefs: OffloadedRef[];
  log: Pick<AttachmentLog, "warn">;
  logContext: string;
  assertCurrent?: () => void;
}): Promise<PersistInboundImagesResult> {
  const entries: PersistInboundImagesResult["entries"] = [];
  let omission: PersistInboundImagesResult["omission"] = "none";
  try {
    for (const [imageIndex, image] of params.images.entries()) {
      const metadata = inlineImageMetadata.get(image);
      try {
        params.assertCurrent?.();
        const saved = await saveMediaBuffer(
          Buffer.from(image.data, "base64"),
          image.mimeType,
          "inbound",
          undefined,
          metadata?.fileName,
          undefined,
          { assertCommitAllowed: params.assertCurrent },
        );
        entries.push({
          id: saved.id,
          path: saved.path,
          sourceIndex: metadata?.sourceIndex ?? imageIndex,
          imageKind: "inline",
          fact: {
            url: `media://inbound/${saved.id}`,
            contentType: saved.contentType ?? image.mimeType,
            kind: "image",
            ...(metadata?.fileName ? { fileName: metadata.fileName } : {}),
            sizeBytes: saved.size,
            width: metadata?.width,
            height: metadata?.height,
          },
        });
      } catch (err) {
        // An ended input admission is not a best-effort image omission.
        if (err instanceof SessionMutationAuthorizationChangedError) {
          throw err;
        }
        params.assertCurrent?.();
        omission = "inline-image-save-failed";
        params.log.warn(
          `${params.logContext}: failed to persist inbound image (${image.mimeType}): ${formatErrorMessage(err)}`,
        );
      }
    }

    params.assertCurrent?.();
  } catch (error) {
    await discardPreparedInboundMedia(entries, params.log);
    throw error;
  }

  for (const ref of params.offloadedRefs) {
    const fact = projectOffloadedMediaFact(ref, true);
    entries.push({
      id: ref.id,
      path: ref.path,
      sourceIndex: ref.sourceIndex,
      ...(ref.mimeType.startsWith("image/") ? { imageKind: "offloaded" as const } : {}),
      fact,
    });
  }
  entries.sort((left, right) => left.sourceIndex - right.sourceIndex);
  return { entries, omission };
}

type UnsupportedAttachmentReason =
  | "empty-payload"
  | "text-only-image"
  | "unsupported-non-image"
  | "non-image-too-large-for-sandbox";

export class UnsupportedAttachmentError extends Error {
  readonly reason: UnsupportedAttachmentReason;
  constructor(reason: UnsupportedAttachmentReason, message: string) {
    super(message);
    this.name = "UnsupportedAttachmentError";
    this.reason = reason;
  }
}

export class MediaOffloadError extends Error {
  override readonly cause: unknown;
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "MediaOffloadError";
    this.cause = options?.cause;
  }
}

function ensureExtension(label: string, mime: string): string {
  if (/\.[a-zA-Z0-9]+$/.test(label)) {
    return label;
  }
  const ext = extensionForMime(mime) ?? "";
  return ext ? `${label}${ext}` : label;
}

function hasHeaderlessCsvDeclaration(mime: string): boolean {
  try {
    const declared = new MIMEType(mime);
    return (
      declared.essence === "text/csv" && declared.params.get("header")?.toLowerCase() === "absent"
    );
  } catch {
    return false;
  }
}

function normalizeAttachment(att: ChatAttachment, idx: number): NormalizedAttachment {
  const mime = att.mimeType ?? "";
  const content = att.content;
  const label = att.fileName || att.type || `attachment-${idx + 1}`;

  if (typeof content !== "string") {
    throw new Error(`attachment ${label}: content must be base64 string`);
  }
  let base64 = content.trim();
  // Inspect metadata only; never capture a multi-megabyte payload in a regex.
  const commaIndex = base64.startsWith("data:") ? base64.indexOf(",") : -1;
  if (commaIndex >= 0 && /^data:[^;,]+;base64$/.test(base64.slice(0, commaIndex))) {
    base64 = base64.slice(commaIndex + 1);
  }
  return { label, mime, base64 };
}

// Covers file-type's signature window without decoding the whole payload.
const IMAGE_SIGNATURE_BASE64_CHARS = 8192;

/** Refuses the whole batch before any attachment is probed or saved. */
async function assertImagesForModel(
  attachments: readonly (ChatAttachment | undefined)[],
  refusal: string,
  supportsImages: () => Promise<boolean>,
): Promise<void> {
  for (const [idx, att] of attachments.entries()) {
    if (!att) {
      continue;
    }
    if (att.videoUploadId !== undefined) {
      throw new Error(refusal);
    }
    const { base64 } = normalizeAttachment(att, idx);
    const prefix = base64.slice(0, IMAGE_SIGNATURE_BASE64_CHARS);
    if (base64.length > 0 && !(await sniffMimeFromBase64(prefix))?.startsWith("image/")) {
      throw new Error(refusal);
    }
  }
  if (attachments.some(Boolean) && !(await supportsImages())) {
    throw new Error(refusal);
  }
}

export async function parseMessageWithAttachments(
  message: string,
  attachments: ChatAttachment[] | undefined,
  opts?: {
    maxBytes?: number;
    log?: AttachmentLog;
    supportsImages?: boolean | (() => Promise<boolean>);
    claimVideo?: (id: string) => Promise<SavedMedia & { contentType: string }>;
    supportsInlineImages?: boolean;
    acceptNonImage?: boolean | { allowedMimes: ReadonlySet<string>; maxBytes: number };
    /** Ephemeral image-only callers keep bounded image bytes in their request, not the media store. */
    imageStorage?: "inline";
    /**
     * Sessions that cannot receive staged files accept only images the model reads. The bytes
     * decide, before anything is probed or saved; anything else is refused with this message.
     */
    imagesForModelOnly?: { refusal: string };
    signal?: AbortSignal;
    assertCurrent?: () => void;
  },
): Promise<{
  message: string;
  images: ChatImageContent[];
  imageOrder: PromptImageOrderEntry[];
  media: MediaFact[];
  offloadedRefs: OffloadedRef[];
}> {
  const maxBytes = opts?.maxBytes ?? DEFAULT_CHAT_ATTACHMENT_MAX_BYTES;
  const log = opts?.log;
  const supportsInlineImages = opts?.supportsInlineImages !== false;
  const acceptNonImage = opts?.acceptNonImage ?? true;
  const supportsImagesOption = opts?.supportsImages;
  let resolvedSupportsImages =
    typeof supportsImagesOption === "boolean" ? supportsImagesOption : undefined;
  const resolveSupportsImages = async (): Promise<boolean> => {
    if (resolvedSupportsImages !== undefined) {
      return resolvedSupportsImages;
    }
    resolvedSupportsImages =
      typeof supportsImagesOption === "function" ? await supportsImagesOption() : true;
    return resolvedSupportsImages;
  };

  if (!attachments || attachments.length === 0) {
    return {
      message,
      images: [],
      imageOrder: [],
      media: [],
      offloadedRefs: [],
    };
  }

  const images: ChatImageContent[] = [];
  const imageOrder: PromptImageOrderEntry[] = [];
  const offloadedRefs: OffloadedRef[] = [];
  let updatedMessage = message;
  let textOnlyImageOffloadCount = 0;
  const savedMediaIds: string[] = [];
  // Every attachment is validated before any of them is claimed or saved.
  const commits: (() => Promise<void>)[] = [];

  try {
    opts?.assertCurrent?.();
    if (opts?.imagesForModelOnly) {
      await assertImagesForModel(
        attachments,
        opts.imagesForModelOnly.refusal,
        resolveSupportsImages,
      );
    }
    for (const [idx, att] of attachments.entries()) {
      if (!att) {
        continue;
      }

      if (att.videoUploadId !== undefined) {
        const { claimVideo } = opts ?? {};
        if (!claimVideo) {
          throw new Error("This entry point cannot accept a video upload.");
        }
        const videoUploadId = att.videoUploadId;
        commits.push(async () => {
          const saved = await claimVideo(videoUploadId);
          savedMediaIds.push(saved.id);
          const mediaRef = `media://inbound/${saved.id}`;
          offloadedRefs.push({
            id: saved.id,
            path: saved.path,
            mediaRef,
            kind: "video",
            mimeType: saved.contentType,
            sizeBytes: saved.size,
            label: att.fileName ?? "Video",
            sourceIndex: idx,
          });
          updatedMessage += "\n[media attached: " + mediaRef + "]";
        });
        continue;
      }
      const { base64: b64, label, mime } = normalizeAttachment(att, idx);

      if (b64.length === 0) {
        throw new UnsupportedAttachmentError("empty-payload", `attachment ${label}: empty payload`);
      }
      const prepared = await prepareMediaAttachment(
        { base64: b64, label, mime, imageStorage: opts?.imageStorage },
        maxBytes,
        opts?.signal,
      );
      const { sizeBytes, mime: finalMime } = prepared;
      const providedMime = normalizeMimeType(mime);

      if (providedMime && !isGenericContainerMime(providedMime) && finalMime !== providedMime) {
        log?.warn(`attachment ${label}: mime mismatch (${providedMime} -> ${finalMime})`);
      }

      const isImage = finalMime.startsWith("image/");
      const shouldForceImageOffload = isImage && !(await resolveSupportsImages());
      opts?.signal?.throwIfAborted();
      opts?.assertCurrent?.();
      if (isImage && !supportsInlineImages && !shouldForceImageOffload) {
        throw new UnsupportedAttachmentError(
          "text-only-image",
          `attachment ${label}: active model does not accept image inputs`,
        );
      }
      if (!isImage && !acceptNonImage) {
        throw new UnsupportedAttachmentError(
          "unsupported-non-image",
          `attachment ${label}: non-image attachments (${finalMime}) are not supported on this entrypoint`,
        );
      }
      if (!isImage && typeof acceptNonImage === "object") {
        if (sizeBytes > acceptNonImage.maxBytes) {
          throw new AttachmentTooLargeError(
            `attachment ${label}: exceeds size limit (${sizeBytes} > ${acceptNonImage.maxBytes} bytes)`,
          );
        }
        const documentType = normalizeMimeType(finalMime);
        const namedType =
          att.fileName && getFileExtension(att.fileName)
            ? mimeTypeFromFilePath(att.fileName)
            : documentType;
        // The extension hands us untrusted names and MIME hints. Only allow readable
        // documents, with a matching signature or text content independent of hints.
        const bytes = prepared.buffer
          ? Buffer.from(
              prepared.buffer.buffer,
              prepared.buffer.byteOffset,
              prepared.buffer.byteLength,
            )
          : Buffer.from(b64, "base64");
        const signature = await classifyAttachmentBytes({ buffer: bytes.subarray(0, 8192) });
        if (
          !documentType ||
          !acceptNonImage.allowedMimes.has(documentType) ||
          namedType !== documentType ||
          !(documentType === "application/pdf"
            ? signature.mime === documentType
            : (documentType.startsWith("text/") || documentType === "application/json") &&
              signature.class === "text" &&
              !bytes.subarray(0, 2).equals(Buffer.from("#!")))
        ) {
          throw new UnsupportedAttachmentError(
            "unsupported-non-image",
            `attachment ${label}: unsupported document type`,
          );
        }
      }
      // Agent-side hydration (loadImageFromRef via optimizeAndClampImage / GIF
      // direct compare) caps at MAX_IMAGE_BYTES. Accepting images above that
      // would offload a file the runner later drops to null — a successful
      // response with a silently missing image. Reject here so the client
      // sees an explicit 4xx. Non-image attachments keep the full maxBytes
      // ceiling because their host path (media facts → Read/Bash) doesn't
      // load into the model.
      if (isImage && sizeBytes > MAX_IMAGE_BYTES) {
        throw new Error(
          `attachment ${label}: image exceeds size limit (${sizeBytes} > ${MAX_IMAGE_BYTES} bytes)`,
        );
      }

      if (shouldForceImageOffload && textOnlyImageOffloadCount >= TEXT_ONLY_OFFLOAD_LIMIT) {
        commits.push(async () => {
          log?.warn(
            `attachment ${label}: dropping image because text-only offload limit ` +
              `${TEXT_ONLY_OFFLOAD_LIMIT} was reached`,
          );
          updatedMessage += "\n[image attachment omitted: text-only attachment limit reached]";
        });
        continue;
      }
      if (shouldForceImageOffload) {
        textOnlyImageOffloadCount++;
      }

      const shouldOffload =
        shouldForceImageOffload ||
        !isImage ||
        (opts?.imageStorage !== "inline" && sizeBytes > ATTACHMENT_OFFLOAD_THRESHOLD_BYTES);

      if (!shouldOffload) {
        const image: ChatImageContent = {
          type: "image",
          data: b64,
          mimeType: finalMime,
        };
        inlineImageMetadata.set(image, {
          ...(att.fileName ? { fileName: att.fileName } : {}),
          sourceIndex: idx,
          width: prepared.width,
          height: prepared.height,
        });
        commits.push(async () => {
          images.push(image);
          imageOrder.push("inline");
        });
        continue;
      }

      commits.push(async () => {
        const bytes = prepared.buffer;
        const buffer = bytes
          ? Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
          : Buffer.from(b64, "base64");

        let savedMedia: SavedMedia;
        let mediaRef: string;
        try {
          const labelWithExt = ensureExtension(label, finalMime);
          savedMedia = await saveMediaBuffer(
            buffer,
            finalMime,
            "inbound",
            maxBytes,
            labelWithExt,
            undefined,
            { assertCommitAllowed: opts?.assertCurrent },
          );
          mediaRef = `media://inbound/${savedMedia.id}`;
        } catch (err) {
          if (err instanceof SessionMutationAuthorizationChangedError) {
            throw err;
          }
          opts?.assertCurrent?.();
          throw new MediaOffloadError(
            `[Gateway Error] Failed to save intercepted media to disk: ${formatErrorMessage(err)}`,
            { cause: err },
          );
        }

        savedMediaIds.push(savedMedia.id);

        updatedMessage += `\n[media attached: ${mediaRef}]`;
        log?.info?.(
          shouldForceImageOffload
            ? `[Gateway] Offloaded image for text-only model. Saved: ${mediaRef}`
            : `[Gateway] Offloaded attachment (${finalMime}). Saved: ${mediaRef}`,
        );

        const offloaded: OffloadedRef = {
          mediaRef,
          id: savedMedia.id,
          path: savedMedia.path,
          kind: kindFromMime(finalMime) ?? "unknown",
          mimeType:
            finalMime === "text/csv" && hasHeaderlessCsvDeclaration(mime)
              ? HEADERLESS_CSV_MIME_TYPE
              : finalMime,
          label,
          sizeBytes,
          sourceIndex: idx,
          ...(att.origin === "paste" || att.origin === "file" ? { origin: att.origin } : {}),
        };
        for (const field of ["durationMs", "width", "height"] as const) {
          // Only byte-derived image geometry is authoritative; absent metadata stays unknown.
          const value = isImage && field !== "durationMs" ? prepared[field] : att[field];
          if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
            offloaded[field] = value;
          }
        }
        offloadedRefs.push(offloaded);
        if (isImage) {
          imageOrder.push("offloaded");
        }
      });
    }
    for (const commit of commits) {
      await commit();
    }
    await enrichOffloadedMediaMetadata(offloadedRefs);
    opts?.assertCurrent?.();
  } catch (err) {
    if (savedMediaIds.length > 0) {
      await Promise.allSettled(savedMediaIds.map((id) => deleteMediaBuffer(id, "inbound")));
    }
    if (err instanceof WorkerTaskError && err !== opts?.signal?.reason) {
      if (err.code === "failed") {
        throw new Error(err.message, { cause: err });
      }
      throw new MediaOffloadError(
        `[Gateway Error] Failed to prepare attachments: ${formatErrorMessage(err)}`,
        { cause: err },
      );
    }
    throw err;
  }

  return {
    message: updatedMessage !== message ? updatedMessage.trimEnd() : message,
    images,
    imageOrder,
    media: offloadedRefs.map((ref) => projectOffloadedMediaFact(ref, false)),
    offloadedRefs,
  };
}
