import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import timers from "node:timers/promises";
import { maxBytesForKind, mediaKindFromMime } from "@openclaw/media-core/constants";
import { mimeTypeFromFilePath, normalizeMimeType } from "@openclaw/media-core/mime";
import { hasHttpUrlPrefix } from "@openclaw/net-policy/url-protocol";
import { extractErrorCode } from "@openclaw/normalization-core/error-coercion";
import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { asNonNegativeFiniteNumber } from "@openclaw/normalization-core/number-coercion";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { WorkerTaskError } from "@openclaw/worker-runtime";
import type { ReplyMediaFailureCode } from "../auto-reply/reply-payload.js";
import { getRuntimeConfig } from "../config/config.js";
import { resolveStateDir } from "../config/paths.js";
import { readSessionTranscriptAnchorsAsync } from "../config/sessions/session-transcript-anchor-read.js";
import { isSessionTranscriptProjectionUnavailableError } from "../config/sessions/session-transcript-projection-error.js";
import { resolveDeliveryQueueStateEnv } from "../infra/delivery-queue-sqlite.js";
import { openLocalFileSafely, readLocalFileSafely } from "../infra/fs-safe.js";
import { loadPendingSessionDeliveries } from "../infra/session-delivery-queue-storage.js";
import { hasSqliteWorkerOutcomeUnknown } from "../infra/sqlite-worker-contract.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { confirmCadMime, isCadDocumentMime, isCadFileName } from "../media/cad-media.js";
import { WEBCHAT_LOCAL_MEDIA_MAX_BYTES } from "../media/configured-max-bytes.js";
import type { OutboundMediaAccess } from "../media/load-options.js";
import { readLocalMediaFile } from "../media/local-media-access.js";
import { resolveLocalMediaPath } from "../media/local-media-path.js";
import { createImageProcessor, getImageMetadata } from "../media/media-services.js";
import { confirmPatchMime, isPatchFileName, PATCH_MIME } from "../media/patch-media.js";
import {
  PlaybackInspectionBusyError,
  replacePlaybackFileExtension,
  resolvePlaybackMetadataForSource,
  resolvePlaybackTranscode,
} from "../media/playback-transcode.js";
import { MEDIA_MAX_BYTES, saveMediaBuffer } from "../media/store.js";
import { unlinkIfExists } from "../media/temp-files.js";
import {
  isIncognitoSessionKey,
  normalizeAgentId,
  parseAgentSessionKey,
} from "../routing/session-key.js";
import { readAssistantDisplayContent } from "../shared/assistant-display-content.js";
import {
  captureChannelReadScope,
  withChannelReadAuthority,
} from "../shared/channel-read-authority.js";
import { normalizeChatImageRenditionWidth } from "../shared/chat-image-renditions.js";
import { captureOpenClawStateWorkerContext } from "../state/openclaw-state-worker-context.js";
import {
  assertArtifactDownloadGrantCurrent,
  resolveArtifactDownloadGrant,
  retainArtifactDownloadStream,
} from "./artifact-download-grants.js";
import { buildManagedMediaContentDisposition } from "./assistant-media-content-disposition.js";
import {
  createGatewayByteStream,
  createImmutableFileValidators,
  resolveByteResponse,
  writeByteHeaders,
} from "./http-byte-range.js";
import { sendJson, sendMethodNotAllowed, sendMissingScopeForbidden } from "./http-common.js";
import type { GatewayHttpRequestAuthOptions } from "./http-request-authority.js";
import {
  authorizeGatewayHttpRequestOrReply,
  resolveSharedSecretHttpOperatorScopes,
  resolveOpenAiCompatibleHttpSenderIsOwner,
} from "./http-utils.js";
import {
  getRemoteControlUiIngressContext,
  assertRemoteControlUiIngressCurrent,
} from "./ingress-attribution.js";
import {
  resolveManagedImageOriginalPath,
  deleteAgedOrphanManagedImageFiles,
  deleteManagedImageRecordArtifacts,
  insertManagedImageRecordWithFile,
} from "./managed-image-attachments.custody.js";
import {
  createManagedImageAttachmentError,
  getSanitizedManagedImageAttachmentError,
  ManagedMediaTooLargeError,
} from "./managed-image-attachments.errors.js";
import {
  formatLimitMiB,
  maxBytesForManagedMediaKind,
  resolveManagedMediaKind,
  type ManagedMediaKind,
} from "./managed-image-attachments.media-kind.js";
import {
  createManagedMediaSourceLoader,
  toRecordFilename,
  type PreparedOutgoingMedia,
} from "./managed-image-attachments.prepare.js";
import {
  attachManagedImageRecordsToMessage,
  captureManagedImageContext,
  listManagedImageRecordEntries,
  MANAGED_OUTGOING_ORIGINALS_SUBDIR,
  readManagedImageRecord,
  type ManagedImageRecord,
} from "./managed-image-record-store.js";
import { withManagedImageSessionRead } from "./managed-image-session-read.js";
import { readImageThumbnailFromFile } from "./managed-image-thumbnail-cache.js";
import { handleManagedImageThumbnailResponse } from "./managed-image-thumbnail-response.js";
import {
  MANAGED_OUTGOING_ATTACHMENT_ID_RE,
  buildManagedOutgoingArtifactId,
  buildOutgoingVariantUrl,
  parseManagedOutgoingArtifactId,
} from "./managed-outgoing-artifact-id.js";
import { authorizeOperatorScopesForMethod } from "./method-scopes.js";
import { prepareRemoteIngressSessionRead } from "./remote-ingress-session-read.js";
import type { GatewayClient } from "./server-methods/types.js";
import { tryResolveSessionCompatibilityOwnerAgentId } from "./session-request-agent.js";
import {
  readSessionMessagesMatchingIdAsync,
  readSessionMessagesWithSourceAsync,
  type SessionTranscriptReadScope,
} from "./session-transcript-readers.js";
import {
  iterateSessionTranscriptSourcePages,
  SOURCE_PAGE_MAX_BYTES,
  SOURCE_PAGE_MAX_MESSAGES,
} from "./session-transcript-source-pages.js";
export {
  MANAGED_OUTGOING_IMAGE_ARTIFACT_ID_PREFIX,
  MANAGED_OUTGOING_MEDIA_ARTIFACT_ID_PREFIX,
  parseManagedOutgoingArtifactId,
} from "./managed-outgoing-artifact-id.js";

export {
  prepareOutgoingMediaFromReplyPayload,
  type PreparedOutgoingMedia,
} from "./managed-image-attachments.prepare.js";

const DEFAULT_TRANSIENT_OUTGOING_IMAGE_TTL_MS = 15 * 60 * 1000;

export const DEFAULT_MANAGED_IMAGE_ATTACHMENT_LIMITS = {
  maxBytes: 12 * 1024 * 1024,
  maxWidth: 4096,
  maxHeight: 4096,
  maxPixels: 20_000_000,
} as const;

export type ManagedImageAttachmentLimits = {
  maxBytes: number;
  maxWidth: number;
  maxHeight: number;
  maxPixels: number;
};

type ManagedImageAttachmentLimitsConfig = Partial<ManagedImageAttachmentLimits>;

type ParsedMediaDataUrl = {
  buffer: Buffer;
  contentType: string;
  mediaKind: ManagedMediaKind;
};

type ManagedMediaBlock = Record<string, unknown>;

type ManagedOutgoingAttachmentRef = { attachmentId: string; sessionKey: string };
const EMPTY_MANAGED_ATTACHMENT_REFS: readonly ManagedOutgoingAttachmentRef[] = [];

