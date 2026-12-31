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
import { readPreparedSessionEntryPublicationSource } from "../config/sessions/session-accessor.sqlite-entry-cache-publication-state.js";
import type { CurrentTranscriptProjection } from "../config/sessions/session-accessor.sqlite-projection-read.js";
import {
  iterateVisibleMessageRange,
  resolveVisibleMessagePositions,
} from "../config/sessions/session-accessor.sqlite-reset-window.js";
import {
  readCommittedTranscriptPrefix,
  readFinalSessionTranscriptProjection,
} from "../config/sessions/session-transcript-authority.js";
import { SessionTranscriptProjectionUnavailableError } from "../config/sessions/session-transcript-projection-error.js";
import { resolveSessionTranscriptReadFence } from "../config/sessions/session-transcript-read-fence.js";
import { LruCache } from "../infra/lru-cache.js";
import { hasUncommittedSqliteWrites } from "../infra/sqlite-schema-facts.js";
import { isImageMediaFact, readPersistedMediaFacts } from "../media/media-facts.js";
import { sessionChanges, type SessionRowChange } from "../sessions/session-row-changes.js";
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
  VisibleMessageCursorGuard,
} from "./session-transcript-read.types.js";
import {
  buildVisiblePrefixScopeToken,
  matchesVisiblePrefixCursor,
  visiblePrefixScopeToken,
} from "./session-visible-prefix-cursor.js";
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

