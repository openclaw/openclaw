import { isPromiseLike } from "@openclaw/normalization-core/promise-like";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { ErrorCodes, errorShape } from "../../../packages/gateway-protocol/src/index.js";
import { resolveSessionStorePathCore } from "../../config/sessions/paths.js";
import { isSameSessionOccurrence } from "../../config/sessions/session-archive-undo.js";
import { omitPendingSessionFailure } from "../../config/sessions/session-entry-view.js";
import type {
  ChatHistoryPage,
  ChatHistoryPageParams,
} from "../../config/sessions/session-history-types.js";
import { readSessionHistoryPageInWorker } from "../../config/sessions/session-history-worker-runtime.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { measureDiagnosticsTimelineSpan } from "../../infra/diagnostics-timeline.js";
import { isIncognitoSessionKey, scopeLegacySessionKeyToAgent } from "../../routing/session-key.js";
import { workflowResultMessage } from "../../shared/transcript-only-openclaw-assistant.js";
import {
  prepareChatHistoryResponsePage,
  workflowReplyReference,
} from "../chat-history-response-page.js";
import { hasOperatorBoundary } from "../operator-role-policy.js";
import { SerializedJsonArray } from "../serialized-json.js";
import { registerDeflatedSegment } from "../server/ws-compression.js";
import { prepareSessionFastModePresentation } from "../session-fast-mode-presentation.js";
import { presentSessionPin, usesLegacySessionPins } from "../session-pin-compatibility.js";
import { resolveRequestedSessionAgentId } from "../session-request-agent.js";
import {
  withReadySessionRows,
  prepareSessionRowSharing,
  toProjectedSessionSharingTarget,
  type SessionRowReadView,
} from "../session-row-prepared-read.js";
import { getSessionRowProjection } from "../session-row-projection-access.js";
import { hiddenSessionNotFound } from "../session-sharing-policy.js";
import {
  prepareSessionMutationFacts,
  type PreparedSessionSourceFacts,
  type SessionFactsRead,
  SessionMutationFactsUnavailableError,
} from "../session-sharing-preparation.js";
import {
  isGatewayAdmin,
  prepareProjectedSessionSharing,
  resolveSessionVisibility,
} from "../session-sharing.js";
import { resolveSessionStoreIdentity } from "../session-store-key.js";
import { buildGatewaySessionRow } from "../session-utils-row.js";
import { readChatHistoryPage, type ChatHistoryMessageProjector } from "./chat-history-pages.js";
import {
  respondChatHistoryReadError,
  respondChatHistoryUnavailable,
  type ChatHistoryMethod,
} from "./chat-history-recovery.js";
import type { GatewayRequestHandlerOptions } from "./types.js";

export function projectSessionOutcome(
  read: SessionRowReadView,
  client: GatewayRequestHandlerOptions["client"],
  target: {
    agentId: string;
    storePath: string;
    entry?: { forkSource?: { sessionId: string; sessionKey: string } };
  },
  value: unknown,
) {
  const { agentId: sessionAgentId, storePath, entry } = target;

  const direct = workflowResultMessage(value);
  const result = direct ?? workflowReplyReference(value);
  if (!result || isGatewayAdmin(client)) {
    return value;
  }
  const origin = asOptionalRecord(result.provenance);
  const key = origin?.sourceSessionKey ?? asOptionalRecord(result.openclawAutomation)?.sessionKey;
  const sessionId =
    origin?.originSessionId ??
    (key === entry?.forkSource?.sessionKey ? entry?.forkSource?.sessionId : undefined);
  if (typeof key === "string" && typeof sessionId === "string") {
    const source = read
      .selectEntries({ key })
      .find(
        (row) =>
          row.agentId === sessionAgentId &&
          row.storeTarget.storePath === storePath &&
          isSameSessionOccurrence({ sessionId }, { sessionId: row.entry.sessionId }),
      );
    if (
      source &&
      prepareSessionRowSharing(read.state.policyConfig, client ?? null).canReadTarget(
        toProjectedSessionSharingTarget(
          source,
          read.readMembership({ key, agentId: sessionAgentId, storePath }),
        ),
      )
    ) {
      return value;
    }
  }
  if (direct) {
    return undefined;
  }
  const message = asOptionalRecord(value);
  return {
    ...message,
    __openclaw: {
      ...asOptionalRecord(message?.["__openclaw"]),
      replyToMessage: { ok: false, unavailableReason: "not_visible" },
    },
  };
}