export type ManagedOutgoingMediaArtifactDownload = {
  artifactId: string;
  sessionKey: string;
  type: Exclude<ManagedMediaKind, "document"> | "file";
  title: string;
  mimeType?: string;
  sizeBytes?: number;
  url: string;
};

function resolveManagedImageAttachmentLimits(
  config?: ManagedImageAttachmentLimitsConfig | null,
): ManagedImageAttachmentLimits {
  return {
    maxBytes: config?.maxBytes ?? DEFAULT_MANAGED_IMAGE_ATTACHMENT_LIMITS.maxBytes,
    maxWidth: config?.maxWidth ?? DEFAULT_MANAGED_IMAGE_ATTACHMENT_LIMITS.maxWidth,
    maxHeight: config?.maxHeight ?? DEFAULT_MANAGED_IMAGE_ATTACHMENT_LIMITS.maxHeight,
    maxPixels: config?.maxPixels ?? DEFAULT_MANAGED_IMAGE_ATTACHMENT_LIMITS.maxPixels,
  };
}

export function buildManagedMediaFailureBlock(params: {
  code: ReplyMediaFailureCode;
  kind: ManagedMediaKind | "media";
  label: string;
  mimeType?: string;
}): Record<string, unknown> {
  return {
    type: "attachment_error",
    attachment: {
      code: params.code,
      kind: params.kind === "media" ? "document" : params.kind,
      label: params.label,
      ...(params.mimeType ? { mimeType: params.mimeType } : {}),
    },
  };
}

function assertManagedMediaByteLimit(
  size: number,
  kind: ManagedMediaKind,
  label: string,
  maxBytes: number,
): void {
  if (size > maxBytes) {
    throw new ManagedMediaTooLargeError(
      `Managed ${kind} attachment ${JSON.stringify(label)} exceeds the ${formatLimitMiB(maxBytes)} byte limit`,
      kind,
    );
  }
}

function getManagedImageMetadataLimitError(
  metadata: { width: number; height: number } | null,
  alt: string,
  limits: ManagedImageAttachmentLimits,
): string | null {
  if (!metadata) {
    return `Managed image attachment ${JSON.stringify(alt)} is missing readable dimensions`;
  }

  if (metadata.width > limits.maxWidth) {
    return `Managed image attachment ${JSON.stringify(alt)} exceeds the ${limits.maxWidth}px width limit`;
  }
  if (metadata.height > limits.maxHeight) {
    return `Managed image attachment ${JSON.stringify(alt)} exceeds the ${limits.maxHeight}px height limit`;
  }
  if (metadata.width * metadata.height > limits.maxPixels) {
    return `Managed image attachment ${JSON.stringify(alt)} exceeds the ${limits.maxPixels.toLocaleString("en-US")} pixel limit`;
  }
  return null;
}

function deriveAltText(source: string, index: number) {
  const fallback = `Generated image ${index + 1}`;
  try {
    if (hasHttpUrlPrefix(source)) {
      const parsed = new URL(source);
      const name = path.basename(parsed.pathname || "").trim();
      return name || fallback;
    }
  } catch {}
  const localName = path.basename(source).trim();
  return localName || fallback;
}

function parseMediaDataUrl(
  source: string,
  label: string,
  imageLimits: ManagedImageAttachmentLimits,
): ParsedMediaDataUrl | undefined {
  const trimmed = source.trim();
  if (!trimmed.startsWith("data:")) {
    return undefined;
  }

  const afterPrefix = trimmed.slice("data:".length);
  const commaIdx = afterPrefix.indexOf(",");
  const mimeAndParams = commaIdx < 0 ? "" : afterPrefix.slice(0, commaIdx);
  const base64Marker = ";base64";
  if (mimeAndParams.slice(-base64Marker.length).toLowerCase() !== base64Marker) {
    throw new Error("Invalid image data URL");
  }
  const semicolonIdx = mimeAndParams.indexOf(";");
  const contentType = (semicolonIdx < 0 ? mimeAndParams : mimeAndParams.slice(0, semicolonIdx))
    .trim()
    .toLowerCase();
  if (!contentType) {
    throw new Error("Invalid image data URL");
  }

  const base64Part = afterPrefix.slice(commaIdx + 1);
  if (!base64Part || /[^A-Za-z0-9+/=\s]/.test(base64Part)) {
    throw new Error("Invalid image data URL");
  }

  const mediaKind = mediaKindFromMime(contentType);
  if (mediaKind !== "image" && mediaKind !== "audio" && mediaKind !== "video") {
    throw new Error("Managed media attachment has an unsupported data URL content type");
  }

  const maxBytes = maxBytesForManagedMediaKind(mediaKind, imageLimits.maxBytes);
  const base64 = base64Part.replace(/\s+/g, "");
  const padding = Math.min(/[=]+$/u.exec(base64)?.[0].length ?? 0, 2);
  assertManagedMediaByteLimit(
    Math.floor((base64.length * 3) / 4) - padding,
    mediaKind,
    label,
    maxBytes,
  );

  return {
    buffer: Buffer.from(base64, "base64"),
    contentType,
    mediaKind,
  };
}

function isWaitableMediaReadError(error: unknown): error is WorkerTaskError {
  return (
    error instanceof WorkerTaskError &&
    error.code === "overloaded" &&
    error.capacityAvailable !== undefined &&
    error.recheckCapacity !== undefined
  );
}