type ArtifactDownloadHint = {
  messageSeq: number;
  title?: string;
  cursor?: VisibleMessageCursorGuard;
};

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
        hint?: ArtifactDownloadHint;
      }
    | {
        kind: "download-response";
        sessionKey: string;
        artifactId: string;
        response: ArtifactDownloadResponseRequest;
        hint?: ArtifactDownloadHint;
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
    fallbackTitle?: string;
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
      (params.fallbackTitle?.startsWith(`${type} `) ? params.fallbackTitle : undefined) ??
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

type ArtifactSummaryListQuery = Extract<SessionArtifactReadQuery, { kind: "list" }>;
type ArtifactSummaryListResult = Extract<SessionArtifactReadResult, { kind: "list" }>;
type ArtifactSummaryScope = { databasePath: string; agentId: string; sessionId: string };

export type ArtifactSummaryExternalSeed = {
  scopeToken: string;
  revision: string;
  baseBytes: number;
  indexedSeq: number;
  boundaryActivePosition: number | undefined;
  postStart: number;
  keptCount: number;
  visibleTotal: number;
  lastVisibleSeq: number | undefined;
  artifactCount: number;
  metadataBytes: number;
  attachmentsTruncated: boolean;
};

export type ArtifactSummarySyncPayload =
  | { sync: "unchanged" }
  | {
      sync: "delta";
      baseRevision: string;
      deltaBytes: number;
      artifacts: ArtifactRecord[];
      attachments?: ArtifactsListResult["attachments"];
      assistantMask?: Uint8Array;
      filesTooBig?: true;
      cursor: ArtifactSummaryExternalSeed;
    }
  | {
      sync: "full";
      payloadBytes: number;
      assistantMask?: Uint8Array;
      filesTooBig?: true;
      cursor: ArtifactSummaryExternalSeed;
    };

type ArtifactSummaryCacheEntry = {
  session: { sessionKey: string; sessionId: string };
  cursor: ArtifactSummaryExternalSeed;
  resultBytes: number;
  assistantMask?: Uint8Array;
  assistantResult?: ArtifactSummaryListResult;
  result: ArtifactSummaryListResult;
};

const mainProcessSummaryLists = new LruCache<ArtifactSummaryCacheEntry>(512, {
  maxBytes: ARTIFACT_SUMMARY_CACHE_BYTES,
  sizeOf: (entry) => entry.resultBytes,
});
const oversizedFilesKeys = new LruCache<true>(512);

export function isCacheableArtifactSummaryListQuery(
  query: SessionArtifactReadQuery,
): query is ArtifactSummaryListQuery {
  return query.kind === "list" && query.includeDownloadData === false && !query.downloadArtifactIds;
}

const mainSummaryCacheKey = (
  scope: ArtifactSummaryScope,
  query: Pick<
    ArtifactSummaryListQuery,
    "sessionKey" | "runId" | "messageRole" | "includeAttachments"
  >,
) =>
  JSON.stringify([
    scope.databasePath,
    scope.agentId,
    scope.sessionId,
    query.sessionKey,
    query.runId,
    query.messageRole,
    Boolean(query.includeAttachments),
  ]);

let stopTrackingSummaries: (() => void) | undefined;

function forgetSummary(cacheKey: string) {
  mainProcessSummaryLists.delete(cacheKey);
  if (!mainProcessSummaryLists.size) {
    stopTrackingSummaries?.();
    stopTrackingSummaries = undefined;
  }
}

function trackSummaryPrefix(change: SessionRowChange) {
  if (!("sessionKey" in change) || change.scope !== "transcript" || !change.storePath) {
    return;
  }
  const current = readFinalSessionTranscriptProjection(change);
  if (
    !current?.unchangedPrefix ||
    current.needsRebuild !== 0 ||
    current.indexedSeq !== current.rawSeq
  ) {
    return;
  }
  const { identity } = readPreparedSessionEntryPublicationSource(change);
  if (typeof identity !== "string" || !identity) {
    return;
  }
  const { sessionId } = current;
  const generation = current.unchangedPrefix.previousGeneration;
  const previousToken = visiblePrefixScopeToken(identity, generation);
  // A writer can report a different agent or a physical path instead of an alias.
  // Check only retained cursors. Keep every caller's results under its original key.
  for (const key of mainProcessSummaryLists.keys()) {
    const entry = mainProcessSummaryLists.peek(key);
    if (
      !entry ||
      entry.session.sessionId !== sessionId ||
      entry.session.sessionKey !== change.sessionKey ||
      entry.cursor.scopeToken !== previousToken
    ) {
      continue;
    }
    const { cursor } = entry;
    const prefix = readCommittedTranscriptPrefix(
      change,
      { sessionId, generation, rawSeq: cursor.indexedSeq },
      identity,
    );
    if (!prefix || prefix.rawSeq === null || prefix.rawSeq <= cursor.indexedSeq) {
      continue;
    }
    // An attachment can rewrite the new prompt. Retain the old revision and
    // position so the reader still validates the visible prefix.
    mainProcessSummaryLists.replaceExisting(key, {
      ...entry,
      cursor: { ...cursor, scopeToken: visiblePrefixScopeToken(identity, prefix.generation) },
    });
  }
}

const isAssistantDerivedQuery = (query: ArtifactSummaryListQuery) =>
  query.messageRole === "assistant" &&
  !query.includeAttachments &&
  !query.downloadArtifactIds &&
  !query.runId;

type PreparedArtifactSummaryWorkerSeed = {
  workerQuery: ArtifactSummaryListQuery;
  seed?: ArtifactSummaryExternalSeed;
  baseEntry?: ArtifactSummaryCacheEntry;
  derivedFromFiles: boolean;
};

export function prepareArtifactSummaryWorkerSeed(
  scope: ArtifactSummaryScope,
  query: ArtifactSummaryListQuery,
): PreparedArtifactSummaryWorkerSeed {
  if (isAssistantDerivedQuery(query)) {
    const filesQuery: ArtifactSummaryListQuery = {
      ...query,
      messageRole: undefined,
      includeAttachments: true,
    };
    const filesKey = mainSummaryCacheKey(scope, filesQuery);
    if (!oversizedFilesKeys.get(filesKey)) {
      const filesEntry = mainProcessSummaryLists.get(filesKey);
      return {
        workerQuery: filesQuery,
        seed: filesEntry?.assistantMask
          ? { ...filesEntry.cursor, baseBytes: filesEntry.resultBytes }
          : undefined,
        baseEntry: filesEntry?.assistantMask ? filesEntry : undefined,
        derivedFromFiles: true,
      };
    }
  }
  const exact = mainProcessSummaryLists.get(mainSummaryCacheKey(scope, query));
  return {
    workerQuery: query,
    seed: exact ? { ...exact.cursor, baseBytes: exact.resultBytes } : undefined,
    baseEntry: exact,
    derivedFromFiles: false,
  };
}

export function lookupCachedArtifactDownloadHint(
  scope: ArtifactSummaryScope,
  query: Extract<SessionArtifactReadQuery, { kind: "download-grant" | "download-response" }>,
): ArtifactDownloadHint | undefined {
  if (parseTranscriptImageArtifactId(query.artifactId)) {
    return undefined;
  }
  const roles =
    !query.runId && query.messageRole ? [query.messageRole, undefined] : [query.messageRole];
  for (const messageRole of roles) {
    for (const includeAttachments of [true, false]) {
      const entry = mainProcessSummaryLists.get(
        mainSummaryCacheKey(scope, { ...query, messageRole, includeAttachments }),
      );
      if (!entry) {
        continue;
      }
      const match = entry.result.artifacts.find((artifact) => artifact.id === query.artifactId);
      if (match?.messageSeq && Number.isInteger(match.messageSeq) && match.messageSeq > 0) {
        return {
          messageSeq: match.messageSeq,
          title: match.title,
          cursor: {
            scopeToken: entry.cursor.scopeToken,
            indexedSeq: entry.cursor.indexedSeq,
            boundaryActivePosition: entry.cursor.boundaryActivePosition,
            postStart: entry.cursor.postStart,
            keptCount: entry.cursor.keptCount,
            visibleTotal: entry.cursor.visibleTotal,
            lastVisibleSeq: entry.cursor.lastVisibleSeq,
          },
        };
      }
    }
  }
  return undefined;
}

function deriveAssistantSummaryResult(entry: ArtifactSummaryCacheEntry): ArtifactSummaryListResult {
  entry.assistantResult ??= {
    kind: "list",
    artifacts: entry.result.artifacts.filter((_, index) => entry.assistantMask![index] === 1),
  };
  return entry.assistantResult;
}

function storeMainProcessSummaryEntry(
  cacheKey: string,
  session: ArtifactSummaryCacheEntry["session"],
  cursor: ArtifactSummaryExternalSeed,
  result: ArtifactSummaryListResult,
  payloadBytes: number,
  assistantMask?: Uint8Array,
): ArtifactSummaryCacheEntry | undefined {
  const resultBytes = payloadBytes + (assistantMask?.byteLength ?? 0);
  if (resultBytes > ARTIFACT_SUMMARY_CACHE_BYTES) {
    forgetSummary(cacheKey);
    return undefined;
  }
  const entry: ArtifactSummaryCacheEntry = {
    session,
    cursor: { ...cursor, baseBytes: resultBytes },
    resultBytes,
    assistantMask,
    result,
  };
  mainProcessSummaryLists.set(cacheKey, entry);
  stopTrackingSummaries ??= sessionChanges.subscribeFacts(trackSummaryPrefix);
  return entry;
}

function mergeAttachmentDelta(
  base: ArtifactsListResult["attachments"] | undefined,
  delta: ArtifactsListResult["attachments"] | undefined,
): ArtifactsListResult["attachments"] | undefined {
  return base
    ? {
        sessionId: base.sessionId,
        messages: [...base.messages, ...(delta?.messages ?? [])],
        ...(base.truncated || delta?.truncated ? { truncated: true } : {}),
      }
    : delta;
}

export function applyArtifactSummaryWorkerSync(
  scope: ArtifactSummaryScope,
  query: ArtifactSummaryListQuery,
  workerResult: ArtifactSummaryListResult,
  sync: ArtifactSummarySyncPayload,
  prepared?: PreparedArtifactSummaryWorkerSeed,
): ArtifactSummaryListResult {
  const exactKey = mainSummaryCacheKey(scope, query);
  const derived = Boolean(prepared?.derivedFromFiles);
  const filesKey = mainSummaryCacheKey(scope, {
    ...query,
    messageRole: undefined,
    includeAttachments: true,
  });
  const cacheKey = derived ? filesKey : exactKey;
  if (sync.sync === "unchanged") {
    const base = prepared?.baseEntry ?? mainProcessSummaryLists.get(cacheKey);
    return structuredClone(
      !base
        ? workerResult
        : derived && base.assistantMask
          ? deriveAssistantSummaryResult(base)
          : base.result,
    );
  }
  const session = { sessionId: scope.sessionId, sessionKey: query.sessionKey };
  if (sync.filesTooBig) {
    oversizedFilesKeys.set(filesKey, true);
    forgetSummary(filesKey);
    if (derived) {
      if (sync.sync === "delta" && prepared?.baseEntry?.assistantMask) {
        return structuredClone({
          kind: "list",
          artifacts: [
            ...deriveAssistantSummaryResult(prepared.baseEntry).artifacts,
            ...sync.artifacts,
          ],
        });
      }
      storeMainProcessSummaryEntry(
        exactKey,
        session,
        { ...sync.cursor, metadataBytes: 0, attachmentsTruncated: false },
        workerResult,
        sync.sync === "full" ? sync.payloadBytes : ARTIFACT_SUMMARY_CACHE_BYTES + 1,
      );
      return structuredClone(workerResult);
    }
    if (sync.sync === "delta" && prepared?.baseEntry) {
      const base = prepared.baseEntry;
      const attachments = mergeAttachmentDelta(base.result.attachments, sync.attachments);
      return structuredClone({
        kind: "list",
        artifacts: [...base.result.artifacts, ...sync.artifacts],
        ...(attachments ? { attachments } : {}),
      });
    }
    return workerResult;
  }
  if (cacheKey === filesKey) {
    oversizedFilesKeys.delete(filesKey);
  }
  if (sync.sync === "delta") {
    const base = prepared?.baseEntry ?? mainProcessSummaryLists.get(cacheKey);
    if (!base) {
      return workerResult;
    }
    const attachments = mergeAttachmentDelta(base.result.attachments, sync.attachments);
    const merged: ArtifactSummaryListResult = {
      kind: "list",
      artifacts: [...base.result.artifacts, ...sync.artifacts],
      ...(attachments ? { attachments } : {}),
    };
    let mask: Uint8Array | undefined;
    if (base.assistantMask && sync.assistantMask) {
      mask = new Uint8Array(base.assistantMask.length + sync.assistantMask.length);
      mask.set(base.assistantMask, 0);
      mask.set(sync.assistantMask, base.assistantMask.length);
    }
    const payloadBytes =
      base.resultBytes -
      (base.assistantMask?.byteLength ?? 0) +
      sync.deltaBytes +
      (base.result.artifacts.length > 0 && sync.artifacts.length > 0 ? 1 : 0) +
      ((base.result.attachments?.messages.length ?? 0) > 0 &&
      (sync.attachments?.messages.length ?? 0) > 0
        ? 1
        : 0);
    const current = mainProcessSummaryLists.get(cacheKey);
    const stored =
      !current ||
      current.cursor.revision === sync.baseRevision ||
      sync.cursor.indexedSeq > current.cursor.indexedSeq
        ? storeMainProcessSummaryEntry(cacheKey, session, sync.cursor, merged, payloadBytes, mask)
        : undefined;
    return structuredClone(
      derived && mask
        ? stored
          ? deriveAssistantSummaryResult(stored)
          : { kind: "list", artifacts: merged.artifacts.filter((_, i) => mask[i] === 1) }
        : merged,
    );
  }
  const stored = storeMainProcessSummaryEntry(
    cacheKey,
    session,
    sync.cursor,
    workerResult,
    sync.payloadBytes,
    sync.assistantMask,
  );
  if (derived && cacheKey !== exactKey) {
    forgetSummary(exactKey);
  }
  return structuredClone(
    derived && sync.assistantMask
      ? stored
        ? deriveAssistantSummaryResult(stored)
        : {
            kind: "list",
            artifacts: workerResult.artifacts.filter((_, i) => sync.assistantMask![i] === 1),
          }
      : workerResult,
  );
}

function canExtendSummaryCursor(
  projection: CurrentTranscriptProjection,
  visible: ReturnType<typeof resolveVisibleMessagePositions>,
  cursor: ArtifactSummaryExternalSeed,
  scopeToken: string,
): boolean {
  return matchesVisiblePrefixCursor(projection, visible, cursor, scopeToken);
}

function collectArtifactSummaryRange(
  projection: CurrentTranscriptProjection,
  scanQuery: ArtifactSummaryListQuery,
  projectAttachment: AttachmentProjector | undefined,
  options: {
    start: number;
    endExclusive: number;
    initialLastVisibleSeq: number | undefined;
    seed?: ArtifactListCollectorSeed;
    initialRoles?: number[];
  },
) {
  const { artifacts, attachments, visit, getState } = createArtifactListCollector(
    { ...scanQuery, includeDownloadData: false },
    projection.resolved.sessionId,
    scanQuery.includeAttachments ? projectAttachment : undefined,
    options.seed,
  );
  let roles = options.initialRoles;
  let lastVisibleSeq = options.initialLastVisibleSeq;
  for (const row of iterateVisibleMessageRange(projection, options.start, options.endExclusive)) {
    lastVisibleSeq = row.eventSeq;
    const message = asOptionalRecord(row.event)?.message;
    if (message !== undefined) {
      visit(message, row.seq, row);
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
  return {
    result: { kind: "list" as const, artifacts, ...(attachments ? { attachments } : {}) },
    artifacts,
    attachments,
    roles,
    lastVisibleSeq,
    ...getState(),
  };
}

export function readArtifactSummariesSyncFromProjection(
  projection: CurrentTranscriptProjection,
  query: ArtifactSummaryListQuery,
  projectAttachment?: AttachmentProjector,
  externalSeed?: ArtifactSummaryExternalSeed,
  assistantFallback?: boolean,
): { result: ArtifactSummaryListResult; summarySync?: ArtifactSummarySyncPayload } {
  const cacheable =
    !hasUncommittedSqliteWrites(projection.database.db) &&
    !resolveSessionTranscriptReadFence(projection.resolved);
  const scopeToken = buildVisiblePrefixScopeToken(projection);
  const revision = JSON.stringify([
    projection.state.indexedSeq,
    projection.state.leafEventId,
    projection.state.activeMessageCount,
  ]);
  if (
    cacheable &&
    externalSeed &&
    externalSeed.scopeToken === scopeToken &&
    externalSeed.revision === revision
  ) {
    return { result: { kind: "list", artifacts: [] }, summarySync: { sync: "unchanged" } };
  }
  const visible = resolveVisibleMessagePositions(projection);
  const trackRoles =
    cacheable &&
    Boolean(query.includeAttachments) &&
    !query.messageRole &&
    !query.downloadArtifactIds;
  const makeCursor = (
    collected: Pick<
      ReturnType<typeof collectArtifactSummaryRange>,
      "lastVisibleSeq" | "artifactCount" | "metadataBytes" | "attachments"
    >,
    baseBytes = 0,
  ): ArtifactSummaryExternalSeed => ({
    scopeToken,
    revision,
    baseBytes,
    indexedSeq: projection.state.indexedSeq,
    boundaryActivePosition: visible.boundaryActivePosition,
    postStart: visible.postStart,
    keptCount: visible.kept.length,
    visibleTotal: visible.total,
    lastVisibleSeq: collected.lastVisibleSeq,
    artifactCount: collected.artifactCount,
    metadataBytes: collected.metadataBytes,
    attachmentsTruncated: Boolean(collected.attachments?.truncated),
  });
  if (
    cacheable &&
    externalSeed &&
    canExtendSummaryCursor(projection, visible, externalSeed, scopeToken)
  ) {
    const delta = collectArtifactSummaryRange(projection, query, projectAttachment, {
      start: externalSeed.visibleTotal,
      endExclusive: visible.total,
      initialLastVisibleSeq: externalSeed.lastVisibleSeq,
      initialRoles: trackRoles ? [] : undefined,
      seed: {
        artifacts: [],
        artifactCount: externalSeed.artifactCount,
        attachments: query.includeAttachments
          ? {
              sessionId: projection.resolved.sessionId,
              messages: [],
              ...(externalSeed.attachmentsTruncated ? { truncated: true } : {}),
            }
          : undefined,
        metadataBytes: externalSeed.metadataBytes,
      },
    });
    const deltaBytes =
      (delta.artifacts.length > 0 ? Buffer.byteLength(JSON.stringify(delta.artifacts)) - 2 : 0) +
      (delta.attachments && delta.attachments.messages.length > 0
        ? Buffer.byteLength(JSON.stringify(delta.attachments.messages)) - 2
        : 0) +
      (!externalSeed.attachmentsTruncated && delta.attachments?.truncated
        ? Buffer.byteLength(',"truncated":true')
        : 0);
    const tooBig =
      trackRoles &&
      (!delta.roles ||
        externalSeed.baseBytes + deltaBytes + delta.roles.length + 2 >
          ARTIFACT_SUMMARY_CACHE_BYTES);
    if (tooBig && assistantFallback) {
      return {
        result: { kind: "list", artifacts: [] },
        summarySync: {
          sync: "delta",
          baseRevision: externalSeed.revision,
          deltaBytes: 0,
          artifacts: delta.roles ? delta.artifacts.filter((_, i) => delta.roles![i] === 1) : [],
          filesTooBig: true,
          cursor: makeCursor(delta),
        },
      };
    }
    return {
      result: { kind: "list", artifacts: [] },
      summarySync: {
        sync: "delta",
        baseRevision: externalSeed.revision,
        deltaBytes,
        artifacts: delta.artifacts,
        ...(delta.attachments ? { attachments: delta.attachments } : {}),
        ...(!tooBig && delta.roles ? { assistantMask: Uint8Array.from(delta.roles) } : {}),
        ...(tooBig ? { filesTooBig: true } : {}),
        cursor: makeCursor(delta),
      },
    };
  }
  const scanQuery: ArtifactSummaryListQuery =
    !cacheable && assistantFallback
      ? { ...query, messageRole: "assistant", includeAttachments: false }
      : query;
  const collected = collectArtifactSummaryRange(projection, scanQuery, projectAttachment, {
    start: 0,
    endExclusive: visible.total,
    initialLastVisibleSeq: undefined,
    initialRoles: trackRoles ? [] : undefined,
  });
  if (!cacheable) {
    return { result: collected.result };
  }
  const fullBytes = Buffer.byteLength(JSON.stringify(collected.result));
  const tooBig =
    fullBytes + (collected.roles?.length ?? 0) > ARTIFACT_SUMMARY_CACHE_BYTES ||
    (trackRoles && !collected.roles);
  if (tooBig) {
    if (assistantFallback && collected.roles) {
      const assistantResult: ArtifactSummaryListResult = {
        kind: "list",
        artifacts: collected.result.artifacts.filter((_, i) => collected.roles![i] === 1),
      };
      const assistantBytes = Buffer.byteLength(JSON.stringify(assistantResult));
      return {
        result: assistantResult,
        summarySync: {
          sync: "full",
          payloadBytes: assistantBytes,
          filesTooBig: true,
          cursor: {
            ...makeCursor(collected, assistantBytes),
            metadataBytes: 0,
            attachmentsTruncated: false,
          },
        },
      };
    }
    return {
      result: collected.result,
      ...(trackRoles
        ? {
            summarySync: {
              sync: "full",
              payloadBytes: fullBytes,
              filesTooBig: true,
              cursor: makeCursor(collected, fullBytes),
            },
          }
        : {}),
    };
  }
  const assistantMask = collected.roles ? Uint8Array.from(collected.roles) : undefined;
  return {
    result: collected.result,
    summarySync: {
      sync: "full",
      payloadBytes: fullBytes,
      ...(assistantMask ? { assistantMask } : {}),
      cursor: makeCursor(collected, fullBytes + (assistantMask?.byteLength ?? 0)),
    },
  };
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

async function readArtifactByHint(
  scope: SessionTranscriptReadScope,
  query: Extract<SessionArtifactReadQuery, { kind: "download-grant" | "download-response" }>,
  hint: ArtifactDownloadHint,
  readers: ArtifactReaders,
): Promise<ArtifactRecord | undefined> {
  if (
    !readers.readVisibleMessageBySeqAsync ||
    !Number.isInteger(hint.messageSeq) ||
    hint.messageSeq <= 0
  ) {
    return undefined;
  }
  const direct = await readers.readVisibleMessageBySeqAsync(scope, hint.messageSeq, hint.cursor);
  const message = asOptionalRecord(direct?.message);
  if (!message || direct?.seq !== hint.messageSeq) {
    return undefined;
  }
  const allowGeneratedTitle = query.kind === "download-response" || hint.cursor !== undefined;
  const artifacts: ArtifactRecord[] = [];
  collectArtifactsFromMessage({
    message,
    messageFallbackSeq: direct.seq,
    collection: { artifacts, count: 0 },
    sessionKey: query.sessionKey,
    runId: query.runId,
    messageRole: query.messageRole,
    includeDownloadData: true,
    downloadArtifactIds: new Set([query.artifactId]),
    ...(allowGeneratedTitle ? { fallbackTitle: hint.title } : {}),
  });
  return artifacts.find((artifact) => artifact.id === query.artifactId);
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
      : ((query.hint ? await readArtifactByHint(scope, query, query.hint, readers) : undefined) ??
        (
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
        )[0]);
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
