import { createHash } from "node:crypto";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString as asNonEmptyString } from "@openclaw/normalization-core/string-coerce";
import type {
  ArtifactSummary,
  ArtifactsListParams,
  ArtifactsListResult,
} from "../../packages/gateway-protocol/src/schema/artifacts.js";
import { findMarkdownImageSpans } from "../../packages/markdown-core/src/image-spans.js";
import type { SessionTranscriptReadScope } from "../config/sessions/session-accessor.sqlite-contract.js";
import type { CurrentTranscriptProjection } from "../config/sessions/session-accessor.sqlite-projection-read.js";
import {
  iterateVisibleMessageMetadata,
  iterateVisibleMessageRange,
  resolveVisibleMessagePositions,
} from "../config/sessions/session-accessor.sqlite-reset-window.js";
import { SessionTranscriptProjectionUnavailableError } from "../config/sessions/session-transcript-projection-error.js";
import { resolveSessionTranscriptReadFence } from "../config/sessions/session-transcript-read-fence.js";
import { LruCache } from "../infra/lru-cache.js";
import type { EngineConnection } from "../infra/sql-connection.js";
import { hasUncommittedSqliteWrites } from "../infra/sqlite-schema-facts.js";
import { isImageMediaFact, readPersistedMediaFacts } from "../media/media-facts.js";
import type { TranscriptReadWindow } from "../sessions/transcript-read-window.js";
import {
  ASSISTANT_DISPLAY_CONTENT_FIELD,
  readAssistantDisplayContent,
} from "../shared/assistant-display-content.js";
import {
  type ArtifactDownloadResponse,
  type ArtifactDownloadResponseRequest,
  type PreparedArtifactDownload,
  prepareArtifactDownload,
  prepareArtifactDownloadResponse,
} from "./artifact-download-projection.js";
import {
  type ArtifactRecord,
  mediaUrlValue,
  resolveBlockDownload,
  resolveMessageRunId,
  toArtifactSummary,
} from "./artifacts-content.js";
import { parseManagedOutgoingArtifactId } from "./managed-outgoing-artifact-id.js";
import { MAX_PAYLOAD_BYTES } from "./payload-limits.js";
import type {
  SessionTranscriptPageReader,
  SessionTranscriptVisitor,
} from "./session-transcript-read.types.js";
import {
  parseTranscriptImageArtifactId,
  projectTranscriptImageArtifacts,
  resolveTranscriptImageArtifactBlock,
} from "./transcript-image-artifacts.js";

const IMAGE_PAGE_MESSAGES = 32;
const IMAGE_PAGE_BYTES = 1024 * 1024;
const IMAGE_INLINE_PREVIEW_MAX_BYTES = 256 * 1024;

type SessionArtifactFilters = Pick<ArtifactsListParams, "runId" | "messageRole">;
type ArtifactReaders = SessionTranscriptVisitor &
  Pick<SessionTranscriptPageReader, "readSessionMessagesPageWithStatsAsync">;

export type SessionArtifactReadQuery = SessionArtifactFilters &
  (
    | {
        kind: "list";
        sessionKey: string;
        includeDownloadData?: boolean;
        downloadArtifactIds?: string[];
        includeAttachments?: boolean;
      }
    | {
        kind: "image-page";
        sessionKey: string;
        limit: number;
        beforeSeq?: number;
        imageOffset?: number;
        readWindow?: TranscriptReadWindow;
      }
    | {
        kind: "image";
        sessionKey: string;
        artifactId: string;
        includeData: boolean;
      }
    | {
        kind: "download-grant";
        sessionKey: string;
        artifactId: string;
      }
    | {
        kind: "download-response";
        sessionKey: string;
        artifactId: string;
        response: ArtifactDownloadResponseRequest;
      }
  );

export type SessionArtifactReadResult =
  | { kind: "list"; artifacts: ArtifactRecord[]; attachments?: ArtifactsListResult["attachments"] }
  | {
      kind: "image-page";
      artifacts: ArtifactSummary[];
      next?: { beforeSeq: number; imageOffset: number; readWindow: TranscriptReadWindow };
      omittedOversized?: boolean;
    }
  | { kind: "image"; artifact?: ArtifactRecord }
  | {
      kind: "download-grant";
      selection?:
        | { kind: "prepared"; download: PreparedArtifactDownload }
        | { kind: "raw"; artifact: ArtifactRecord };
    }
  | { kind: "download-response"; response?: ArtifactDownloadResponse };

