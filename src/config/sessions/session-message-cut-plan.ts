import { randomUUID } from "node:crypto";
import { asOptionalRecord as asRecord } from "@openclaw/normalization-core/record-coerce";
import { parseCompactionDetails } from "../../../packages/agent-core/src/harness/compaction/compaction-details.js";
import { readMessageWorkContext } from "../../chat/work-context.js";
import { assertModelSelectionUnlocked } from "../../sessions/model-overrides.js";
import { isIncognitoSessionKey } from "../../shared/incognito-session-key.js";
import { forkCliHistoryBoundary } from "./cli-history-boundary.js";
import type { TranscriptEvent } from "./session-accessor.sqlite-contract.js";
import type {
  SessionEditorMediaRef,
  SessionMessageCutMutationResult,
} from "./session-accessor.types.js";
import { findSessionTranscriptHeader } from "./session-entry-codec.js";
import { buildSessionForkSource } from "./session-entry-lineage.js";
import { SESSION_RUN_USAGE_CLEAR_PATCH } from "./session-entry-projection.js";
import { buildSessionCreationStamp } from "./session-entry-provenance.js";
import { inheritSessionSelection } from "./session-entry-selection.js";
import { extractEditorText } from "./session-message-cut-content.js";
import type {
  SessionMessageCutIntent,
  SessionMessageCutResult,
} from "./session-message-cut.types.js";
import { createSessionTranscriptHeader, markPrivateTranscriptHeader } from "./transcript-header.js";
import {
  isSessionTranscriptLeafControl,
  relinkSelectedTranscriptEntry,
  scanSessionTranscriptTree,
  selectSessionTranscriptTreePathNodes,
  selectSessionTranscriptTreeTipNodes,
} from "./transcript-tree.js";
import type { InternalSessionEntry as SessionEntry } from "./types.js";
import { MIN_READABLE_SESSION_VERSION } from "./version.js";

type MessageCut = {
  status: "cut";
  message: Record<string, unknown>;
  parentId: string | null;
  prefix: TranscriptEvent[];
};

export type SessionMessageCutPlan =
  | Exclude<SessionMessageCutResult, { status: "created" }>
  | {
      status: "prepared";
      header: ReturnType<typeof createSessionTranscriptHeader>;
      events: TranscriptEvent[];
      result: Extract<SessionMessageCutResult, { status: "created" }>;
    };

export type SessionMessageCutInPlacePlan =
  | Exclude<SessionMessageCutResult, { status: "created" }>
  | {
      status: "prepared";
      leafEvent: TranscriptEvent;
      result: Extract<SessionMessageCutResult, { status: "created" }>;
    };

type SessionMessageCutTarget = {
  eventType: string | null;
  messageRole: string | null;
  repointTargetId: string | null;
  onActivePath: boolean;
};

export type SessionMessageCutReader = {
  readTarget(entryId: string): SessionMessageCutTarget | undefined;
  readEditorMessage(entryId: string): Record<string, unknown> | undefined;
  isBranchTip(entryId: string): boolean;
  selectedCompactions(targetId: string | null): { count: number; degraded: boolean } | undefined;
  canonicalBranchPathSeqs?(leafEventId: string): readonly number[] | undefined;
  activeLeafEventId(): string | null;
  tailEventId(): string | null;
  allocateEventId(): string;
};

export function summarizeSelectedCompactions<T>(
  events: Iterable<T>,
  eventType: (event: T) => unknown,
  isDegraded?: (event: T) => boolean,
) {
  let count = 0;
  let degraded = false;
  for (const event of events) {
    const type = eventType(event);
    if (type === "reset") {
      count = 0;
    } else if (type === "compaction") {
      count++;
      degraded ||= isDegraded?.(event) === true;
    }
  }
  return { count, degraded };
}

export function isDegradedCompactionEvent(event: unknown): boolean {
  const record = asRecord(event);
  return (
    record?.type === "compaction" &&
    parseCompactionDetails(record.details)?.qualityDegraded === true
  );
}

