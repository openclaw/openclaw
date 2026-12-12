import { lstatSync, type Stats } from "node:fs";
import { lstat } from "node:fs/promises";
import { sameFileIdentity } from "@openclaw/fs-safe/advanced";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { GATEWAY_CLIENT_CAPS } from "../../../packages/gateway-protocol/src/client-info.js";
import type { StoredVideoReference } from "../../../packages/gateway-protocol/src/schema/logs-chat.js";
import { sessionCreatorProfileId } from "../../config/sessions/session-entry-provenance.js";
import { SESSION_MESSAGE_CUT_MAX_BYTES } from "../../config/sessions/session-message-cut-read.js";
import { readSessionTranscriptAnchorsAsync } from "../../config/sessions/session-transcript-anchor-read.js";
import { sameTranscriptEntryAnchor } from "../../config/sessions/transcript-entry-anchor.js";
import { readPersistedMediaFacts } from "../../media/media-facts.js";
import { parseInboundMediaUri } from "../../media/media-reference.js";
import { resolveMediaBufferPath } from "../../media/store.js";
import { onInternalSessionTranscriptUpdate } from "../../sessions/transcript-events.js";
import { chatVideoUploadLimit } from "../chat-attachment-policy.js";
import type { OffloadedRef } from "../chat-attachments.js";
import { authorizeOperatorScopesForMethod } from "../method-scopes.js";
import { readSessionMessageByIdAsync } from "../session-transcript-readers.js";
import { prepareChatHistorySessionRead } from "./chat-history-session-read.js";
import type { AdmittedChatSend } from "./chat-send-admission.js";
import type { PreparedChatSendSession } from "./chat-send-session.js";
import type { GatewayRequestHandlerOptions } from "./types.js";