const artifactTypes = new Map([
  ["image", "image"],
  ["input_image", "image"],
  ["image_url", "image"],
  ["audio", "audio"],
  ["input_audio", "audio"],
  ["video", "video"],
  ["input_video", "video"],
  ["file", "file"],
  ["attachment", "file"],
  ["input_file", "file"],
]);

function artifactId(parts: {
  sessionKey: string;
  messageSeq: number;
  contentIndex: number;
  title: string;
  type: string;
}): string {
  const hash = createHash("sha256")
    .update(
      `${parts.sessionKey}\0${parts.messageSeq}\0${parts.contentIndex}\0${parts.type}\0${parts.title}`,
    )
    .digest("base64url")
    .slice(0, 18);
  return `artifact_${hash}`;
}

function resolveMessageSeq(message: Record<string, unknown>, fallback: number): number {
  const meta = asOptionalRecord(message["__openclaw"]);
  const seq = meta?.seq;
  return typeof seq === "number" && Number.isInteger(seq) && seq > 0 ? seq : fallback;
}

function isArtifactBlock(block: Record<string, unknown>): boolean {
  const type = asNonEmptyString(block.type)?.toLowerCase();
  return (
    (type !== undefined && artifactTypes.has(type)) ||
    typeof block.data === "string" ||
    Boolean(block.url || block.openUrl || block.source || block.image_url || block.audio_url)
  );
}