export async function cleanupManagedOutgoingMediaRecords(params?: {
  stateDir?: string;
  nowMs?: number;
  transientMaxAgeMs?: number;
  sessionKey?: string;
  agentId?: string;
  forceDeleteSessionRecords?: boolean;
  scheduledSweep?: { intervalMs: number; signal: AbortSignal };
  hasActiveSessionRun?: (sessionKey: string, agentId: string | undefined) => boolean;
}): Promise<void> {
  const stateDir = params?.stateDir ?? resolveStateDir();
  const nowMs = params?.nowMs ?? Date.now();
  const transientMaxAgeMs = params?.transientMaxAgeMs ?? DEFAULT_TRANSIENT_OUTGOING_IMAGE_TTL_MS;
  const sessionKeyFilter = params?.sessionKey ?? null;
  const agentIdFilter = params?.agentId?.trim() ? normalizeAgentId(params.agentId) : undefined;
  let cfg: ReturnType<typeof getRuntimeConfig> | undefined;
  const getCleanupConfig = () => (cfg ??= getRuntimeConfig());
  const globalCompatibilityOwnerAgentId =
    sessionKeyFilter === "global" && agentIdFilter
      ? tryResolveSessionCompatibilityOwnerAgentId(getCleanupConfig(), "global")
      : undefined;
  const forceDeleteSessionRecords = params?.forceDeleteSessionRecords === true;
  const entries = await listManagedImageRecordEntries({ stateDir });
  let pendingPreparedAttachmentIds: Set<string> | null | undefined;

  const history = new Map<
    string,
    {
      sessionKey: string;
      agentId: string;
      messageIds: Set<string>;
      records: Map<string, ManagedImageRecord>;
    }
  >();
  for (const { record, cleanupPending } of entries) {
    const { sessionKey, agentId, messageId } = record;
    if (sessionKeyFilter && sessionKey !== sessionKeyFilter) {
      continue;
    }
    let owner: string | undefined;
    if (sessionKeyFilter === "global") {
      owner = resolveManagedSessionOwnerAgentId(
        sessionKey,
        agentId,
        globalCompatibilityOwnerAgentId,
      );
      if (!owner || owner !== agentIdFilter) {
        continue;
      }
    }

    if (cleanupPending || forceDeleteSessionRecords) {
      await deleteManagedImageRecordArtifacts(record, stateDir, cleanupPending);
    } else if (messageId) {
      const readAgentId =
        owner ??
        resolveManagedSessionOwnerAgentId(sessionKey, agentId) ??
        tryResolveSessionCompatibilityOwnerAgentId(getCleanupConfig(), sessionKey);
      if (!readAgentId) {
        continue;
      }
      const key = `${readAgentId}:${sessionKey}`;
      let group = history.get(key);
      if (!group) {
        group = { sessionKey, agentId: readAgentId, messageIds: new Set(), records: new Map() };
        history.set(key, group);
      }
      group.messageIds.add(messageId);
      group.records.set(
        buildManagedOutgoingAttachmentRefKey(messageId, record.attachmentId),
        record,
      );
    } else {
      const createdAtMs = Date.parse(record.createdAt);
      const otherwiseDeletable =
        Number.isFinite(createdAtMs) &&
        nowMs - createdAtMs >= transientMaxAgeMs &&
        params?.hasActiveSessionRun?.(sessionKey, agentId?.trim() || undefined) !== true;
      if (otherwiseDeletable) {
        if (pendingPreparedAttachmentIds === undefined) {
          pendingPreparedAttachmentIds = await loadPendingPreparedAttachmentIds(stateDir);
        }
        if (
          pendingPreparedAttachmentIds !== null &&
          !pendingPreparedAttachmentIds.has(record.attachmentId)
        ) {
          await deleteManagedImageRecordArtifacts(record, stateDir, false);
        }
      }
    }
  }

  const scheduled = params?.scheduledSweep;
  const pauseMs = scheduled
    ? Math.min(500, Math.floor(scheduled.intervalMs / (2 * history.size)))
    : 0;
  let firstSession = true;
  let deferredRead: WorkerTaskError["recheckCapacity"] | "resumed";
  const assertCallerCurrent = captureChannelReadScope()?.assertCurrent ?? (() => {});
  for (const { sessionKey, agentId, messageIds, records } of history.values()) {
    if (scheduled) {
      if (scheduled.signal.aborted) {
        return;
      }
      if (!firstSession && pauseMs > 0) {
        try {
          await timers.setTimeout(pauseMs, undefined, { signal: scheduled.signal });
        } catch (error) {
          if (scheduled.signal.aborted) {
            return;
          }
          throw error;
        }
      }
      // Use the existing pause between sessions. Never queue another read while still full.
      if (typeof deferredRead === "function") {
        if (deferredRead()) {
          break;
        }
        deferredRead = "resumed";
      }
      firstSession = false;
    }
    let matches: Set<string> | false | null;
    try {
      matches = await withManagedImageSessionRead<Set<string> | false>(
        {
          cfg: getCleanupConfig(),
          agentId,
          sessionKey,
          stateDir,
          assertCurrent: assertCallerCurrent,
          unavailable: false,
          propagateReadError: scheduled ? isWaitableMediaReadError : undefined,
        },
        async (scope, assertCurrent) => {
          const index = await readManagedOutgoingAttachmentIndex(
            scope,
            messageIds,
            scheduled ? { records, assertCurrent } : undefined,
          );
          assertCurrent();
          return index ?? false;
        },
      );
    } catch (error) {
      if (!scheduled || !isWaitableMediaReadError(error)) {
        throw error;
      }
      if (deferredRead) {
        break;
      }
      deferredRead = error.recheckCapacity;
      createSubsystemLogger("media").warn(
        "Keeping outgoing attachments until the next sweep because the session reader is busy",
      );
      continue;
    }
    if (matches === false) {
      continue;
    }
    for (const [ref, record] of records) {
      if (!matches?.has(ref)) {
        await deleteManagedImageRecordArtifacts(record, stateDir, false);
      }
    }
  }

  if (scheduled?.signal.aborted) {
    return;
  }
  await deleteAgedOrphanManagedImageFiles({
    stateDir,
    nowMs,
    minAgeMs: Math.max(transientMaxAgeMs, DEFAULT_TRANSIENT_OUTGOING_IMAGE_TTL_MS),
  });
}

export async function removeManagedOutgoingMediaBlocks(
  params: {
    blocks: readonly Record<string, unknown>[];
    messageId: string | null;
    stateDir?: string;
  },
  context?: ReturnType<typeof captureManagedImageContext>,
): Promise<void> {
  const stateDir = params.stateDir ?? resolveStateDir();
  const messageId = params.messageId;
  const refs = collectManagedOutgoingAttachmentRefs(params.blocks);
  if (refs.length === 0) {
    return;
  }
  const captured = context ?? captureManagedImageContext(stateDir);
  await Promise.all(
    refs.map(async ({ attachmentId }) => {
      const record = await readManagedImageRecord(attachmentId, stateDir, captured);
      if (record?.messageId === messageId) {
        if (
          await captureChannelReadScope()?.discardResource(resolveManagedImageOriginalPath(record))
        ) {
          return;
        }
        await deleteManagedImageRecordArtifacts(record, stateDir, false, captured);
      }
    }),
  );
}

function resolveManagedSessionOwnerAgentId(
  sessionKey: string,
  explicitAgentId?: string,
  compatibilityAgentId?: string,
): string | undefined {
  const ownerAgentId =
    explicitAgentId?.trim() ||
    parseAgentSessionKey(sessionKey)?.agentId ||
    compatibilityAgentId?.trim();
  return ownerAgentId ? normalizeAgentId(ownerAgentId) : undefined;
}

function buildManagedMediaBlock(
  record: ManagedImageRecord,
  playback?: "native" | "transcode",
): ManagedMediaBlock {
  const kind = resolveManagedMediaKind(record.original.contentType);
  if (!kind) {
    throw new Error("Managed media record has an unsupported content type");
  }
  const fullUrl = buildOutgoingVariantUrl(record.sessionKey, record.attachmentId, "full");
  const artifactId = buildManagedOutgoingArtifactId(record.attachmentId, kind);
  if (kind === "document") {
    return {
      type: "attachment",
      attachment: {
        artifactId,
        url: fullUrl,
        kind,
        label: record.original.filename ?? record.alt,
        mimeType: record.original.contentType,
        sizeBytes: record.original.sizeBytes,
      },
    };
  }
  return {
    type: kind,
    artifactId,
    url: fullUrl,
    openUrl: fullUrl,
    ...(kind === "image" ? { alt: record.alt } : { fileName: record.original.filename }),
    mimeType: record.original.contentType,
    ...(playback ? { playback } : {}),
    ...(kind === "image" ? { width: record.original.width, height: record.original.height } : {}),
    sizeBytes: record.original.sizeBytes,
  };
}

function buildManagedOutgoingAttachmentRefKey(messageId: string, attachmentId: string) {
  return `${messageId}::${attachmentId}`;
}

export function parseManagedOutgoingRoute(value: string) {
  try {
    const parsed = new URL(value, "http://localhost");
    const match = parsed.pathname.match(/^\/api\/chat\/media\/outgoing\/([^/]+)\/([^/]+)\/full$/);
    if (!match) {
      return null;
    }
    const [, encodedSessionKey, attachmentId] = match;
    if (
      !encodedSessionKey ||
      !attachmentId ||
      !MANAGED_OUTGOING_ATTACHMENT_ID_RE.test(attachmentId)
    ) {
      return null;
    }
    return {
      sessionKey: decodeURIComponent(encodedSessionKey),
      attachmentId,
    };
  } catch {
    return null;
  }
}