export async function prepareChatSendStoredVideo(params: {
  source: StoredVideoReference;
  context: GatewayRequestHandlerOptions["context"];
  client: GatewayRequestHandlerOptions["client"];
  admission: AdmittedChatSend;
  session: PreparedChatSendSession;
}) {
  const { source, context, client, admission, session } = params;
  const target = admission.initialSessionEntry ?? admission.admittedSessionEntry ?? session.entry;
  const fork = target?.forkSource;
  const profileId =
    admission.operatorAuthority?.profileId ?? client?.authenticatedUserProfile?.profileId;
  const creator = sessionCreatorProfileId(target?.createdActor);
  const rewindControlId = source.rewindControlId;
  const unavailable = () => new Error("The original video is unavailable. Attach it again.");
  if (
    !client?.connect.caps?.includes(GATEWAY_CLIENT_CAPS.SESSION_EDITOR_STORED_VIDEO) ||
    !profileId ||
    (rewindControlId
      ? source.sessionKey !== source.targetSessionKey || source.sessionId !== source.targetSessionId
      : creator !== profileId ||
        !fork?.entryId ||
        fork.sessionKey !== source.sessionKey ||
        fork.sessionId !== source.sessionId ||
        fork.entryId !== source.entryId) ||
    source.targetSessionKey !== session.sessionKey ||
    source.targetSessionId !== target?.sessionId ||
    source.targetSessionId !== admission.admittedSessionId ||
    source.agentId !== session.agentId ||
    !authorizeOperatorScopesForMethod("chat.message.get", client.connect.scopes ?? []).allowed
  ) {
    throw unavailable();
  }
  const signal = admission.activeRunAbort.controller.signal;
  const selection = await prepareChatHistorySessionRead({
    context,
    client,
    signal,
    method: "chat.message.get",
    sessionKey: source.sessionKey,
    agentIdOverride: source.agentId,
    respond: () => {
      throw unavailable();
    },
  });
  if (
    !selection ||
    selection.entry?.sessionId !== source.sessionId ||
    selection.selectedSession.agentId !== session.agentId ||
    selection.selectedSession.canonicalKey !== source.sessionKey
  ) {
    selection?.release();
    throw unavailable();
  }
  const scope = {
    agentId: session.agentId,
    sessionKey: source.sessionKey,
    sessionId: source.sessionId,
    storePath: selection.selectedSession.storePath,
    sessionEntry: selection.entry,
  };
  let changed = false;
  let released = false;
  const unsubscribe = onInternalSessionTranscriptUpdate((update) => {
    if (
      update.target?.sessionId === scope.sessionId &&
      update.target.agentId === scope.agentId &&
      update.target.sessionKey === scope.sessionKey &&
      (!update.target.storePath || update.target.storePath === scope.storePath) &&
      (!update.messageId || update.messageId === source.entryId)
    ) {
      changed = true;
    }
  });
  const release = () => {
    if (!released) {
      released = true;
      unsubscribe();
      selection.release();
    }
  };
  try {
    const assertSourceCurrent = selection.retainExactSource();
    const files = new Map<string, Stats>();
    const assertCurrent = () => {
      signal.throwIfAborted();
      if (changed || released) {
        throw unavailable();
      }
      assertSourceCurrent();
    };
    const anchorQuery = { entryIds: [source.entryId], activePathEntryId: source.entryId };
    const before = rewindControlId
      ? undefined
      : await readSessionTranscriptAnchorsAsync(scope, anchorQuery, signal);
    if (!rewindControlId && (!before?.onActivePath || !before.anchors[0])) {
      throw unavailable();
    }
    const selected = await readSessionMessageByIdAsync(
      scope,
      source.entryId,
      {
        currentOnly: true,
        maxBytes: SESSION_MESSAGE_CUT_MAX_BYTES,
        allowResetArchiveFallback: false,
        historyVisibility: {
          requireVisible: true,
          sessionStartedAt: selection.entry.sessionStartedAt,
        },
        ...(rewindControlId ? { rewindEditor: { controlId: rewindControlId, profileId } } : {}),
      },
      signal,
    );
    const message =
      selected && selected.found && !selected.oversized && asOptionalRecord(selected.message);
    const facts = message && message.role === "user" && readPersistedMediaFacts(message);
    if (!facts) {
      throw unavailable();
    }
    if (before) {
      const after = await readSessionTranscriptAnchorsAsync(scope, anchorQuery, signal);
      const anchor = before.anchors[0];
      if (!anchor || !after.onActivePath || !sameTranscriptEntryAnchor(anchor, after.anchors[0])) {
        throw unavailable();
      }
    }
    assertCurrent();
    return {
      [Symbol.dispose]: release,
      assertCurrent,
      assertFilesCurrent: () => {
        for (const [file, expected] of files) {
          const current = lstatSync(file, { throwIfNoEntry: false });
          if (
            !current?.isFile() ||
            !sameFileIdentity(expected, current) ||
            current.size !== expected.size ||
            current.mtimeMs !== expected.mtimeMs ||
            current.ctimeMs !== expected.ctimeMs
          ) {
            throw unavailable();
          }
        }
      },
      release,
      resolve: async (
        selector: StoredVideoReference,
        sourceIndex: number,
      ): Promise<OffloadedRef> => {
        if (
          selector.sessionKey !== source.sessionKey ||
          selector.agentId !== source.agentId ||
          selector.sessionId !== source.sessionId ||
          selector.entryId !== source.entryId ||
          selector.targetSessionKey !== source.targetSessionKey ||
          selector.targetSessionId !== source.targetSessionId ||
          selector.rewindControlId !== rewindControlId
        ) {
          throw unavailable();
        }
        const fact = facts.find(
          (item) =>
            item.contentType?.startsWith("video/") &&
            parseInboundMediaUri(item.url ?? "")?.id === selector.mediaId,
        );
        if (!fact?.url || !fact.contentType) {
          throw unavailable();
        }
        const path = await resolveMediaBufferPath(selector.mediaId, "inbound").catch(
          () => undefined,
        );
        const file = path && (await lstat(path).catch(() => undefined));
        if (!path || !file || !file.isFile()) {
          throw unavailable();
        }
        const { size } = file;
        if (!size || size > chatVideoUploadLimit(session.cfg)) {
          throw new Error(
            "The video is too large to send. Attach a smaller video to a new message.",
          );
        }
        assertCurrent();
        files.set(path, file);
        return {
          id: selector.mediaId,
          path,
          mediaRef: fact.url,
          kind: "video",
          mimeType: fact.contentType,
          label: fact.fileName ?? "Video",
          sizeBytes: size,
          sourceIndex,
          durationMs: fact.durationMs,
          width: fact.width,
          height: fact.height,
        };
      },
    };
  } catch (error) {
    release();
    throw error;
  }
}