function collectArtifactsFromMessage(
  params: {
    message: unknown;
    messageFallbackSeq: number;
    sessionKey: string;
    runId?: string;
    messageRole?: ArtifactsListParams["messageRole"];
    includeDownloadData?: boolean;
    downloadArtifactIds?: Set<string>;
    byBlock?: Map<number, ArtifactRecord>;
  } & (
    | { imagesOnly: true; collection: { artifacts: (ArtifactRecord | undefined)[]; count: number } }
    | { imagesOnly?: false; collection: { artifacts: ArtifactRecord[]; count: number } }
  ),
): void {
  const msg = asOptionalRecord(params.message);
  if (!msg) {
    return;
  }
  const messageSeq = resolveMessageSeq(msg, params.messageFallbackSeq);
  const messageRunId = resolveMessageRunId(msg);
  if (params.runId && messageRunId !== params.runId) {
    return;
  }
  const content = readAssistantDisplayContent(msg);
  if (params.imagesOnly) {
    const texts =
      typeof msg.content === "string" && !Array.isArray(msg[ASSISTANT_DISPLAY_CONTENT_FIELD])
        ? [msg.content]
        : content.flatMap((block) =>
            block.type === "text" && typeof block.text === "string" ? [block.text] : [],
          );
    for (const text of texts) {
      for (const span of findMarkdownImageSpans(text)) {
        content.push({ type: "image", url: span.destination, title: "image" });
      }
    }
    for (const fact of readPersistedMediaFacts(msg) ?? []) {
      const url = fact.path ?? fact.url;
      if (url && isImageMediaFact(fact)) {
        content.push({
          type: "image",
          url,
          mimeType: fact.contentType,
          fileName: fact.fileName,
          sizeBytes: fact.sizeBytes,
        });
      }
    }
  }
  for (const [contentIndex, block] of content.entries()) {
    if (!isArtifactBlock(block)) {
      continue;
    }
    params.collection.count += 1;
    if (params.messageRole && msg.role !== params.messageRole) {
      continue;
    }
    const attachment = asOptionalRecord(block.attachment);
    const type =
      params.imagesOnly && attachment?.kind === "image"
        ? "image"
        : (artifactTypes.get(asNonEmptyString(block.type)?.toLowerCase() ?? "file") ?? "file");
    if (params.imagesOnly && type !== "image") {
      continue;
    }
    const title =
      asNonEmptyString(block.title) ??
      asNonEmptyString(block.fileName) ??
      asNonEmptyString(block.filename) ??
      asNonEmptyString(block.alt) ??
      asNonEmptyString(attachment?.label) ??
      `${type} ${params.collection.count}`;
    const declaredArtifactId =
      asNonEmptyString(block.artifactId) ?? asNonEmptyString(attachment?.artifactId);
    const transcriptImage =
      params.imagesOnly && declaredArtifactId
        ? parseTranscriptImageArtifactId(declaredArtifactId)
        : undefined;
    const id =
      declaredArtifactId && (parseManagedOutgoingArtifactId(declaredArtifactId) || transcriptImage)
        ? declaredArtifactId
        : artifactId({
            sessionKey: params.sessionKey,
            messageSeq,
            contentIndex,
            title,
            type,
          });
    if (params.downloadArtifactIds && !params.downloadArtifactIds.delete(id)) {
      continue;
    }
    const sized = params.imagesOnly
      ? resolveBlockDownload(attachment ?? block, { includeData: false })
      : undefined;
    const previewable =
      !sized ||
      sized.mode !== "bytes" ||
      (sized.payloadSizeBytes ?? 0) <= IMAGE_INLINE_PREVIEW_MAX_BYTES;
    if (params.imagesOnly && !previewable && !transcriptImage) {
      params.collection.artifacts.push(undefined);
      continue;
    }
    const download =
      sized && (!previewable || sized.mode !== "bytes")
        ? sized
        : resolveBlockDownload(attachment ?? block, {
            includeData: params.imagesOnly || params.includeDownloadData !== false,
          });
    const source = asOptionalRecord(block.source);
    const previewOnly =
      params.imagesOnly && !transcriptImage && !parseManagedOutgoingArtifactId(id);
    let imageUrl = params.imagesOnly
      ? download.data !== undefined
        ? `data:${download.mimeType ?? "image/png"};base64,${download.data}`
        : (asNonEmptyString(attachment?.url) ??
          asNonEmptyString(block.url) ??
          asNonEmptyString(source?.url) ??
          mediaUrlValue(block.image_url))
      : undefined;
    if (params.imagesOnly && (transcriptImage ? download.mode !== "bytes" : !imageUrl)) {
      continue;
    }
    if (
      params.imagesOnly &&
      imageUrl &&
      /^data:/i.test(imageUrl) &&
      Buffer.byteLength(imageUrl) > IMAGE_INLINE_PREVIEW_MAX_BYTES
    ) {
      if (transcriptImage) {
        imageUrl = undefined;
      } else {
        params.collection.artifacts.push(undefined);
        continue;
      }
    }
    const summary: ArtifactRecord = {
      id: previewOnly ? `preview_${id}` : id,
      type,
      title,
      ...(download.mimeType ? { mimeType: download.mimeType } : {}),
      ...(download.sizeBytes !== undefined ? { sizeBytes: download.sizeBytes } : {}),
      sessionKey: params.sessionKey,
      ...(messageRunId ? { runId: messageRunId } : {}),
      messageSeq,
      source: previewOnly ? "session-transcript-preview" : "session-transcript",
      download: { mode: previewOnly ? "unsupported" : download.mode },
      ...(imageUrl ? { image: { url: imageUrl } } : {}),
      ...(download.data !== undefined ? { data: download.data } : {}),
      ...(download.localPath ? { localPath: download.localPath } : {}),
      ...(params.includeDownloadData !== false && download.url ? { url: download.url } : {}),
    };
    params.collection.artifacts.push(summary);
    params.byBlock?.set(contentIndex, summary);
  }
}

type AttachmentProjector =
  typeof import("./session-file-attachment-message.js").sessionFileAttachmentMessage;

type ArtifactListCollectorSeed = {
  artifacts: readonly ArtifactRecord[];
  artifactCount: number;
  attachments?: ArtifactsListResult["attachments"];
  metadataBytes: number;
};