function collectManagedOutgoingAttachmentRefs(
  blocks: readonly Record<string, unknown>[] | undefined,
  expectedSessionKey?: string,
): readonly ManagedOutgoingAttachmentRef[] {
  if (!blocks) {
    return EMPTY_MANAGED_ATTACHMENT_REFS;
  }
  let refs: Map<string, ManagedOutgoingAttachmentRef> | undefined;
  for (const block of blocks) {
    const attachment =
      block?.type === "attachment" ? asOptionalRecord(block.attachment) : undefined;
    if (
      block?.type !== "image" &&
      block?.type !== "audio" &&
      block?.type !== "video" &&
      !attachment
    ) {
      continue;
    }
    for (const candidate of [block.url, block.openUrl, attachment?.url]) {
      if (typeof candidate !== "string") {
        continue;
      }
      const parsed = parseManagedOutgoingRoute(candidate);
      if (!parsed) {
        continue;
      }
      if (expectedSessionKey && parsed.sessionKey !== expectedSessionKey) {
        continue;
      }
      (refs ??= new Map()).set(parsed.attachmentId, parsed);
    }
  }
  return refs ? [...refs.values()] : EMPTY_MANAGED_ATTACHMENT_REFS;
}

async function loadPendingPreparedAttachmentIds(stateDir: string): Promise<Set<string> | null> {
  try {
    const queueContext = captureOpenClawStateWorkerContext({
      env: resolveDeliveryQueueStateEnv(stateDir),
    });
    const attachmentIds = new Set<string>();
    for (const entry of await loadPendingSessionDeliveries(queueContext)) {
      if (entry.kind !== "agentTurn") {
        continue;
      }
      for (const blocks of Object.values(entry.preparedMediaBlocks ?? {})) {
        for (const ref of collectManagedOutgoingAttachmentRefs(blocks, entry.sessionKey)) {
          attachmentIds.add(ref.attachmentId);
        }
      }
    }
    return attachmentIds;
  } catch {
    return null;
  }
}

async function readManagedOutgoingAttachmentIndex(
  scope: SessionTranscriptReadScope,
  messageIds: Set<string>,
  scheduled?: { records: ReadonlyMap<string, ManagedImageRecord>; assertCurrent: () => void },
): Promise<Set<string> | null> {
  const index = new Set<string>();
  const requestedIds = [...messageIds];
  const collect = (messages: readonly unknown[]) => {
    for (const message of messages) {
      const messageId = asOptionalRecord(asOptionalRecord(message)?.["__openclaw"])?.id;
      if (typeof messageId !== "string" || !messageIds.has(messageId)) {
        continue;
      }
      for (const ref of collectManagedOutgoingAttachmentRefs(
        readAssistantDisplayContent(message),
        scope.sessionKey,
      )) {
        index.add(buildManagedOutgoingAttachmentRefKey(messageId, ref.attachmentId));
      }
    }
  };
  try {
    if (
      scheduled &&
      requestedIds.length <= SOURCE_PAGE_MAX_MESSAGES &&
      !isIncognitoSessionKey(scope.sessionKey)
    ) {
      const candidates = await readSessionMessagesWithSourceAsync(scope, {
        mode: "probe-active-ids",
        messageIds: requestedIds,
      });
      collect(candidates.messages);
      if ([...scheduled.records.keys()].every((ref) => index.has(ref))) {
        return index;
      }
      // A partial match can never authorize deletion. Check the usual source pages again.
      scheduled.assertCurrent();
      index.clear();
    }
    for (let start = 0; start < requestedIds.length; start += SOURCE_PAGE_MAX_MESSAGES) {
      const pages = iterateSessionTranscriptSourcePages(readSessionMessagesWithSourceAsync, scope, {
        allowResetArchiveFallback: true,
        includeOffPathMessages: true,
        messageIds: requestedIds.slice(start, start + SOURCE_PAGE_MAX_MESSAGES),
      });
      for await (const { messages } of pages) {
        collect(messages);
      }
    }
  } catch (error) {
    if (
      scheduled &&
      isSessionTranscriptProjectionUnavailableError(error) &&
      error.reason === "rebuilding"
    ) {
      createSubsystemLogger("media").warn(
        "Keeping outgoing attachments until the session transcript finishes rebuilding",
      );
      return null;
    }
    if (extractErrorCode(error) !== "TRANSCRIPT_SOURCE_MESSAGE_TOO_LARGE") {
      throw error;
    }
    createSubsystemLogger("media").warn(
      `Retaining managed outgoing media for a session whose transcript exceeds the ${SOURCE_PAGE_MAX_BYTES}-byte page limit`,
    );
    return null;
  }

  return index;
}

async function resolveManagedOutgoingMediaArtifactDownloadForRecord(
  record: ManagedImageRecord,
  stateDir?: string,
): Promise<ManagedOutgoingMediaArtifactDownload | null> {
  return withManagedOutgoingMediaRead(
    record,
    stateDir ?? resolveStateDir(),
    async (assertCurrent) => {
      const kind = resolveManagedMediaKind(record.original.contentType);
      if (!kind) {
        return null;
      }
      try {
        const stat = await fs.stat(resolveManagedImageOriginalPath(record));
        if (!stat.isFile()) {
          return null;
        }
      } catch {
        return null;
      }
      assertCurrent();
      return {
        artifactId: buildManagedOutgoingArtifactId(record.attachmentId, kind),
        sessionKey: record.sessionKey,
        type: kind === "document" ? "file" : kind,
        title: kind === "image" ? record.alt : (record.original.filename ?? record.alt),
        ...(record.original.contentType ? { mimeType: record.original.contentType } : {}),
        ...(record.original.sizeBytes != null ? { sizeBytes: record.original.sizeBytes } : {}),
        url: buildOutgoingVariantUrl(record.sessionKey, record.attachmentId, "full"),
      };
    },
  );
}

async function withManagedOutgoingMediaRead<T>(
  record: ManagedImageRecord,
  stateDir: string,
  consume: (assertCurrent: () => void) => Promise<T>,
  assertCallerCurrent: () => void = captureChannelReadScope()?.assertCurrent ?? (() => {}),
  expectedSource?: { sessionId: string; idempotencyKey: string },
): Promise<T | null> {
  assertCallerCurrent();
  if (!record.messageId) {
    return null;
  }
  const cfg = getRuntimeConfig();
  const agentId =
    resolveManagedSessionOwnerAgentId(record.sessionKey, record.agentId) ??
    tryResolveSessionCompatibilityOwnerAgentId(cfg, record.sessionKey);
  if (!agentId) {
    return null;
  }
  return withManagedImageSessionRead(
    { cfg, agentId, sessionKey: record.sessionKey, stateDir, assertCurrent: assertCallerCurrent },
    async (scope, assertCurrent) => {
      if (expectedSource && scope.sessionId !== expectedSource.sessionId) {
        return null;
      }
      const messages = await readSessionMessagesMatchingIdAsync(scope, record.messageId!);
      assertCurrent();
      const matches = messages.some((message) => {
        const row = asOptionalRecord(message);
        return (
          (!expectedSource ||
            (row?.role === "assistant" && row.idempotencyKey === expectedSource.idempotencyKey)) &&
          collectManagedOutgoingAttachmentRefs(
            readAssistantDisplayContent(message),
            record.sessionKey,
          ).some((ref) => ref.attachmentId === record.attachmentId)
        );
      });
      return matches ? consume(assertCurrent) : null;
    },
  );
}

type ContextImageRequest = Omit<ManagedOutgoingMediaArtifactRequest, "artifactId"> & {
  artifactIds: readonly string[];
  agentId: string;
  sessionId: string;
  idempotencyKey: string;
  maxBytes: number;
  assertCurrent: () => void;
};