export function createMemorySessionMessageCutReader(
  events: readonly unknown[],
): SessionMessageCutReader {
  const tree = scanSessionTranscriptTree(events);
  const activeIds = new Set(
    selectSessionTranscriptTreePathNodes(tree, tree.leafId).map((node) => node.id),
  );
  let controlId: string | undefined;
  const allocateEventId = () => {
    for (; controlId === undefined;) {
      const candidate = randomUUID().slice(0, 8);
      if (!tree.byId.has(candidate)) {
        controlId = candidate;
      }
    }
    return controlId;
  };
  const resolve = (targetId: string | null) =>
    scanSessionTranscriptTree([
      ...events,
      { type: "leaf", id: allocateEventId(), parentId: tree.nodes.at(-1)?.id ?? null, targetId },
    ]);
  return {
    readTarget(entryId) {
      const node = tree.byId.get(entryId);
      if (!node) {
        return undefined;
      }
      const record = asRecord(node.entry);
      const role = asRecord(record?.message)?.role;
      return {
        eventType: typeof record?.type === "string" ? record.type : null,
        messageRole: typeof role === "string" ? role : null,
        onActivePath: activeIds.has(entryId),
        repointTargetId: node.parentId,
      };
    },
    readEditorMessage: (entryId) => asRecord(asRecord(tree.byId.get(entryId)?.entry)?.message),
    isBranchTip(entryId) {
      const node = tree.byId.get(entryId);
      return (
        node !== undefined &&
        !isSessionTranscriptLeafControl(node.entry) &&
        resolve(entryId).leafId === entryId &&
        selectSessionTranscriptTreeTipNodes(tree).some((tip) => tip.id === entryId)
      );
    },
    selectedCompactions(targetId) {
      const selected = resolve(targetId);
      return selected.leafId === targetId
        ? summarizeSelectedCompactions(
            selectSessionTranscriptTreePathNodes(selected, targetId),
            ({ entry }) => asRecord(entry)?.type,
            ({ entry }) => isDegradedCompactionEvent(entry),
          )
        : undefined;
    },
    activeLeafEventId: () => tree.leafId,
    tailEventId: () => tree.nodes.at(-1)?.id ?? null,
    allocateEventId,
  };
}

export function planSessionMessageCut(
  entry: SessionEntry | undefined,
  events: readonly TranscriptEvent[],
  params: SessionMessageCutIntent & { mode: "fork" },
  sourceRepositoryWorkspaceId?: string,
  hasDegradedCompaction?: (prefix: readonly TranscriptEvent[]) => boolean,
): SessionMessageCutPlan {
  const refusal = refuseUnselectableMessageCut(entry, params, sourceRepositoryWorkspaceId);
  if (refusal) {
    return refusal;
  }
  const currentEntry = entry!;
  const cut = resolveForkPrefix(events, params.entryId);
  if (cut.status !== "cut") {
    return cut;
  }
  const fork = prepareForkedMessageCut(currentEntry, params, {
    cwd: readTranscriptHeaderCwd(events),
    version: findSessionTranscriptHeader(events)?.version,
    leafEventId: readLastEventId(cut.prefix),
    message: cut.message,
    degraded: () =>
      hasDegradedCompaction
        ? hasDegradedCompaction(cut.prefix)
        : cut.prefix.some((event) => isDegradedCompactionEvent(event)),
  });
  return fork.status === "prepared" ? { ...fork, events: [fork.header, ...cut.prefix] } : fork;
}

export function planSharedSessionMessageCut(
  currentEntry: SessionEntry,
  reader: SessionMessageCutReader,
  params: SessionMessageCutIntent & { mode: "fork" },
  source: { header: TranscriptEvent; leafEventId: string },
  sourceRepositoryWorkspaceId?: string,
) {
  const refusal = refuseUnselectableMessageCut(currentEntry, params, sourceRepositoryWorkspaceId);
  if (refusal) {
    return refusal;
  }
  const target = reader.readTarget(params.entryId);
  const compactions = reader.selectedCompactions(source.leafEventId);
  if (
    target?.eventType !== "message" ||
    target.messageRole !== "user" ||
    !target.onActivePath ||
    !compactions
  ) {
    return undefined;
  }
  const message = reader.readEditorMessage(params.entryId);
  return message
    ? prepareForkedMessageCut(currentEntry, params, {
        cwd: readTranscriptHeaderCwd([source.header]),
        version: findSessionTranscriptHeader([source.header])?.version,
        leafEventId: source.leafEventId,
        message,
        degraded: () => compactions.degraded,
      })
    : undefined;
}