function createArtifactListCollector(
  query: Extract<SessionArtifactReadQuery, { kind: "list" }>,
  sessionId?: string,
  projectAttachment?: AttachmentProjector,
  seed?: ArtifactListCollectorSeed,
) {
  const attachments: ArtifactsListResult["attachments"] =
    query.includeAttachments && sessionId
      ? seed?.attachments
        ? {
            sessionId,
            messages: [...seed.attachments.messages],
            ...(seed.attachments.truncated ? { truncated: true } : {}),
          }
        : { sessionId, messages: [] }
      : undefined;
  let metadataBytes = seed?.metadataBytes ?? 0;
  const artifacts: ArtifactRecord[] = seed ? [...seed.artifacts] : [];
  const collection = { artifacts, count: seed?.artifactCount ?? 0 };
  const downloadArtifactIds = query.downloadArtifactIds
    ? new Set(query.downloadArtifactIds)
    : undefined;
  const blockRows = attachments ? new Map<number, ArtifactRecord>() : undefined;
  const visit = (message: unknown, seq: number, entry?: Parameters<AttachmentProjector>[2]) => {
    const byBlock = attachments?.truncated ? undefined : blockRows;
    byBlock?.clear();
    collectArtifactsFromMessage({
      message,
      messageFallbackSeq: seq,
      byBlock,
      collection,
      sessionKey: query.sessionKey,
      runId: query.runId,
      messageRole: query.messageRole,
      includeDownloadData: query.includeDownloadData,
      downloadArtifactIds,
    });
    const record = asOptionalRecord(message);
    if (attachments && byBlock && record && projectAttachment) {
      const projected = projectAttachment(record, byBlock, entry);
      if (projected) {
        metadataBytes += Buffer.byteLength(JSON.stringify(projected));
        if (metadataBytes <= 4 * 1024 * 1024) {
          attachments.messages.push(projected);
        } else {
          attachments.truncated = true;
        }
      }
    }
  };
  return {
    artifacts,
    attachments,
    visit,
    isDone: () => !attachments && downloadArtifactIds?.size === 0,
    getState: () => ({ artifactCount: collection.count, metadataBytes }),
  };
}

const ARTIFACT_SUMMARY_CACHE_BYTES = 8 * 1024 * 1024;

type ArtifactSummaryCacheEntry = {
  resultBytes: number;
  assistantMask?: Uint8Array;
  assistantResult?: Extract<SessionArtifactReadResult, { kind: "list" }>;
  revision: string;
  indexedSeq: number;
  boundaryActivePosition: number | undefined;
  postStart: number;
  keptCount: number;
  visibleTotal: number;
  lastVisibleSeq: number | undefined;
  artifactCount: number;
  metadataBytes: number;
  result: Extract<SessionArtifactReadResult, { kind: "list" }>;
};

const summaryLists = new WeakMap<EngineConnection, LruCache<ArtifactSummaryCacheEntry>>();

function readVisibleBoundarySeq(
  projection: CurrentTranscriptProjection,
  position: number,
): number | undefined {
  for (const row of iterateVisibleMessageMetadata(projection, position, position + 1)) {
    return row.event_seq;
  }
  return undefined;
}