async function resolveInheritedContextImageSource(
  params: ContextImageRequest,
  record: ManagedImageRecord,
  stateDir: string,
) {
  const messageId = record.messageId;
  if (!messageId) {
    return null;
  }
  const cfg = getRuntimeConfig();
  const visited = new Set<string>();
  const visibleImageIds = new Set<string>();
  const agentId = normalizeAgentId(params.agentId);
  let { sessionKey, sessionId } = params;
  while (sessionKey !== record.sessionKey) {
    if (visited.has(sessionId) || resolveManagedSessionOwnerAgentId(sessionKey) !== agentId) {
      return null;
    }
    visited.add(sessionId);
    const fork = await withManagedImageSessionRead(
      {
        cfg,
        agentId,
        sessionKey,
        stateDir,
        assertCurrent: params.assertCurrent,
      },
      async (scope, assertCurrent) => {
        const { inheritedMessageSource } = await readSessionTranscriptAnchorsAsync(
          { ...scope, sessionKey },
          {
            entryIds: [],
            inheritedMessage: { sessionId, messageId, idempotencyKey: params.idempotencyKey },
          },
        );
        if (!inheritedMessageSource || sessionKey !== params.sessionKey) {
          assertCurrent();
          return inheritedMessageSource ?? null;
        }
        const rows = await readSessionMessagesMatchingIdAsync(scope, messageId);
        assertCurrent();
        for (const message of rows) {
          const row = asOptionalRecord(message);
          if (row?.role === "assistant" && row.idempotencyKey === params.idempotencyKey) {
            for (const block of readAssistantDisplayContent(row)) {
              if (block.type === "image" && typeof block.artifactId === "string") {
                visibleImageIds.add(block.artifactId);
              }
            }
          }
        }
        return visibleImageIds.size > 0 ? inheritedMessageSource : null;
      },
    );
    if (!fork) {
      return null;
    }
    ({ sessionKey, sessionId } = fork);
  }
  return { sessionId, visibleImageIds };
}

export async function* readManagedOutgoingContextImages(params: ContextImageRequest) {
  const stateDir = params.stateDir ?? resolveStateDir();
  const sources = new Map<string, Awaited<ReturnType<typeof resolveInheritedContextImageSource>>>();
  for (const artifactId of params.artifactIds) {
    params.assertCurrent();
    const record = await readManagedOutgoingMediaArtifactRecord({
      ...params,
      stateDir,
      artifactId,
    });
    params.assertCurrent();
    if (!record?.messageId || resolveManagedMediaKind(record.original.contentType) !== "image") {
      continue;
    }
    let sessionId = params.sessionId;
    if (record.sessionKey !== params.sessionKey) {
      const key = JSON.stringify([record.sessionKey, record.messageId]);
      let source = sources.get(key);
      if (source === undefined) {
        source = await resolveInheritedContextImageSource(params, record, stateDir);
        sources.set(key, source);
      }
      if (!source?.visibleImageIds.has(artifactId)) {
        continue;
      }
      sessionId = source.sessionId;
    }
    const image = await withManagedOutgoingMediaRead(
      record,
      stateDir,
      async (assertCurrent) => {
        try {
          const { buffer } = await readLocalFileSafely({
            filePath: resolveManagedImageOriginalPath(record),
            maxBytes: params.maxBytes,
          });
          assertCurrent();
          return { buffer, mimeType: record.original.contentType };
        } catch {
          assertCurrent();
          return null;
        }
      },
      params.assertCurrent,
      { sessionId, idempotencyKey: params.idempotencyKey },
    );
    if (image) {
      yield image;
    }
  }
}

type ManagedOutgoingMediaArtifactRequest = {
  sessionKey: string;
  agentId?: string;
  defaultAgentId?: string;
  artifactId: string;
  stateDir?: string;
};

async function resolveManagedOutgoingMediaArtifactRecord(
  params: ManagedOutgoingMediaArtifactRequest,
) {
  const record = await readManagedOutgoingMediaArtifactRecord(params);
  return record?.sessionKey === params.sessionKey ? record : null;
}

async function readManagedOutgoingMediaArtifactRecord(
  params: Omit<ManagedOutgoingMediaArtifactRequest, "sessionKey">,
): Promise<ManagedImageRecord | null> {
  const { artifactId, agentId, defaultAgentId } = params;
  const stateDir = params.stateDir ?? resolveStateDir();
  const parsed = parseManagedOutgoingArtifactId(artifactId);
  if (!parsed) {
    return null;
  }
  const record = await readManagedImageRecord(parsed.attachmentId, stateDir);
  if (!record) {
    return null;
  }
  const requestedAgentId = agentId ? normalizeAgentId(agentId) : undefined;
  const recordAgentId = resolveManagedSessionOwnerAgentId(
    record.sessionKey,
    record.agentId,
    defaultAgentId,
  );
  if (requestedAgentId && recordAgentId !== requestedAgentId) {
    return null;
  }
  const kind = resolveManagedMediaKind(record.original.contentType);
  if (!kind || (parsed.family === "image") !== (kind === "image")) {
    return null;
  }
  return record;
}

export async function resolveManagedOutgoingMediaArtifactDownload(
  params: ManagedOutgoingMediaArtifactRequest,
): Promise<ManagedOutgoingMediaArtifactDownload | null> {
  const record = await resolveManagedOutgoingMediaArtifactRecord(params);
  return record
    ? resolveManagedOutgoingMediaArtifactDownloadForRecord(record, params.stateDir)
    : null;
}

export async function resolveManagedOutgoingMediaUrlDownload(params: {
  sessionKey: string;
  url: string;
}): Promise<ManagedOutgoingMediaArtifactDownload | null> {
  const { url, sessionKey } = params;
  const stateDir = resolveStateDir();
  const parsed = parseManagedOutgoingRoute(url);
  if (!parsed || parsed.sessionKey !== sessionKey) {
    return null;
  }
  const record = await readManagedImageRecord(parsed.attachmentId, stateDir);
  if (!record || record.sessionKey !== sessionKey) {
    return null;
  }
  return await resolveManagedOutgoingMediaArtifactDownloadForRecord(record, stateDir);
}

export async function readManagedOutgoingImageThumbnail(
  params: ManagedOutgoingMediaArtifactRequest & {
    maxBytes: number;
    signal: AbortSignal;
  },
): Promise<Buffer | null> {
  const { maxBytes, signal } = params;
  const stateDir = params.stateDir ?? resolveStateDir();
  signal.throwIfAborted();
  const record = await resolveManagedOutgoingMediaArtifactRecord({ ...params, stateDir });
  signal.throwIfAborted();
  if (!record || resolveManagedMediaKind(record.original.contentType) !== "image") {
    return null;
  }
  return await withManagedOutgoingMediaRead(
    record,
    stateDir,
    async (assertCurrent) => {
      const opened = await openLocalFileSafely({
        filePath: resolveManagedImageOriginalPath(record),
      });
      try {
        const thumbnail = await readImageThumbnailFromFile(opened, maxBytes);
        assertCurrent();
        signal.throwIfAborted();
        return thumbnail.data;
      } finally {
        await opened.handle.close();
      }
    },
    () => signal.throwIfAborted(),
  );
}

export function attachManagedOutgoingMediaToMessage(params: {
  messageId: string;
  blocks?: readonly Record<string, unknown>[];
  stateDir?: string;
}): Promise<boolean> {
  const messageId = params.messageId.trim();
  const refs = collectManagedOutgoingAttachmentRefs(params.blocks);
  if (!messageId || refs.length === 0) {
    return Promise.resolve(false);
  }
  return attachManagedImageRecordsToMessage({
    attachments: refs,
    messageId,
    updatedAt: new Date().toISOString(),
    stateDir: params.stateDir,
  });
}