export function buildUnsavedHistoryRow({
  client,
  ...params
}: Parameters<typeof buildGatewaySessionRow>[0] & Pick<GatewayRequestHandlerOptions, "client">) {
  const row = buildGatewaySessionRow(params);
  if (!usesLegacySessionPins(client)) {
    presentSessionPin(row, null);
  }
  const present = prepareSessionFastModePresentation(client);
  row.fastMode = present(row.fastMode);
  row.effectiveFastMode = present(row.effectiveFastMode);
  return row;
}

export async function readChatHistoryRequestPage(
  params: ChatHistoryPageParams,
  request: Pick<GatewayRequestHandlerOptions, "respond" | "signal"> & {
    cfg: OpenClawConfig;
    method: ChatHistoryMethod;
    deltaCursor?: string;
    pendingFailure?: { runId: string };
    projectMentions: ChatHistoryMessageProjector;
  },
) {
  const { cfg, method, respond, signal, deltaCursor, projectMentions } = request;
  let historyPage: ChatHistoryPage;
  try {
    historyPage =
      deltaCursor !== undefined
        ? { messages: [] }
        : await measureDiagnosticsTimelineSpan(
            `gateway.${method}.history_page`,
            () => readChatHistoryPage(params, signal, projectMentions),
            {
              config: cfg,
              phase: method,
              attributes: {
                limit: params.max,
                hasMessageId: Boolean(params.messageId),
                hasOffset: params.offset !== undefined,
              },
            },
          );
  } catch (error) {
    respondChatHistoryReadError(method, respond, error);
    return undefined;
  }
  const { encodedResponse, encodedMessagesDeflate, messageModelIndex } = historyPage;
  if (!encodedResponse) {
    if (request.pendingFailure) {
      historyPage.messages = omitPendingSessionFailure(
        historyPage.messages,
        request.pendingFailure,
      );
    }
    return { historyPage, responsePage: prepareChatHistoryResponsePage(historyPage, params) };
  }
  if (encodedMessagesDeflate) {
    registerDeflatedSegment(encodedResponse.messages, encodedMessagesDeflate);
  }
  return {
    historyPage,
    responsePage: {
      ...encodedResponse,
      messages: new SerializedJsonArray(encodedResponse.messages, messageModelIndex),
      activity: encodedResponse.activity
        ? new SerializedJsonArray(encodedResponse.activity)
        : undefined,
    },
  };
}