export function readArtifactSummariesFromProjection(
  projection: CurrentTranscriptProjection,
  query: Extract<SessionArtifactReadQuery, { kind: "list" }>,
  projectAttachment?: AttachmentProjector,
): Extract<SessionArtifactReadResult, { kind: "list" }> {
  const cacheable =
    !hasUncommittedSqliteWrites(projection.database.db) &&
    !resolveSessionTranscriptReadFence(projection.resolved);
  let cache = summaryLists.get(projection.database.db);
  if (!cache && cacheable) {
    cache = new LruCache<ArtifactSummaryCacheEntry>(512, {
      maxBytes: ARTIFACT_SUMMARY_CACHE_BYTES,
      sizeOf: (entry) => entry.resultBytes,
    });
    summaryLists.set(projection.database.db, cache);
  }
  const keyFor = (role: typeof query.messageRole, attachments: boolean) =>
    JSON.stringify([
      projection.resolved.sessionId,
      projection.generation,
      query.sessionKey,
      query.runId,
      role,
      attachments,
    ]);
  const key = keyFor(query.messageRole, Boolean(query.includeAttachments));
  const revision = JSON.stringify([
    projection.state.indexedSeq,
    projection.state.leafEventId,
    projection.state.activeMessageCount,
  ]);
  const cached = cacheable ? cache?.get(key) : undefined;
  if (cached?.revision === revision) {
    return cached.result;
  }
  const scanAndCache = (
    scanQuery: Extract<SessionArtifactReadQuery, { kind: "list" }>,
    scanKey: string,
    scanCached: ArtifactSummaryCacheEntry | undefined,
  ) => {
    const visible = resolveVisibleMessagePositions(projection);
    const canExtend =
      scanCached !== undefined &&
      projection.state.indexedSeq >= scanCached.indexedSeq &&
      visible.boundaryActivePosition === scanCached.boundaryActivePosition &&
      visible.postStart === scanCached.postStart &&
      visible.kept.length === scanCached.keptCount &&
      visible.total >= scanCached.visibleTotal &&
      (scanCached.visibleTotal === 0 ||
        (scanCached.lastVisibleSeq !== undefined &&
          readVisibleBoundarySeq(projection, scanCached.visibleTotal - 1) ===
            scanCached.lastVisibleSeq));
    const { artifacts, attachments, visit, getState } = createArtifactListCollector(
      {
        ...scanQuery,
        includeDownloadData: false,
      },
      projection.resolved.sessionId,
      scanQuery.includeAttachments ? projectAttachment : undefined,
      canExtend
        ? {
            artifacts: scanCached.result.artifacts,
            artifactCount: scanCached.artifactCount,
            attachments: scanCached.result.attachments,
            metadataBytes: scanCached.metadataBytes,
          }
        : undefined,
    );
    const start = canExtend ? scanCached.visibleTotal : 0;
    let lastVisibleSeq = canExtend ? scanCached.lastVisibleSeq : undefined;
    let roles: number[] | undefined;
    if (
      cacheable &&
      scanQuery.includeAttachments &&
      !scanQuery.messageRole &&
      !scanQuery.downloadArtifactIds
    ) {
      if (!canExtend) {
        roles = [];
      } else if (scanCached.assistantMask) {
        roles = Array.from(scanCached.assistantMask);
      }
    }
    for (const entry of iterateVisibleMessageRange(projection, start, visible.total)) {
      lastVisibleSeq = entry.eventSeq;
      const message = asOptionalRecord(entry.event)?.message;
      if (message !== undefined) {
        visit(message, entry.seq, entry);
        if (roles && artifacts.length > ARTIFACT_SUMMARY_CACHE_BYTES) {
          roles = undefined;
        } else if (roles && roles.length < artifacts.length) {
          const role = asOptionalRecord(message)?.role === "assistant" ? 1 : 0;
          while (roles.length < artifacts.length) {
            roles.push(role);
          }
        }
      }
    }
    const result = { kind: "list" as const, artifacts, ...(attachments ? { attachments } : {}) };
    const { artifactCount, metadataBytes } = getState();
    let entry: ArtifactSummaryCacheEntry | undefined;
    if (cacheable && cache) {
      const resultBytes = Buffer.byteLength(JSON.stringify(result));
      if (resultBytes <= ARTIFACT_SUMMARY_CACHE_BYTES) {
        const assistantMask =
          roles && resultBytes + roles.length <= ARTIFACT_SUMMARY_CACHE_BYTES
            ? Uint8Array.from(roles)
            : undefined;
        entry = {
          resultBytes: resultBytes + (assistantMask?.byteLength ?? 0),
          assistantMask,
          revision,
          indexedSeq: projection.state.indexedSeq,
          boundaryActivePosition: visible.boundaryActivePosition,
          postStart: visible.postStart,
          keptCount: visible.kept.length,
          visibleTotal: visible.total,
          lastVisibleSeq,
          artifactCount,
          metadataBytes,
          result,
        };
        cache.set(scanKey, entry);
      } else {
        cache.delete(scanKey);
      }
    }
    return { result, roles, entry, visible, lastVisibleSeq, artifactCount };
  };
  if (
    cacheable &&
    cache &&
    query.messageRole === "assistant" &&
    !query.includeAttachments &&
    !query.downloadArtifactIds &&
    !query.runId
  ) {
    const filesKey = keyFor(undefined, true);
    const files = cache.get(filesKey);
    if (files?.revision === revision && files.assistantMask) {
      files.assistantResult ??= {
        kind: "list" as const,
        artifacts: files.result.artifacts.filter((_, index) => files.assistantMask![index] === 1),
      };
      return files.assistantResult;
    }
    if (projectAttachment && (!cached || files !== undefined)) {
      const scanned = scanAndCache(
        { ...query, messageRole: undefined, includeAttachments: true },
        filesKey,
        files,
      );
      if (scanned.roles) {
        const result = {
          kind: "list" as const,
          artifacts: scanned.result.artifacts.filter((_, index) => scanned.roles![index] === 1),
        };
        if (scanned.entry) {
          scanned.entry.assistantResult = result;
          cache.delete(key);
        } else {
          const resultBytes = Buffer.byteLength(JSON.stringify(result));
          if (resultBytes <= ARTIFACT_SUMMARY_CACHE_BYTES) {
            cache.set(key, {
              resultBytes,
              assistantMask: undefined,
              revision,
              indexedSeq: projection.state.indexedSeq,
              boundaryActivePosition: scanned.visible.boundaryActivePosition,
              postStart: scanned.visible.postStart,
              keptCount: scanned.visible.kept.length,
              visibleTotal: scanned.visible.total,
              lastVisibleSeq: scanned.lastVisibleSeq,
              artifactCount: scanned.artifactCount,
              metadataBytes: 0,
              result,
            });
          } else {
            cache.delete(key);
          }
        }
        return result;
      }
    }
    if (!cached && files?.assistantMask) {
      const assistantSeed: ArtifactSummaryCacheEntry = {
        ...files,
        result: files.assistantResult ?? {
          kind: "list" as const,
          artifacts: files.result.artifacts.filter((_, index) => files.assistantMask![index] === 1),
        },
        assistantMask: undefined,
        assistantResult: undefined,
        metadataBytes: 0,
      };
      return scanAndCache(query, key, assistantSeed).result;
    }
  }
  return scanAndCache(query, key, cached).result;
}