export async function createManagedOutgoingMediaBlocks(params: {
  sessionKey: string;
  agentId?: string;
  items?: readonly PreparedOutgoingMedia[] | null;
  stateDir?: string;
  messageId?: string | null;
  limits?: ManagedImageAttachmentLimitsConfig | null;
  localRoots?: readonly string[] | "any";
  mediaAccess?: OutboundMediaAccess;
  continueOnPrepareError?: boolean;
  onPrepareError?: (error: Error) => void;
  onPrepared?: (item: PreparedOutgoingMedia, blocks: readonly ManagedMediaBlock[]) => void;
  assertCurrent?: () => void;
  abortSignal?: AbortSignal;
}): Promise<ManagedMediaBlock[]> {
  return await withChannelReadAuthority(params.assertCurrent, async () => {
    const sessionKey = params.sessionKey.trim();
    if (!sessionKey) {
      return [];
    }
    const items = params.items ?? [];
    if (items.length === 0) {
      return [];
    }
    const stateDir = params.stateDir ?? resolveStateDir();
    const context = captureManagedImageContext(stateDir);
    const limits = resolveManagedImageAttachmentLimits(params.limits);
    const blocks: ManagedMediaBlock[] = [];
    const discardBlocks = () =>
      removeManagedOutgoingMediaBlocks(
        { blocks, messageId: params.messageId ?? null, stateDir },
        context,
      );
    const saveSource = createManagedMediaSourceLoader(params);
    let explicitImages: Map<string, readonly ManagedMediaBlock[]> | undefined;
    for (const [index, item] of items.entries()) {
      const groupStart = blocks.length;
      const mediaUrl = item.url;
      const trimmedMediaUrl = mediaUrl.trim();
      const dataUrlKind = /^data:(image|audio|video)\//iu.exec(trimmedMediaUrl)?.[1];
      const fallbackLabel = `Generated ${dataUrlKind ?? "media"} ${index + 1}`;
      const isDataUrl = trimmedMediaUrl.startsWith("data:");
      const localMediaPath = isDataUrl ? undefined : resolveLocalMediaPath(mediaUrl);
      const label = isDataUrl
        ? fallbackLabel
        : item.filename?.trim() || deriveAltText(localMediaPath ?? mediaUrl, index);
      const inferredKind = resolveManagedMediaKind(
        item.mimeType ?? mimeTypeFromFilePath(localMediaPath ?? mediaUrl),
      );
      const hintedKind =
        dataUrlKind === "image" || dataUrlKind === "audio" || dataUrlKind === "video"
          ? dataUrlKind
          : (inferredKind ?? "media");

      let savedOriginalPath: string | null = null;
      let insertedRecord: ManagedImageRecord | undefined;
      let explicitDigest: string | undefined;
      let failureCode: ReplyMediaFailureCode = "delivery-failed";
      try {
        params.assertCurrent?.();
        const parsedDataUrl = parseMediaDataUrl(mediaUrl, fallbackLabel, limits);
        if (
          localMediaPath &&
          (hintedKind === "audio" || hintedKind === "video") &&
          !item.trustedLocal
        ) {
          throw new Error("Local audio/video media requires an explicitly trusted reply payload");
        }
        let resizeWarning: ManagedMediaBlock | null = null;
        let savedOriginal = parsedDataUrl
          ? await saveMediaBuffer(
              parsedDataUrl.buffer,
              parsedDataUrl.contentType,
              "outgoing/originals",
              maxBytesForManagedMediaKind(parsedDataUrl.mediaKind, limits.maxBytes),
              `generated-${parsedDataUrl.mediaKind}-${index + 1}`,
            )
          : await saveSource({
              source: mediaUrl,
              localMediaPath,
              maxBytes: Math.max(
                limits.maxBytes,
                localMediaPath && (inferredKind === "audio" || inferredKind === "video")
                  ? WEBCHAT_LOCAL_MEDIA_MAX_BYTES
                  : 0,
                maxBytesForKind("audio"),
                maxBytesForKind("video"),
                maxBytesForKind("document"),
                MEDIA_MAX_BYTES,
              ),
            });
        savedOriginalPath = savedOriginal.path;
        let savedOriginalContentType = savedOriginal.contentType ?? item.mimeType;
        const normalizedContentType = normalizeMimeType(savedOriginalContentType);
        const genericLocalHint =
          localMediaPath &&
          item.trustedLocal &&
          !savedOriginal.contentType &&
          (normalizedContentType === "application/octet-stream" ||
            normalizedContentType === "binary/octet-stream");
        if (
          normalizedContentType === PATCH_MIME ||
          ((!savedOriginalContentType || genericLocalHint) && isPatchFileName(savedOriginal.path))
        ) {
          const documentMaxBytes = maxBytesForManagedMediaKind(
            "document",
            limits.maxBytes,
            Boolean(localMediaPath),
          );
          assertManagedMediaByteLimit(savedOriginal.size, "document", label, documentMaxBytes);
          params.abortSignal?.throwIfAborted();
          const patchBytes = await readLocalMediaFile(
            savedOriginal.path,
            [path.dirname(savedOriginal.path)],
            { maxBytes: documentMaxBytes },
          );
          params.abortSignal?.throwIfAborted();
          savedOriginalContentType = confirmPatchMime(savedOriginal.path, patchBytes);
          if (!savedOriginalContentType) {
            failureCode = "unsupported-format";
            throw new Error("Managed media attachment has an unsupported content type");
          }
        } else if (
          isCadDocumentMime(normalizedContentType) ||
          ((!savedOriginalContentType || genericLocalHint) && isCadFileName(savedOriginal.path))
        ) {
          const documentMaxBytes = maxBytesForManagedMediaKind(
            "document",
            limits.maxBytes,
            Boolean(localMediaPath),
          );
          assertManagedMediaByteLimit(savedOriginal.size, "document", label, documentMaxBytes);
          params.abortSignal?.throwIfAborted();
          const cadBytes = await readLocalMediaFile(
            savedOriginal.path,
            [path.dirname(savedOriginal.path)],
            { maxBytes: documentMaxBytes },
          );
          params.abortSignal?.throwIfAborted();
          savedOriginalContentType = confirmCadMime(savedOriginal.path, cadBytes);
          if (!savedOriginalContentType) {
            failureCode = "unsupported-format";
            throw new Error("Managed media attachment has an unsupported content type");
          }
        }
        if (!savedOriginalContentType) {
          throw new Error("Managed media attachment has no detectable content type");
        }
        const mediaKind = resolveManagedMediaKind(savedOriginalContentType);
        if (!mediaKind) {
          failureCode = "unsupported-format";
          throw new Error("Managed media attachment has an unsupported content type");
        }
        if (localMediaPath && mediaKind !== "image" && !item.trustedLocal) {
          throw new Error("Local audio/video media requires an explicitly trusted reply payload");
        }
        const maxBytes = maxBytesForManagedMediaKind(
          mediaKind,
          limits.maxBytes,
          Boolean(localMediaPath),
        );
        assertManagedMediaByteLimit(savedOriginal.size, mediaKind, label, maxBytes);

        let originalStats: { width: number | null; height: number | null; sizeBytes: number } = {
          width: null,
          height: null,
          sizeBytes: savedOriginal.size,
        };
        if (mediaKind === "image") {
          const originalBuffer = parsedDataUrl
            ? parsedDataUrl.buffer
            : (await readLocalFileSafely({ filePath: savedOriginal.path })).buffer;
          assertManagedMediaByteLimit(originalBuffer.byteLength, "image", label, limits.maxBytes);
          if (item.imageOrigin === "explicit") {
            explicitDigest = sha256Hex(originalBuffer);
          } else if (item.imageOrigin === "inspection" && explicitImages?.size) {
            const original = explicitImages.get(sha256Hex(originalBuffer));
            if (original) {
              await unlinkIfExists(savedOriginal.path);
              params.onPrepared?.(item, original);
              continue;
            }
          }
          const metadata = await getImageMetadata(originalBuffer);
          originalStats = {
            width: metadata?.width ?? null,
            height: metadata?.height ?? null,
            sizeBytes: savedOriginal.size,
          };
          const metadataLimitError = getManagedImageMetadataLimitError(metadata, label, limits);
          if (metadataLimitError) {
            if (!metadata) {
              throw createManagedImageAttachmentError(metadataLimitError);
            }
            const resized = await createImageProcessor().encode(originalBuffer, {
              format: "auto",
              limits: {
                maxWidth: limits.maxWidth,
                maxHeight: limits.maxHeight,
                maxPixels: limits.maxPixels,
              },
              opaque: { format: "jpeg", quality: 92 },
              transparent: { format: "png", compressionLevel: 9 },
              transparency: "auto",
            });
            assertManagedMediaByteLimit(resized.data.byteLength, "image", label, limits.maxBytes);
            const replacement = await saveMediaBuffer(
              resized.data,
              resized.mimeType,
              "outgoing/originals",
              limits.maxBytes,
              toRecordFilename(savedOriginal.path) ?? `generated-image-${index + 1}`,
            );
            await unlinkIfExists(savedOriginal.path);
            savedOriginal = replacement;
            savedOriginalContentType = replacement.contentType ?? resized.mimeType;
            savedOriginalPath = savedOriginal.path;
            originalStats = {
              width: resized.width,
              height: resized.height,
              sizeBytes: replacement.size,
            };
            resizeWarning = {
              type: "text",
              text:
                `[Image warning] ${label} exceeded gateway dimension/pixel limits and was resized from ` +
                `${metadata.width}×${metadata.height} to ${resized.width}×${resized.height}.`,
            };
          }
        }

        const record: ManagedImageRecord = {
          attachmentId: randomUUID(),
          sessionKey,
          ...(sessionKey === "global" && params.agentId?.trim()
            ? { agentId: params.agentId.trim() }
            : {}),
          messageId: params.messageId ?? null,
          createdAt: new Date().toISOString(),
          retentionClass: params.messageId ? "history" : "transient",
          alt: label,
          original: {
            mediaRoot: path.dirname(path.dirname(path.dirname(path.resolve(savedOriginal.path)))),
            mediaId: savedOriginal.id,
            mediaSubdir: MANAGED_OUTGOING_ORIGINALS_SUBDIR,
            contentType: savedOriginalContentType,
            width: originalStats.width,
            height: originalStats.height,
            sizeBytes: originalStats.sizeBytes,
            filename: toRecordFilename(
              savedOriginal.path,
              item.filename,
              mediaKind === "image" ? undefined : label,
              savedOriginalContentType,
            ),
          },
        };
        let playback: "native" | "transcode" | undefined;
        if (mediaKind === "audio" || mediaKind === "video") {
          const opened = await openLocalFileSafely({ filePath: savedOriginal.path });
          await opened[Symbol.asyncDispose]();
          try {
            const metadata = await resolvePlaybackMetadataForSource({
              sourcePath: opened.realPath,
              sourceStat: {
                size: opened.stat.size,
                mtimeMs: opened.stat.mtimeMs,
                ctimeMs: opened.stat.ctimeMs,
                exactIdentity: opened.exactIdentity,
              },
              mimeType: savedOriginalContentType,
              kind: mediaKind,
              signal: params.abortSignal,
              assertCurrent: params.assertCurrent,
              admission: "immediate",
            });
            playback = metadata.playback;
          } catch (error) {
            if (!(error instanceof PlaybackInspectionBusyError)) {
              throw error;
            }
          }
        }
        const block = buildManagedMediaBlock(record, playback);
        await insertManagedImageRecordWithFile(record, savedOriginal.path, stateDir, context);
        insertedRecord = record;
        context.admission.assertCurrent();
        const durationMs = asNonNegativeFiniteNumber(item.durationMs);
        const width = asNonNegativeFiniteNumber(item.width);
        const height = asNonNegativeFiniteNumber(item.height);
        blocks.push({
          ...block,
          ...(durationMs !== undefined ? { durationMs } : {}),
          ...(mediaKind === "video" && width !== undefined ? { width } : {}),
          ...(mediaKind === "video" && height !== undefined ? { height } : {}),
        });
        if (resizeWarning) {
          blocks.push(resizeWarning);
        }
      } catch (error) {
        if (savedOriginalPath) {
          if (captureChannelReadScope()) {
            await unlinkIfExists(savedOriginalPath);
          } else if (insertedRecord) {
            await deleteManagedImageRecordArtifacts(insertedRecord, stateDir, false, context);
          } else if (!hasSqliteWorkerOutcomeUnknown(error)) {
            await unlinkIfExists(savedOriginalPath);
          }
        }
        try {
          params.assertCurrent?.();
        } catch (authorityError) {
          await discardBlocks();
          throw authorityError;
        }
        const sanitizedError = getSanitizedManagedImageAttachmentError(error, label, hintedKind);
        if (params.continueOnPrepareError) {
          blocks.push(
            buildManagedMediaFailureBlock({
              code: failureCode,
              kind: hintedKind,
              label,
              mimeType: item.mimeType ?? mimeTypeFromFilePath(localMediaPath ?? mediaUrl),
            }),
          );
          params.onPrepareError?.(sanitizedError);
          params.onPrepared?.(item, blocks.slice(groupStart));
          continue;
        }
        await discardBlocks();
        throw sanitizedError;
      }
      if (explicitDigest) {
        (explicitImages ??= new Map()).set(explicitDigest, blocks.slice(groupStart));
      }
      params.onPrepared?.(item, blocks.slice(groupStart));
    }
    return blocks;
  });
}