function prepareForkedMessageCut(
  currentEntry: SessionEntry,
  params: SessionMessageCutIntent,
  source: {
    cwd: string | undefined;
    version: number | undefined;
    leafEventId: string | null;
    message: Record<string, unknown>;
    degraded: () => boolean;
  },
) {
  if (
    currentEntry.repositoryWorkspaceId &&
    (!params.repositoryWorkspaceId ||
      params.repositoryWorkspaceId === currentEntry.repositoryWorkspaceId)
  ) {
    throw new Error("Repository session fork requires its own prepared workspace");
  }
  if (settledWorkspaceConflicts(currentEntry, params)) {
    return { status: "conflict" as const };
  }
  const sessionId = randomUUID();
  const header = createSessionTranscriptHeader({
    cwd: source.cwd,
    sessionId,
    version: source.version ?? MIN_READABLE_SESSION_VERSION,
    inheritedThrough: source.leafEventId === null ? [] : [source.leafEventId],
  });
  return {
    status: "prepared" as const,
    header: currentEntry.privateSession ? markPrivateTranscriptHeader(header) : header,
    result: {
      status: "created" as const,
      key: params.targetKey,
      entry: buildMessageCutSessionEntry(currentEntry, params, sessionId, source.degraded()),
      ...readMessageCutEditorFields(source.message),
    },
  };
}

export function planInPlaceSessionMessageCut(
  entry: SessionEntry | undefined,
  reader: SessionMessageCutReader,
  params: SessionMessageCutIntent & { mode: "rewind" | "switch" },
  sourceRepositoryWorkspaceId?: string,
): SessionMessageCutInPlacePlan {
  const refusal = refuseUnselectableMessageCut(entry, params, sourceRepositoryWorkspaceId);
  if (refusal) {
    return refusal;
  }
  const currentEntry = entry!;
  const target = reader.readTarget(params.entryId);
  if (!target) {
    return { status: "missing-entry" };
  }
  let message: Record<string, unknown> | undefined;
  let repointTargetId: string | null;
  if (params.mode === "switch") {
    if (target.eventType === "leaf" || !reader.isBranchTip(params.entryId)) {
      return { status: "not-branch-tip" };
    }
    if (reader.activeLeafEventId() === params.entryId) {
      return { status: "already-active" };
    }
    repointTargetId = params.entryId;
  } else {
    if (target.eventType !== "message" || target.messageRole !== "user") {
      return { status: "not-user-message" };
    }
    if (!target.onActivePath) {
      return { status: "off-active-path" };
    }
    repointTargetId = target.repointTargetId;
  }
  const compactions = reader.selectedCompactions(repointTargetId);
  if (!compactions) {
    return { status: params.mode === "switch" ? "not-branch-tip" : "off-active-path" };
  }
  if (settledWorkspaceConflicts(currentEntry, params)) {
    return { status: "conflict" };
  }
  if (params.mode === "rewind") {
    message = reader.readEditorMessage(params.entryId);
  }
  return {
    status: "prepared",
    leafEvent: {
      type: "leaf",
      id: reader.allocateEventId(),
      parentId: reader.tailEventId(),
      timestamp: new Date().toISOString(),
      targetId: repointTargetId,
      billsDisplaced: true,
    },
    result: {
      status: "created",
      key: params.targetKey,
      entry: buildMessageCutSessionEntry(
        currentEntry,
        params,
        currentEntry.sessionId,
        compactions.degraded,
        compactions.count,
      ),
      ...readMessageCutEditorFields(message),
    },
  };
}

function refuseUnselectableMessageCut(
  currentEntry: SessionEntry | undefined,
  params: SessionMessageCutIntent,
  sourceRepositoryWorkspaceId?: string,
): Exclude<SessionMessageCutResult, { status: "created" }> | undefined {
  if (!currentEntry?.sessionId) {
    return { status: "missing-session" };
  }
  if (
    !params.expectedState ||
    currentEntry.sessionId !== params.expectedState.sessionId ||
    currentEntry.lifecycleRevision !== params.expectedState.lifecycleRevision
  ) {
    return { status: "conflict" };
  }
  if (
    sourceRepositoryWorkspaceId !== undefined &&
    currentEntry.repositoryWorkspaceId !== sourceRepositoryWorkspaceId
  ) {
    throw new Error("Repository workspace changed before session fork");
  }
  assertModelSelectionUnlocked(
    currentEntry,
    "Session history changes are unavailable while model selection is locked.",
  );
  return undefined;
}