async function readArtifactList(
  scope: SessionTranscriptReadScope,
  query: Extract<SessionArtifactReadQuery, { kind: "list" }>,
  readers: ArtifactReaders,
): Promise<ArtifactRecord[]> {
  const { artifacts, visit, isDone } = createArtifactListCollector(query);
  await readers.visitSessionMessagesAsync(scope, visit, isDone);
  return artifacts;
}

export async function selectSessionArtifacts(
  scope: SessionTranscriptReadScope,
  query: SessionArtifactReadQuery,
  readers: ArtifactReaders,
): Promise<SessionArtifactReadResult> {
  if (query.kind === "download-grant" || query.kind === "download-response") {
    const selection = {
      sessionKey: query.sessionKey,
      runId: query.runId,
      messageRole: query.messageRole,
    };
    const artifact = parseTranscriptImageArtifactId(query.artifactId)
      ? await readTranscriptImageArtifact(
          scope,
          { ...selection, kind: "image", artifactId: query.artifactId, includeData: true },
          readers,
        )
      : (
          await readArtifactList(
            scope,
            {
              ...selection,
              kind: "list",
              includeDownloadData: true,
              downloadArtifactIds: [query.artifactId],
            },
            readers,
          )
        )[0];
    if (query.kind === "download-response") {
      return {
        kind: "download-response",
        response: artifact ? prepareArtifactDownloadResponse(artifact, query.response) : undefined,
      };
    }
    if (!artifact) {
      return { kind: "download-grant" };
    }
    if (parseManagedOutgoingArtifactId(artifact.id)) {
      return {
        kind: "download-grant",
        selection: { kind: "raw", artifact: toArtifactSummary(artifact) },
      };
    }
    const download = prepareArtifactDownload(artifact);
    return {
      kind: "download-grant",
      selection: download ? { kind: "prepared", download } : { kind: "raw", artifact },
    };
  }
  if (query.kind === "list") {
    const projectAttachment = query.includeAttachments
      ? (await import("./session-file-attachment-message.js")).sessionFileAttachmentMessage
      : undefined;
    const { artifacts, attachments, visit, isDone } = createArtifactListCollector(
      query,
      scope.sessionId,
      projectAttachment,
    );
    await readers.visitSessionMessagesAsync(scope, visit, isDone);
    return { kind: "list", artifacts, ...(attachments ? { attachments } : {}) };
  }
  if (query.kind === "image-page") {
    const page = await readers.readSessionMessagesPageWithStatsAsync(scope, {
      offset: 0,
      beforeSeq: query.beforeSeq,
      maxMessages: IMAGE_PAGE_MESSAGES,
      maxBytes: IMAGE_PAGE_BYTES,
      allowOversizedFirst: true,
      readOnly: true,
      captureReadWindow: true,
      expectedReadWindow: query.readWindow,
    });
    if (page.windowReset) {
      throw new SessionTranscriptProjectionUnavailableError(scope.sessionId, "window-changed");
    }
    const artifacts: ArtifactSummary[] = [];
    let omittedOversized = false;
    let next: { beforeSeq: number; imageOffset: number } | undefined;
    for (const message of page.messages.toReversed()) {
      const seq = asOptionalRecord(asOptionalRecord(message)?.["__openclaw"])?.seq;
      if (typeof seq !== "number") {
        continue;
      }
      const collected: (ArtifactRecord | undefined)[] = [];
      collectArtifactsFromMessage({
        message: projectTranscriptImageArtifacts(message),
        messageFallbackSeq: 1,
        collection: { artifacts: collected, count: 0 },
        sessionKey: query.sessionKey,
        runId: query.runId,
        messageRole: query.messageRole,
        imagesOnly: true,
      });
      const images = collected.toReversed();
      const start = query.beforeSeq === seq + 1 ? (query.imageOffset ?? 0) : 0;
      for (let index = start; index < images.length; index++) {
        const image = images[index];
        if (!image) {
          omittedOversized = true;
          continue;
        }
        artifacts.push(image);
        if (artifacts.length === query.limit) {
          next =
            index + 1 < images.length
              ? { beforeSeq: seq + 1, imageOffset: index + 1 }
              : seq > 1
                ? { beforeSeq: seq, imageOffset: 0 }
                : undefined;
          break;
        }
      }
      if (artifacts.length === query.limit) {
        break;
      }
    }
    if (artifacts.length < query.limit && page.olderOffset !== undefined) {
      const head = query.beforeSeq ?? page.totalMessages + 1;
      next = { beforeSeq: head - page.olderOffset, imageOffset: 0 };
    }
    return {
      kind: "image-page",
      artifacts,
      ...(omittedOversized ? { omittedOversized: true } : {}),
      ...(next && next.beforeSeq > 1 && page.readWindow
        ? { next: { ...next, readWindow: page.readWindow } }
        : {}),
    };
  }
  const artifact = await readTranscriptImageArtifact(scope, query, readers);
  return artifact ? { kind: "image", artifact } : { kind: "image" };
}