function sendStatus(res: ServerResponse, statusCode: number, body: string) {
  if (res.writableEnded) {
    return;
  }
  res.statusCode = statusCode;
  res.setHeader("content-type", "text/plain; charset=utf-8");
  res.end(body);
}

export async function handleManagedOutgoingMediaHttpRequest(
  req: IncomingMessage,
  res: ServerResponse,
  opts: GatewayHttpRequestAuthOptions & {
    basePath?: string;
    stateDir?: string;
    clients?: ReadonlySet<GatewayClient>;
  },
): Promise<boolean> {
  const requestUrl = new URL(req.url ?? "/", "http://localhost");
  const requestPath =
    opts.basePath && requestUrl.pathname.startsWith(`${opts.basePath}/`)
      ? requestUrl.pathname.slice(opts.basePath.length)
      : requestUrl.pathname;
  const match = requestPath.match(
    /^\/api\/chat\/media\/outgoing\/([^/]+)\/([^/]+)\/(full|thumbnail)$/,
  );
  if (!match) {
    return false;
  }

  const respondNotFound = () => {
    sendStatus(res, 404, "not found");
    return true;
  };
  if (req.method !== "GET" && req.method !== "HEAD") {
    sendMethodNotAllowed(res, "GET, HEAD");
    return true;
  }

  const encodedSessionKey = match[1];
  const attachmentId = match[2];
  const variant = match[3];
  if (!encodedSessionKey || !attachmentId || (variant !== "full" && variant !== "thumbnail")) {
    return false;
  }
  if (!MANAGED_OUTGOING_ATTACHMENT_ID_RE.test(attachmentId)) {
    return respondNotFound();
  }
  let sessionKey: string;
  try {
    sessionKey = decodeURIComponent(encodedSessionKey);
  } catch {
    return respondNotFound();
  }
  const mediaTicket = requestUrl.searchParams.get("mediaTicket");
  const clients = opts.clients ?? new Set<GatewayClient>();
  const selected = mediaTicket ? resolveArtifactDownloadGrant(clients, mediaTicket) : undefined;
  const canonicalPath = buildOutgoingVariantUrl(sessionKey, attachmentId, "full");
  if (
    mediaTicket &&
    (!selected ||
      selected.grant.source.kind !== "managed" ||
      selected.grant.source.path !== canonicalPath)
  ) {
    return respondNotFound();
  }
  let retained: ReturnType<typeof retainArtifactDownloadStream> | undefined;
  const assertGrantCurrent = () => {
    if (!selected) {
      return;
    }
    const ingress = getRemoteControlUiIngressContext(req);
    assertRemoteControlUiIngressCurrent(ingress);
    if (
      ingress &&
      selected.client.internal?.remoteIngressPrincipal?.assertCurrent !==
        ingress.resolvePrincipal().assertCurrent
    ) {
      throw new Error("Managed media belongs to another ingress grant");
    }
    if (retained) {
      retained.assertCurrent();
    } else {
      assertArtifactDownloadGrantCurrent(clients, selected.client, selected.ticket, selected.grant);
    }
  };
  let assertRequestCurrent: (() => void) | undefined;
  if (!selected) {
    const requestAuth = await authorizeGatewayHttpRequestOrReply({
      ...opts,
      req,
      res,
    });
    if (!requestAuth) {
      return true;
    }

    const requestedScopes = resolveSharedSecretHttpOperatorScopes(req, requestAuth);
    const scopeAuth = authorizeOperatorScopesForMethod("chat.history", requestedScopes);
    if (!scopeAuth.allowed) {
      sendMissingScopeForbidden(res, scopeAuth.missingScope);
      return true;
    }
    if (!resolveOpenAiCompatibleHttpSenderIsOwner(req, requestAuth)) {
      sendJson(res, 403, {
        ok: false,
        error: {
          type: "forbidden",
          message: "owner access required",
        },
      });
      return true;
    }
  }
  const assertCallerCurrent = () => {
    if (res.writableEnded || res.destroyed) {
      throw new Error("Managed media request ended");
    }
    assertRequestCurrent?.();
    assertGrantCurrent();
  };
  const stateDir = opts.stateDir ?? resolveStateDir();
  try {
    assertCallerCurrent();
    using ingressRead = await prepareRemoteIngressSessionRead(
      getRemoteControlUiIngressContext(req)?.resolvePrincipal(),
      sessionKey,
    );
    assertRequestCurrent = () => ingressRead.assertCurrent();
    const record = await readManagedImageRecord(attachmentId, stateDir);
    assertCallerCurrent();
    if (!record || record.sessionKey !== sessionKey) {
      return respondNotFound();
    }
    const handled = await withManagedOutgoingMediaRead(
      record,
      stateDir,
      async (assertCurrent) => {
        const mediaKind = resolveManagedMediaKind(record.original.contentType);
        if (!mediaKind) {
          return respondNotFound();
        }

        let opened: Awaited<ReturnType<typeof openLocalFileSafely>>;
        try {
          opened = await openLocalFileSafely({
            filePath: resolveManagedImageOriginalPath(record),
          });
        } catch {
          return respondNotFound();
        }
        const immutableCacheControl = selected
          ? "private, no-store"
          : "private, max-age=31536000, immutable";
        const writeMediaHeaders = (
          contentType: string,
          filename: string | null,
          cacheControl = immutableCacheControl,
        ) => {
          res.setHeader("content-type", contentType);
          res.setHeader("x-content-type-options", "nosniff");
          res.setHeader("referrer-policy", "no-referrer");
          res.setHeader("cache-control", cacheControl);
          res.setHeader(
            "content-disposition",
            buildManagedMediaContentDisposition(filename, contentType),
          );
        };
        let byteStream = createGatewayByteStream(res, opened.handle, respondNotFound);
        try {
          let responseContentType = record.original.contentType || "application/octet-stream";
          let responseFilename = record.original.filename;
          if (variant === "thumbnail") {
            const thumbnail =
              mediaKind === "image"
                ? await readImageThumbnailFromFile(
                    opened,
                    undefined,
                    normalizeChatImageRenditionWidth(requestUrl.searchParams.get("width")),
                  ).catch(() => null)
                : null;
            await byteStream.close();
            assertCurrent?.();
            if (!thumbnail) {
              respondNotFound();
              return true;
            }
            const sourceName = path.parse(responseFilename ?? "generated-image").name;
            return handleManagedImageThumbnailResponse(req, res, {
              thumbnail,
              contentDisposition: buildManagedMediaContentDisposition(
                `${sourceName}-thumbnail${thumbnail.extension}`,
                thumbnail.mimeType,
              ),
              cacheControl: immutableCacheControl,
            });
          }

          const isPlayback =
            requestUrl.searchParams.get("playback") === "1" &&
            (mediaKind === "audio" || mediaKind === "video");
          if (isPlayback) {
            const playback = await resolvePlaybackTranscode({
              sourcePath: opened.realPath,
              sourceStat: {
                size: opened.stat.size,
                mtimeMs: opened.stat.mtimeMs,
                ctimeMs: opened.stat.ctimeMs,
                exactIdentity: opened.exactIdentity,
              },
              mimeType: responseContentType,
              kind: mediaKind,
              signal: byteStream.signal,
              assertCurrent,
            });
            if (playback.kind === "preparing") {
              await byteStream.close();
              assertCurrent?.();
              sendJson(res, 202, { status: "preparing" });
              return true;
            }
            if (playback.kind === "transcoded") {
              const transcoded = await openLocalFileSafely({ filePath: playback.path }).catch(
                () => null,
              );
              if (transcoded) {
                await byteStream.close();
                opened = transcoded;
                byteStream = createGatewayByteStream(res, opened.handle, respondNotFound);
                responseContentType = playback.contentType;
                responseFilename = replacePlaybackFileExtension(
                  responseFilename ?? "generated-media",
                  playback.extension,
                );
              }
            }
          }

          const byteResponse = resolveByteResponse({
            file: opened.stat,
            validators: isPlayback ? undefined : createImmutableFileValidators(opened.stat),
            method: req.method,
            request: req,
          });
          if (selected) {
            retained = retainArtifactDownloadStream(
              clients,
              selected.client,
              selected.ticket,
              selected.grant,
            );
          }
          await byteStream.pipe(
            byteResponse,
            req.method,
            () => {
              assertCurrent?.();
              writeMediaHeaders(
                responseContentType,
                responseFilename,
                isPlayback && !selected ? "private, no-cache" : immutableCacheControl,
              );
              writeByteHeaders(res, byteResponse);
            },
            selected ? { assertCurrent } : undefined,
          );
        } catch (error) {
          await byteStream.close();
          if (!res.writableEnded && !res.destroyed) {
            throw error;
          }
        }
        return true;
      },
      assertCallerCurrent,
    );
    if (handled === null) {
      assertCallerCurrent();
      respondNotFound();
    }
  } catch (error) {
    if (selected && !res.headersSent) {
      respondNotFound();
    } else if (!res.writableEnded && !res.destroyed) {
      throw error;
    }
  } finally {
    retained?.release();
  }
  return true;
}