function settledWorkspaceConflicts(
  currentEntry: SessionEntry,
  params: SessionMessageCutIntent,
): boolean {
  const workspace = params.settledLocalWorkspace;
  return Boolean(
    workspace &&
    (params.mode === "fork" ||
      currentEntry.worktree?.id !== workspace.worktreeId ||
      currentEntry.sessionId !== workspace.sessionId ||
      (currentEntry.lifecycleRevision ?? null) !== workspace.lifecycleRevision),
  );
}

function buildMessageCutSessionEntry(
  currentEntry: SessionEntry,
  params: SessionMessageCutIntent,
  sessionId: string,
  compactionQualityDegraded: boolean,
  compactionCount?: number,
): SessionEntry {
  const forked = params.mode === "fork";
  const workspace = params.settledLocalWorkspace;
  const lifecycleRevision = randomUUID();
  return {
    ...(forked ? inheritSessionSelection(currentEntry) : currentEntry),
    ...(forked ? { cliHistoryBoundary: forkCliHistoryBoundary(currentEntry, sessionId) } : {}),
    sessionId,
    lifecycleRevision,
    localWorkspaceHandoff: workspace
      ? {
          worktreeId: workspace.worktreeId,
          fromSessionId: workspace.sessionId,
          toSessionId: sessionId,
          lifecycleRevision: workspace.lifecycleRevision,
          projectionRevision: workspace.projectionRevision,
        }
      : undefined,
    updatedAt: Date.now(),
    systemSent: false,
    abortedLastRun: false,
    lifecycleRunId: undefined,
    lastRunId: undefined,
    startedAt: undefined,
    endedAt: undefined,
    runtimeMs: undefined,
    status: undefined,
    ...SESSION_RUN_USAGE_CLEAR_PATCH,
    idleSummary: undefined,
    totalTokens: undefined,
    totalTokensFresh: undefined,
    totalTokensVersion: undefined,
    contextTokens: undefined,
    contextTokensSource: undefined,
    contextBudgetStatus: undefined,
    compactionCount,
    compactionQualityDegraded: compactionQualityDegraded ? true : undefined,
    transcriptByteCompactionLatch: undefined,
    memoryFlush: undefined,
    cliSessionBindings: undefined,
    cliSessionIds: undefined,
    claudeCliSessionId: undefined,
    agentHarnessId: undefined,
    modelSelectionLocked: undefined,
    skillsSnapshot: undefined,
    systemPromptReport: undefined,
    resumeAfterRestart: undefined,
    abortCutoffMessageSid: undefined,
    abortCutoffTimestamp: undefined,
    queuePausedAt: undefined,
    queuePausedFor: undefined,
    queueOrder: undefined,
    ...(forked
      ? {
          forkSource: buildSessionForkSource(
            { sessionKey: params.canonicalSourceKey, entry: currentEntry },
            params.entryId,
          ),
          parentSessionKey: params.canonicalSourceKey,
          ...(currentEntry.communication
            ? { communication: { ...currentEntry.communication } }
            : {}),
          ...(currentEntry.visibility === "draft" ? { visibility: "draft" as const } : {}),
          ...params.forkWorkspace,
          ...(params.creation ? buildSessionCreationStamp(params.creation) : {}),
          ...(params.repositoryWorkspaceId
            ? { repositoryWorkspaceId: params.repositoryWorkspaceId }
            : {}),
        }
      : {}),
    ...(currentEntry.incognito === true || isIncognitoSessionKey(params.canonicalSourceKey)
      ? { incognito: true as const }
      : {}),
    ...(currentEntry.privateSession === true ? { privateSession: true as const } : {}),
  };
}

function readMessageCutEditorFields(message: Record<string, unknown> | undefined) {
  if (!message) {
    return {};
  }
  const editorText = readMessageWorkContext(message)?.text ?? extractEditorText(message.content);
  const { attachments, incomplete } = extractEditorAttachments(message.content);
  const metadata = asRecord(message["__openclaw"]);
  const media = metadata?.media;
  const revision = asRecord(metadata?.chatSendRuntime)?.recordingRevision;
  const editorMediaRefs = extractEditorMediaRefs(media, revision);
  return {
    ...(editorText ? { editorText } : {}),
    ...(attachments.length ? { editorAttachments: attachments } : {}),
    ...(incomplete || (Array.isArray(media) && media.length > (editorMediaRefs?.length ?? 0))
      ? { editorAttachmentsIncomplete: true }
      : {}),
    ...(editorMediaRefs ? { editorMediaRefs } : {}),
  };
}