async function readTranscriptImageArtifact(
  scope: SessionTranscriptReadScope,
  query: Extract<SessionArtifactReadQuery, { kind: "image" }>,
  readers: ArtifactReaders,
): Promise<ArtifactRecord | undefined> {
  const reference = parseTranscriptImageArtifactId(query.artifactId);
  if (!reference) {
    return undefined;
  }
  const page = await readers.readSessionMessagesPageWithStatsAsync(scope, {
    offset: 0,
    beforeSeq: reference.messageSeq + 1,
    maxMessages: 1,
    maxBytes: MAX_PAYLOAD_BYTES - 4096,
    allowOversizedFirst: true,
  });
  const message = asOptionalRecord(page.messages[0]);
  const block = resolveTranscriptImageArtifactBlock(message, query.artifactId);
  if (
    !message ||
    !block ||
    (query.messageRole && message.role !== query.messageRole) ||
    (query.runId && resolveMessageRunId(message) !== query.runId)
  ) {
    return undefined;
  }
  const download = resolveBlockDownload(block, { includeData: query.includeData });
  if (download.mode !== "bytes") {
    return undefined;
  }
  return {
    id: query.artifactId,
    type: "image",
    title:
      asNonEmptyString(block.title) ??
      asNonEmptyString(block.fileName) ??
      asNonEmptyString(block.alt) ??
      "Image",
    mimeType: download.mimeType ?? "image/png",
    sizeBytes: download.sizeBytes,
    sessionKey: query.sessionKey,
    messageSeq: reference.messageSeq,
    source: "session-transcript",
    download: { mode: "bytes" },
    ...(download.data !== undefined ? { data: download.data } : {}),
  };
}