export async function prepareChatHistorySessionRead({
  context,
  client,
  respond,
  signal,
  sessionMutationAuthorization,
  method,
  sessionKey,
  agentIdOverride,
  requestedSessionId,
  controlUiMessageAnchor,
  retainedSessionId,
}: Pick<
  GatewayRequestHandlerOptions,
  "context" | "client" | "respond" | "signal" | "sessionMutationAuthorization"
> & {
  method: ChatHistoryMethod;
  sessionKey: string;
  agentIdOverride?: string;
  requestedSessionId?: string;
  controlUiMessageAnchor?: boolean;
  retainedSessionId?: string;
}) {
  const unavailable = (message: string) => respondChatHistoryUnavailable(method, respond, message);
  const rowProjection = getSessionRowProjection(context);
  if (!rowProjection) {
    unavailable("session rows are initializing; reload the conversation");
    return undefined;
  }
  const queries = (cfg: OpenClawConfig) => {
    const requested = resolveRequestedSessionAgentId(cfg, sessionKey, agentIdOverride, "read");
    if (!requested.ok) {
      return [];
    }
    const { canonicalKey, agentId } = resolveSessionStoreIdentity({
      cfg,
      sessionKey,
      agentId: requested.agentId,
    });
    return [{ key: canonicalKey, agentId }];
  };
  const selectSession = (read: SessionRowReadView) => {
    const cfg = read.state.cfg;
    const requested = resolveRequestedSessionAgentId(cfg, sessionKey, agentIdOverride, "read");
    if (!requested.ok) {
      respond(false, undefined, requested.error);
      return undefined;
    }
    const requestedIdentity = resolveSessionStoreIdentity({
      cfg,
      sessionKey,
      agentId: requested.agentId,
    });
    const record = read.describe({
      key: requestedIdentity.canonicalKey,
      agentId: requestedIdentity.agentId,
    });
    const identity = record
      ? { agentId: record.agentId, canonicalKey: record.key }
      : requestedIdentity;
    const storePath =
      record?.storeTarget.storePath ??
      resolveSessionStorePathCore(cfg.session?.store, { agentId: identity.agentId });
    return {
      cfg,
      ...identity,
      record,
      entry: record?.storedEntry ?? record?.entry,
      storePath,
      sourcePath:
        retainedSessionId && record && !isIncognitoSessionKey(record.key)
          ? read.readSource(record)?.path
          : storePath,
      storeKeys: [identity.canonicalKey],
      store: {},
    };
  };
  const authorizeSharingFacts = (
    current: Pick<
      NonNullable<ReturnType<typeof selectSession>>,
      "entry" | "canonicalKey" | "agentId" | "storePath"
    >,
    sharing: ReturnType<typeof prepareProjectedSessionSharing>,
  ) => {
    sessionMutationAuthorization?.assertCurrent();
    if (
      current.entry
        ? !sharing.canReadTarget({
            ...current,
            entry: current.entry,
            storeKey: current.canonicalKey,
            storeKeys: [current.canonicalKey],
          })
        : requestedSessionId && !retainedSessionId && !isGatewayAdmin(client)
    ) {
      respond(false, undefined, hiddenSessionNotFound(current.canonicalKey));
      return undefined;
    }
    return sharing;
  };
  let access: SessionFactsRead<PreparedSessionSourceFacts> | undefined;
  const accessCfg = context.getRuntimeConfig();
  const requestedAgent = resolveRequestedSessionAgentId(
    accessCfg,
    sessionKey,
    agentIdOverride,
    "read",
  );
  const authorizeSharing = (
    current: NonNullable<ReturnType<typeof selectSession>>,
    read: SessionRowReadView,
  ) => {
    const facts = access?.readCurrent(read.state.cfg);
    return authorizeSharingFacts(
      current,
      prepareProjectedSessionSharing({
        cfg: read.state.policyConfig,
        client: client ?? null,
        isMember: (candidate, identityId) =>
          candidate.canonicalKey === current.canonicalKey &&
          Boolean(facts?.membership.has(identityId)),
        memberAccess: (candidate, identityId) =>
          candidate.canonicalKey === current.canonicalKey
            ? facts?.memberAccess?.[identityId]
            : undefined,
      }),
    );
  };
  let selectedSession: NonNullable<ReturnType<typeof selectSession>> | undefined;
  try {
    access =
      requestedAgent.ok && hasOperatorBoundary(client ?? null, accessCfg)
        ? await prepareSessionMutationFacts({
            cfg: accessCfg,
            sessionKey,
            agentId: requestedAgent.agentId,
            allowMissing: true,
            sessionAccessOnly: true,
            followTranscript: Boolean(retainedSessionId),
          })
        : undefined;
    selectedSession = await measureDiagnosticsTimelineSpan(
      `gateway.${method}.session_entry`,
      () =>
        withReadySessionRows(
          rowProjection,
          queries,
          (read) => {
            const selected = selectSession(read);
            return selected && authorizeSharing(selected, read) ? selected : undefined;
          },
          { committedAccess: true },
        ),
      { config: accessCfg, phase: method },
    );
    signal?.throwIfAborted();
  } catch (error) {
    access?.release();
    if (error instanceof SessionMutationFactsUnavailableError) {
      unavailable(error.message);
      return undefined;
    }
    throw error;
  }
  if (!selectedSession) {
    access?.release();
    return undefined;
  }
  const { agentId: sessionAgentId, storePath, canonicalKey, entry } = selectedSession;
  const readTranscriptOwner = async () => {
    if (!requestedSessionId) {
      return true;
    }
    const transcript = await readSessionHistoryPageInWorker(
      {
        kind: "transcript-binding",
        params: {
          target: { agentId: sessionAgentId, sessionId: requestedSessionId, storePath },
          ancestorOfSessionId: controlUiMessageAnchor ? entry?.sessionId : undefined,
        },
      },
      signal,
    );
    if (!transcript) {
      return false;
    }
    const storedKey = transcript.sessionKey;
    const ownerKey =
      storedKey === "global" || storedKey === "unknown"
        ? storedKey
        : scopeLegacySessionKeyToAgent({ sessionKey: storedKey, agentId: sessionAgentId });
    return ownerKey === canonicalKey;
  };
  let excluded: SessionFactsRead<PreparedSessionSourceFacts> | undefined;
  const release = () => {
    access?.release();
    if (excluded !== access) {
      excluded?.release();
    }
  };
  try {
    if (requestedSessionId && !(await readTranscriptOwner())) {
      release();
      if (retainedSessionId) {
        unavailable("retained chat history is no longer available");
      } else {
        respond(
          false,
          undefined,
          errorShape(ErrorCodes.INVALID_REQUEST, "sessionId does not belong to sessionKey"),
        );
      }
      return undefined;
    }
    if (!selectedSession.entry && !isIncognitoSessionKey(sessionKey)) {
      excluded =
        access ??
        (await prepareSessionMutationFacts({
          cfg: selectedSession.cfg,
          sessionKey,
          agentId: selectedSession.agentId,
          allowMissing: true,
        }));
      signal?.throwIfAborted();
    }
    let currentRecord = selectedSession.record;
    const readCurrentSharing = (read: SessionRowReadView) => {
      const current = selectSession(read);
      if (!current) {
        return undefined;
      }
      if (excluded) {
        let excludedEntry;
        try {
          excludedEntry = excluded.readCurrent(read.state.cfg).target?.entry;
        } catch (error) {
          if (!(error instanceof SessionMutationFactsUnavailableError)) {
            throw error;
          }
          unavailable(error.message);
          return undefined;
        }
        if (excludedEntry) {
          if (authorizeSharing({ ...current, entry: excludedEntry }, read)) {
            if (current.entry) {
              unavailable("session changed while reading history; reload the conversation");
            } else {
              respond(false, undefined, hiddenSessionNotFound(current.canonicalKey));
            }
          }
          return undefined;
        }
      }
      const currentEntry = current.entry;
      if (
        entry &&
        (!currentEntry ||
          current.agentId !== sessionAgentId ||
          current.canonicalKey !== canonicalKey ||
          current.storePath !== storePath ||
          (!retainedSessionId &&
            (!read.describe(
              { key: canonicalKey, agentId: sessionAgentId, storePath },
              selectedSession.record,
            ) ||
              currentEntry.sessionId !== entry.sessionId ||
              currentEntry.lifecycleRevision !== entry.lifecycleRevision ||
              (entry.sessionStartedAt !== undefined &&
                currentEntry.sessionStartedAt !== entry.sessionStartedAt))))
      ) {
        unavailable("session changed while reading history; reload the conversation");
        return undefined;
      }
      const sharing = authorizeSharing(current, read);
      if (!sharing) {
        return undefined;
      }
      currentRecord = current.record;
      return currentEntry
        ? {
            visibility: resolveSessionVisibility(currentEntry),
            sharingRole: sharing.roleForTarget({
              ...current,
              entry: currentEntry,
              storeKey: current.canonicalKey,
            }),
          }
        : {};
    };
    if (
      excluded &&
      !(await withReadySessionRows(rowProjection, queries, readCurrentSharing, {
        committedAccess: true,
      }))
    ) {
      release();
      return undefined;
    }
    signal?.throwIfAborted();
    return {
      selectedSession,
      projectMessage: (read: SessionRowReadView, value: unknown) =>
        projectSessionOutcome(read, client, selectedSession, value),
      get currentRecord() {
        return currentRecord;
      },
      entry,
      queries,
      readRows: <T>(consume: (read: SessionRowReadView) => T) =>
        withReadySessionRows(rowProjection, queries, consume, { committedAccess: true }),
      readCurrentSharing,
      readTranscriptOwner,
      rowProjection,
      async publishRetainedTranscript(publication: {
        verify: () => Promise<boolean>;
        requireCurrentSession: boolean;
        sharing: NonNullable<ReturnType<typeof readCurrentSharing>>;
        publish: () => void;
      }) {
        for (let attempt = 0; attempt < 2; attempt += 1) {
          let facts: SessionFactsRead<PreparedSessionSourceFacts> | undefined;
          try {
            facts = await prepareSessionMutationFacts({
              cfg: context.getRuntimeConfig(),
              sessionKey: canonicalKey,
              agentId: sessionAgentId,
              allowMissing: true,
            });
            if (!(await publication.verify())) {
              unavailable("retained chat history changed while reading");
              return;
            }
            signal?.throwIfAborted();
            const currentConfig = context.getRuntimeConfig();
            const current = facts.readCurrent(currentConfig);
            const target = current.target;
            if (
              (entry && !target) ||
              (target &&
                (target.agentId !== sessionAgentId ||
                  target.canonicalKey !== canonicalKey ||
                  current.sourcePath !== selectedSession.sourcePath)) ||
              (publication.requireCurrentSession && target?.entry.sessionId !== retainedSessionId)
            ) {
              unavailable("retained session changed while reading history");
              return;
            }
            const sharing = authorizeSharingFacts(
              { entry: target?.entry, canonicalKey, agentId: sessionAgentId, storePath },
              prepareProjectedSessionSharing({
                cfg: rowProjection.getPolicyConfig(),
                client: client ?? null,
                isMember: (candidate, identityId) =>
                  Boolean(
                    target &&
                    candidate.agentId === target.agentId &&
                    candidate.canonicalKey === target.canonicalKey &&
                    candidate.storePath === target.storePath &&
                    current.membership.has(identityId),
                  ),
              }),
            );
            if (!sharing) {
              return;
            }
            const visibility = target ? resolveSessionVisibility(target.entry) : undefined;
            const sharingRole = target ? sharing.roleForTarget(target) : undefined;
            if (
              visibility !== publication.sharing.visibility ||
              sharingRole !== publication.sharing.sharingRole
            ) {
              unavailable("session access changed while reading history");
              return;
            }
            const result = publication.publish();
            if (isPromiseLike(result)) {
              void Promise.resolve(result).catch(() => {});
              throw new Error("Retained history publication must remain synchronous");
            }
            return;
          } catch (error) {
            if (!(error instanceof SessionMutationFactsUnavailableError) || attempt === 1) {
              throw error;
            }
            await facts?.prepareRead();
          } finally {
            facts?.release();
          }
        }
      },
      release,
    };
  } catch (error) {
    release();
    if (error instanceof SessionMutationFactsUnavailableError) {
      unavailable(error.message);
      return undefined;
    }
    throw error;
  }
}