function resolveForkPrefix(
  events: readonly TranscriptEvent[],
  entryId: string,
): MessageCut | Exclude<SessionMessageCutMutationResult, { status: "created" }> {
  const tree = scanSessionTranscriptTree(events);
  const target = tree.byId.get(entryId);
  if (!target) {
    return { status: "missing-entry" };
  }
  const record = asRecord(target.entry);
  const message = asRecord(record?.message);
  if (record?.type !== "message" || message?.role !== "user") {
    return { status: "not-user-message" };
  }
  const activePath = selectSessionTranscriptTreePathNodes(tree, tree.leafId);
  const targetIndex = activePath.findIndex((node) => node.id === entryId);
  if (targetIndex < 0) {
    return { status: "off-active-path" };
  }
  const prefix: TranscriptEvent[] = [];
  for (const node of activePath.slice(0, targetIndex)) {
    const entry = asRecord(node.entry);
    prefix.push(entry ? relinkSelectedTranscriptEntry(entry, node.parentId) : node.entry);
  }
  return {
    status: "cut",
    message,
    parentId: target.parentId,
    prefix,
  };
}

const EDITOR_ATTACHMENT_LIMIT = 10;
const EDITOR_ATTACHMENT_MAX_BASE64_CHARS = Math.ceil((5 * 1024 * 1024) / 3) * 4;

function extractEditorAttachments(content: unknown) {
  const attachments: Array<{ mimeType: string; data: string }> = [];
  let incomplete = false;
  if (Array.isArray(content)) {
    for (const block of content) {
      const image = asRecord(block);
      if (image?.type !== "image") {
        continue;
      }
      if (attachments.length === EDITOR_ATTACHMENT_LIMIT) {
        incomplete = true;
        break;
      }
      if (
        typeof image.data !== "string" ||
        image.data.length > EDITOR_ATTACHMENT_MAX_BASE64_CHARS ||
        !image.data.trim() ||
        typeof image.mimeType !== "string" ||
        !image.mimeType.startsWith("image/")
      ) {
        incomplete = true;
        continue;
      }
      attachments.push({ mimeType: image.mimeType, data: image.data });
    }
  }
  return { attachments, incomplete };
}

function extractEditorMediaRefs(
  media: unknown,
  revision: unknown,
): SessionEditorMediaRef[] | undefined {
  if (!Array.isArray(media)) {
    return undefined;
  }
  const refs = media.flatMap<SessionEditorMediaRef>((entry) => {
    const record = asRecord(entry);
    const mediaUrl = typeof record?.url === "string" ? record.url.trim() : undefined;
    const mediaPath =
      mediaUrl === undefined
        ? typeof record?.path === "string"
          ? record.path.trim()
          : ""
        : /^media:\/\//i.test(mediaUrl)
          ? mediaUrl
          : "";
    const contentType = record?.contentType;
    return mediaPath && typeof contentType === "string" && contentType.trim()
      ? [
          {
            path: mediaPath,
            contentType,
            ...(typeof record?.fileName === "string" ? { fileName: record.fileName } : {}),
            ...(record?.origin === "file" || record?.origin === "paste"
              ? { origin: record.origin }
              : {}),
            ...(record?.nativeAudio === true && record.audioUpload !== true
              ? {
                  nativeAudio: true as const,
                  ...(typeof revision === "string" ? { recordingRevision: revision } : {}),
                }
              : {}),
          },
        ]
      : [];
  });
  return refs.length > 0 ? refs : undefined;
}

function isSessionHeader(event: unknown): boolean {
  return asRecord(event)?.type === "session";
}

function readTranscriptHeaderCwd(events: readonly TranscriptEvent[]): string | undefined {
  const cwd = asRecord(events.find(isSessionHeader))?.cwd;
  return typeof cwd === "string" && cwd.trim() ? cwd : undefined;
}

function readLastEventId(events: readonly TranscriptEvent[]): string | null {
  const id = asRecord(events.findLast((event) => !isSessionHeader(event)))?.id;
  return typeof id === "string" && id.trim() ? id : null;
}
