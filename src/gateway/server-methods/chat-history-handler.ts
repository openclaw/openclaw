import { sha256StableValue } from "@openclaw/normalization-core/node-crypto";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { GATEWAY_CLIENT_IDS } from "../../../packages/gateway-protocol/src/client-info.js";
import {
  ErrorCodes,
  errorShape,
  validateChatHistoryParams,
  validateChatStartupParams,
} from "../../../packages/gateway-protocol/src/index.js";
import type { ChatHistoryParams } from "../../../packages/gateway-protocol/src/schema/logs-chat.js";
import { readAcpSessionMetaForEntries } from "../../acp/runtime/session-meta-readonly.js";
import { resolveAgentConfig, resolveAgentVerboseDefault } from "../../agents/agent-scope.js";
import { findModelCatalogEntry } from "../../agents/model-catalog-lookup.js";
import { resolveConfiguredThinkingDefault } from "../../agents/model-thinking-default.js";
import {
  getSubagentSessionListReadSnapshotIdentity,
  prepareOptionalSubagentSessionListReadCache,
} from "../../agents/subagents/registry/subagent-registry-state.js";
import { readSessionPendingInputReceiptsInWorker } from "../../config/sessions/session-pending-input-receipts.js";
import {
  measureDiagnosticsTimelineSpan,
  measureDiagnosticsTimelineSpanSync,
} from "../../infra/diagnostics-timeline.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { createChannelMentionProjector } from "../chat-display-projection.channel-mentions.js";
import { resolveEffectiveChatHistoryMaxChars } from "../chat-display-projection.js";
import {
  boundInFlightRunSnapshotForChatHistory,
  getMaxChatHistoryMessagesBytes,
  reportOmittedChatHistory,
} from "../chat-history-budget.js";
import { createChatHistoryDisplayCursor } from "../chat-history-display-cursor.js";
import {
  decodeChatHistoryPageCursor,
  resolveChatHistorySelectorError,
} from "../chat-history-page-cursor.js";
import { prepareChatHistoryResponsePage } from "../chat-history-response-page.js";
import { resolveInFlightRunSnapshot } from "../chat-inflight-snapshot.runtime.js";
import { resolveClaudeCliBindingSessionId } from "../cli-session-history.claude.js";
import { projectOperatorModelRead } from "../operator-model-presentation.js";
import { resolveOperatorRolePolicy } from "../operator-role-policy.js";
import { SerializedJsonArray } from "../serialized-json.js";
import { readPreparedGatewayModelMetadata } from "../server-model-catalog-view.js";
import { registerDeflatedSegment } from "../server/ws-compression.js";
import { buildGatewaySessionSnapshot } from "../session-event-payload.js";
import { prepareSessionFastModePresentation } from "../session-fast-mode-presentation.js";
import { tryResolveSessionCompatibilityOwnerAgentId } from "../session-request-agent.js";
import { withReadySessionRows, type SessionRowReadView } from "../session-row-prepared-read.js";
import { prepareProjectedSessionPresentation } from "../session-row-presentation.js";
import { getSessionRowProjection } from "../session-row-projection-access.js";
import { resolveGatewayModelThinkingProfile } from "../session-utils-model.js";
import { buildGatewaySessionRow } from "../session-utils-row.js";
import { getSessionDefaults, resolveSessionModelRef } from "../session-utils.js";
import { withPreparedSessionResolve } from "../sessions-resolve.js";
import { readChatHistoryDelta } from "./chat-history-delta.js";
import { readChatHistoryPage } from "./chat-history-pages.js";
import {
  resolveEmbeddedAgentRunRecoverySnapshot,
  respondChatHistoryUnavailable,
  respondChatHistoryReadError,
  type ChatHistoryMethod,
} from "./chat-history-recovery.js";
import { prepareChatHistorySessionRead } from "./chat-history-session-read.js";
import { handleChatMetadataRequest } from "./chat-metadata-handler.js";
import { captureQueuedChatInputRunIds, readChatPendingInputs } from "./chat-pending-inputs.js";
import { withChatStartupDiagnostics } from "./chat-server-timing.js";
import { resolveVisibleActiveSessionRunState } from "./session-active-runs.js";
import { resolveGatewayModelSelectionPolicy } from "./session-model-selection-policy.js";
import type { GatewayRequestHandlerOptions, GatewayRequestHandlers } from "./types.js";
import { assertValidParams, defineValidatedGatewayHandler } from "./validation.js";

/** Internal callers carry schema-validated fields and their resolved session target. */
export async function handleChatHistoryRequest({
  params,
  respond,
  client,
  context,
  method,
  signal,
  sessionMutationAuthorization,
  retainedTranscript,
  acceptsSerializedJson,
  acceptsDeflatedSegments,
  req,
}: Omit<GatewayRequestHandlerOptions, "params"> & {
  params: ChatHistoryParams;
  method: ChatHistoryMethod;
  retainedTranscript?: {
    sessionId: string;
    requireCurrentSession?: boolean;
    verifyRetainedState?: () => Promise<boolean>;
  };
}) {
  const {
    sessionKey,
    limit,
    offset,
    cursor,
    knownState,
    messageId: wireMessageId,
    sessionId: wireSessionId,
    maxChars,
    toolResultMaxChars,
    maxBytes,
    pendingBefore,
    inputRunIds,
  } = params;
  const pageCursor = decodeChatHistoryPageCursor(cursor);
  const includePluginSteering = client?.connect.client?.id === GATEWAY_CLIENT_IDS.CONTROL_UI;
  const messageId = pageCursor?.messageId ?? wireMessageId;
  const deltaCursor = pageCursor ? undefined : cursor;
  const displayCursor = createChatHistoryDisplayCursor();
  const retainedSessionId = retainedTranscript?.sessionId;
  const requestedSessionId = retainedSessionId ?? pageCursor?.sessionId ?? wireSessionId;
  const selectorError = resolveChatHistorySelectorError(params, pageCursor, retainedSessionId);
  if (selectorError) {
    respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, selectorError));
    return;
  }
  if (!getSubagentSessionListReadSnapshotIdentity()) {
    await prepareOptionalSubagentSessionListReadCache();
  }
  signal?.throwIfAborted();
  const selection = await prepareChatHistorySessionRead({
    context,
    sessionMutationAuthorization,
    client,
    respond,
    signal,
    method,
    sessionKey,
    agentIdOverride: normalizeOptionalString(params.agentId),
    requestedSessionId,
    retainedSessionId,
  });
  if (!selection) {
    return;
  }
  try {
    const {
      selectedSession,
      entry,
      queries,
      readCurrentSharing,
      readTranscriptOwner,
      rowProjection,
    } = selection;
    const { cfg, agentId: sessionAgentId, storePath, canonicalKey } = selectedSession;
    const readStartupProjection = () =>
      measureDiagnosticsTimelineSpan(
        `gateway.${method}.startup_projection`,
        async () => {
          try {
            return await context.readChatStartupProjection?.({
              agentId: sessionAgentId,
              sessionKey: canonicalKey,
              sessionEntry: entry,
              readPolicy: method === "chat.history" ? "ready" : "current",
            });
          } catch (error) {
            context.logGateway.debug(
              `${method} continuing without prepared startup projection: ${formatErrorMessage(error)}`,
            );
            return undefined;
          }
        },
        { config: cfg, phase: method, attributes: { agentId: sessionAgentId } },
      );
    const startupProjectionPromise = entry?.authProfileOverride?.trim()
      ? readStartupProjection()
      : undefined;
    const sessionId = requestedSessionId ?? entry?.sessionId;
    const runtimeScope = {
      storePath,
      physicalPaths: rowProjection.physicalPaths,
      resolveGatewayContext: context.resolveGatewayContext,
    };
    const queuedRunIds = sessionId
      ? captureQueuedChatInputRunIds({
          ...runtimeScope,
          sessionKey: canonicalKey,
          sessionId,
          agentId: sessionAgentId,
        })
      : undefined;
    const historyEntry =
      requestedSessionId && requestedSessionId !== entry?.sessionId ? undefined : entry;
    const resolvedSessionModel = resolveSessionModelRef(cfg, entry, sessionAgentId, {
      allowPluginNormalization: false,
    });
    const max = limit ?? 200;
    const maxHistoryBytes = Math.min(maxBytes ?? Infinity, getMaxChatHistoryMessagesBytes());
    // Bound default responses independently of recovery lookahead and explicit back-scroll budgets.
    const maxResponseBytes = Math.min(maxBytes ?? 512 * 1024, maxHistoryBytes);
    const effectiveMaxChars = resolveEffectiveChatHistoryMaxChars(maxChars);
    const pendingInputs =
      sessionId && sessionId === entry?.sessionId
        ? await measureDiagnosticsTimelineSpan(`gateway.${method}.pending_inputs`, () =>
            readChatPendingInputs(
              { agentId: sessionAgentId, sessionKey: canonicalKey, sessionId, storePath },
              {
                before: pendingBefore,
                limit: max,
                maxChars: effectiveMaxChars,
                queuedRunIds,
                cronStorePath: context.cronStorePath,
                resolveGatewayContext: context.resolveGatewayContext,
                physicalPaths: rowProjection.physicalPaths,
              },
            ),
          )
        : { items: [], total: 0 };
    // Receipts belong to the currently selected physical session, never archived history.
    const inputReceipts = inputRunIds
      ? !messageId && sessionId && sessionId === entry?.sessionId
        ? (
            await readSessionPendingInputReceiptsInWorker(
              { agentId: sessionAgentId, sessionKey: canonicalKey, sessionId, storePath },
              { runIds: inputRunIds },
            )
          ).map((receipt) =>
            receipt.state === "pending" && !receipt.cancelled && queuedRunIds?.has(receipt.runId)
              ? { runId: receipt.runId, state: receipt.state, queued: true as const }
              : receipt,
          )
        : []
      : undefined;
    const inputConsumptions = inputReceipts?.flatMap((receipt) =>
      receipt.state === "consumed"
        ? [{ runId: receipt.runId, consumedByEventId: receipt.consumedByEventId }]
        : [],
    );
    const projectMentions = createChannelMentionProjector(context, client, canonicalKey);
    let historyPage: Awaited<ReturnType<typeof readChatHistoryPage>>;
    // Internal adapters may inspect message objects before responding.
    const encodeResponse = acceptsSerializedJson && method === req.method;
    // Model projection replaces serialized messages, so their compressed bytes go unused.
    const deflateResponse =
      encodeResponse &&
      acceptsDeflatedSegments &&
      !resolveOperatorRolePolicy(client, context.getCommittedRuntimeConfig?.() ?? cfg)?.modelPolicy;
    try {
      historyPage =
        deltaCursor !== undefined
          ? { messages: [] }
          : await measureDiagnosticsTimelineSpan(
              `gateway.${method}.history_page`,
              () =>
                readChatHistoryPage(
                  {
                    encodeResponse,
                    deflateResponse,
                    includePluginSteering,
                    entry: historyEntry,
                    provider: resolvedSessionModel.provider,
                    sessionId,
                    storePath,
                    sessionAgentId,
                    canonicalKey,
                    max,
                    maxHistoryBytes,
                    responseHistoryBytes: maxResponseBytes,
                    effectiveMaxChars,
                    toolResultMaxChars,
                    offset,
                    messageId,
                    ...(pageCursor ? { pageCursor } : {}),
                  },
                  signal,
                  projectMentions,
                ),
              {
                config: cfg,
                phase: method,
                attributes: {
                  limit: max,
                  hasMessageId: Boolean(messageId),
                  hasOffset: offset !== undefined,
                },
              },
            );
    } catch (error) {
      respondChatHistoryReadError(method, respond, error);
      return;
    }
    if (historyPage.encodedResponse && historyPage.encodedMessagesDeflate) {
      registerDeflatedSegment(
        historyPage.encodedResponse.messages,
        historyPage.encodedMessagesDeflate,
      );
    }
    const responsePage = historyPage.encodedResponse
      ? {
          ...historyPage.encodedResponse,
          messages: new SerializedJsonArray(historyPage.encodedResponse.messages),
          activity: historyPage.encodedResponse.activity
            ? new SerializedJsonArray(historyPage.encodedResponse.activity)
            : undefined,
        }
      : prepareChatHistoryResponsePage(historyPage, {
          entry: historyEntry,
          maxHistoryBytes,
          responseHistoryBytes: maxResponseBytes,
          messageId,
        });
    const { messages, messagesBytes, responseHistoryBytes, omission, ...responseFields } =
      responsePage;
    if (omission) {
      reportOmittedChatHistory({
        ...omission,
        maxHistoryBytes: responseHistoryBytes,
        logDebug: (message) => context.logGateway.debug(message),
      });
    }
    const compatibilityOwnerAgentId = tryResolveSessionCompatibilityOwnerAgentId(cfg, sessionKey);
    const startupProjection = await (startupProjectionPromise ?? readStartupProjection());
    const startupMetadata = method === "chat.startup" ? startupProjection?.metadata : undefined;
    const { sessionModelCatalog, defaultModelCatalog } = startupProjection ?? {};
    const presentHistory = (
      payload: Parameters<typeof projectOperatorModelRead>[1] & {
        pendingInputs: typeof pendingInputs;
      },
    ) => {
      const projected = projectOperatorModelRead(
        { context, client, agentId: sessionAgentId, catalog: defaultModelCatalog },
        payload,
      );
      if (knownState === undefined) {
        return projected;
      }
      // Hash the authorized wire projection: receipts never skip current-state reads or policy.
      const stateRevision = {
        commands: startupMetadata ? startupProjection?.commandsRevision : undefined,
        pendingInputs: sha256StableValue(projected.pendingInputs).digest,
        sessionInfo: projected.sessionInfo
          ? sha256StableValue({ ...projected.sessionInfo, snapshotAt: undefined }).digest
          : undefined,
      };
      return {
        ...projected,
        stateRevision,
        ...(stateRevision.commands && knownState.commands === stateRevision.commands
          ? { metadata: { ...projected.metadata, commands: undefined } }
          : {}),
        ...(deltaCursor !== undefined && knownState?.pendingInputs === stateRevision.pendingInputs
          ? { pendingInputs: undefined }
          : {}),
        ...(deltaCursor !== undefined && knownState?.sessionInfo === stateRevision.sessionInfo
          ? { sessionInfo: undefined, sessionInfoSnapshotAt: projected.sessionInfo?.snapshotAt }
          : {}),
      };
    };
    const [unsavedAcpMeta] = entry
      ? []
      : await readAcpSessionMetaForEntries({
          cfg,
          entries: [{ agentId: sessionAgentId, sessionKey: canonicalKey, entry: undefined }],
        });
    const presentRead = (read: SessionRowReadView) => {
      const scopedRuntime = { ...runtimeScope, physicalPaths: read.physicalPaths };
      const currentSharing = readCurrentSharing(read);
      if (!currentSharing) {
        return undefined;
      }
      const sessionInfo = measureDiagnosticsTimelineSpanSync(
        `gateway.${method}.session_info`,
        () =>
          prepareProjectedSessionPresentation(read, client).snapshot({
            key: canonicalKey,
            agentId: sessionAgentId,
            storePath,
          }).row ??
          (entry
            ? undefined
            : buildGatewaySessionRow({
                ...selectedSession,
                key: canonicalKey,
                preparedAcpMeta: unsavedAcpMeta ?? null,
                preparedRuntimeOwnership: null,
                modelCatalog: sessionModelCatalog,
                rowContext: rowProjection.state.rowContext,
              })),
        { config: cfg, phase: method },
      );

      // Unsaved sessions have no resident row, but their configured defaults use the same wire contract.
      if (!entry && sessionInfo) {
        const presentFastMode = prepareSessionFastModePresentation(client);
        sessionInfo.fastMode = presentFastMode(sessionInfo.fastMode);
        sessionInfo.effectiveFastMode = presentFastMode(sessionInfo.effectiveFastMode);
      }
      if (entry && !sessionInfo) {
        respondChatHistoryUnavailable(
          method,
          respond,
          "session changed while reading history; reload the conversation",
        );
        return undefined;
      }
      const activeRunState = resolveVisibleActiveSessionRunState({
        ...scopedRuntime,
        requestedKey: sessionKey,
        canonicalKey,
        sessionId,
        ...(sessionAgentId ? { agentId: sessionAgentId } : {}),
        defaultAgentId: compatibilityOwnerAgentId,
        // History stays active until the terminal row is queryable or its write fails.
        includeTerminalPersistence: true,
      });
      if (sessionInfo) {
        Object.assign(sessionInfo, currentSharing);
        sessionInfo.hasActiveRun = activeRunState.active;
        if (activeRunState.runIds !== undefined) {
          sessionInfo.activeRunIds = activeRunState.runIds;
        }
        if (activeRunState.active) {
          sessionInfo.status = activeRunState.status ?? "running";
        }
      }
      // A native controller turn may have no visible chat RPC source. Omit
      // activeRunIds to preserve the exact-chat-send identity contract (coordination
      // gates such as suggestion send-now rely on it being a complete set); the
      // scoped inFlightRun snapshot below drives UI adoption instead.
      const embeddedRecovery = resolveEmbeddedAgentRunRecoverySnapshot({
        ...scopedRuntime,
        chatRunState: context.chatRunState,
        requestedSessionKey: sessionKey,
        canonicalSessionKey: canonicalKey,
        sessionId,
        agentId: sessionAgentId,
        defaultAgentId: compatibilityOwnerAgentId,
      });
      if (sessionInfo && Object.hasOwn(historyPage, "activeLeafEntryId")) {
        sessionInfo.activeLeafEntryId = historyPage.activeLeafEntryId ?? null;
      }
      // Cursor responses publish sessionInfo only; the default-model projection is unused.
      const defaults =
        deltaCursor === undefined
          ? {
              ...getSessionDefaults(cfg, defaultModelCatalog, {
                agentId: sessionAgentId,
                allowPluginNormalization: false,
                metadataSnapshot: readPreparedGatewayModelMetadata(cfg),
                providerPolicySource: "active",
              }),
              modelSelectionTarget: resolveGatewayModelSelectionPolicy({
                callerScopes: client?.connect?.scopes ?? [],
                cfg,
              }).target,
            }
          : undefined;
      // Unprepared catalog facts are unknown, not an Off default or a smaller profile.
      // Omission lets clients retain richer same-identity metadata; authored defaults still apply.
      for (const [projection, catalog] of [
        [sessionInfo, sessionModelCatalog],
        [defaults, defaultModelCatalog],
      ] as const) {
        if (!projection) {
          continue;
        }
        const { modelProvider: provider, model } = projection;
        const catalogEntry =
          catalog && provider && model
            ? findModelCatalogEntry(catalog, { provider, modelId: model })
            : undefined;
        if (typeof catalogEntry?.reasoning === "boolean" && provider && model) {
          // Chat metadata carries the selected session auth route's capabilities.
          Object.assign(
            projection,
            resolveGatewayModelThinkingProfile({
              cfg,
              agentId: sessionAgentId,
              provider,
              model,
              modelCatalog: catalog,
              agentRuntime: projection.agentRuntime?.id,
              sessionKey: projection === sessionInfo ? canonicalKey : undefined,
              providerPolicySource: "active",
            }),
          );
          projection.thinkingOptions = projection.thinkingLevels?.map(({ label }) => label);
          continue;
        }
        delete projection.thinkingLevels;
        delete projection.thinkingOptions;
        projection.thinkingDefault =
          resolveAgentConfig(cfg, sessionAgentId)?.thinkingDefault ??
          (provider && model
            ? resolveConfiguredThinkingDefault({ cfg, provider, model })
            : cfg.agents?.defaults?.thinkingDefault);
      }
      const thinkingLevel =
        sessionInfo?.thinkingLevel ?? sessionInfo?.thinkingDefault ?? defaults?.thinkingDefault;
      const verboseLevel = entry?.verboseLevel ?? resolveAgentVerboseDefault(cfg, sessionAgentId);
      if (sessionInfo) {
        sessionInfo.verboseLevel = verboseLevel;
      }
      // Surface any run still streaming for this session+agent so a client that
      // switched away (and stopped receiving the run's per-agent-delivered events)
      // can restore the in-flight assistant text on switch-back.
      const inFlightRun =
        resolveInFlightRunSnapshot({
          ...scopedRuntime,
          chatRunState: context.chatRunState,
          requestedSessionKey: sessionKey,
          // The agent-scoped canonical key from session load: an unscoped re-resolve
          // falls back to the default agent for alias keys, misses the abort entry's
          // stored key, and drops the in-flight snapshot for non-default agents.
          canonicalSessionKey: canonicalKey,
          agentId: sessionAgentId,
          defaultAgentId: compatibilityOwnerAgentId,
        }) ?? embeddedRecovery;
      const supportsDelta =
        sessionInfo && sessionId && storePath && !resolveClaudeCliBindingSessionId(entry);
      if (deltaCursor !== undefined) {
        return async () => {
          if (!supportsDelta) {
            respond(true, { kind: "reset" });
            return undefined;
          }
          const sessionSnapshot = buildGatewaySessionSnapshot({
            sessionRow: sessionInfo,
            agentId: sessionAgentId,
            activeRunState,
          });
          let delta: Awaited<ReturnType<typeof readChatHistoryDelta>>;
          try {
            const scope = {
              agentId: sessionAgentId,
              sessionEntry: entry,
              sessionId,
              sessionKey: canonicalKey,
              storePath,
            };
            delta = await readChatHistoryDelta(
              {
                maxChars: effectiveMaxChars,
                toolResultMaxChars,
                includePluginSteering,
                agentId: sessionAgentId,
                cursor: displayCursor.read(deltaCursor),
                maxBytes: maxResponseBytes,
                scope,
                sessionKey: canonicalKey,
                sessionSnapshot,
                incognito: entry?.incognito,
              },
              signal,
              projectMentions,
            );
          } catch (error) {
            respondChatHistoryReadError(method, respond, error);
            return undefined;
          }
          return withReadySessionRows(rowProjection, queries, (publicationRead) => {
            const publicationSharing = readCurrentSharing(publicationRead);
            if (!publicationSharing) {
              return undefined;
            }
            // Delta envelopes already contain budgeted session metadata from before restoration.
            if (
              publicationSharing.visibility !== currentSharing.visibility ||
              publicationSharing.sharingRole !== currentSharing.sharingRole
            ) {
              respondChatHistoryUnavailable(
                method,
                respond,
                "session changed while reading history; reload the conversation",
              );
              return undefined;
            }
            if (delta.kind === "reset") {
              respond(true, delta);
              return undefined;
            }
            sessionInfo.activeLeafEntryId = delta.activeLeafEntryId;
            const boundedInFlightRun = boundInFlightRunSnapshotForChatHistory({
              snapshot: inFlightRun,
              messages: delta.messages,
              getMessagesBytes: () => delta.messagesBytes,
              maxBytes: maxResponseBytes - delta.activityBytes,
            });
            const payload = {
              kind: "delta",
              messages: delta.messages,
              ...(delta.activity.length > 0 ? { activity: delta.activity } : {}),
              ...displayCursor.write(delta.deltaCursor),
              pendingInputs,
              ...(inputReceipts ? { inputReceipts, inputConsumptions } : {}),
              sessionInfo,
              ...(boundedInFlightRun ? { inFlightRun: boundedInFlightRun } : {}),
              ...(startupMetadata ? { metadata: startupMetadata } : {}),
            };
            respond(true, presentHistory(payload));
            return undefined;
          });
        };
      }
      const boundedInFlightRun = boundInFlightRunSnapshotForChatHistory({
        snapshot: inFlightRun,
        messages: [],
        getMessagesBytes: () => messagesBytes,
        maxBytes: responseHistoryBytes,
      });
      const payload = {
        sessionKey,
        sessionId,
        messages,
        ...responseFields,
        pendingInputs,
        ...(inputReceipts ? { inputReceipts, inputConsumptions } : {}),
        ...(supportsDelta ? displayCursor.write(historyPage.deltaCursor) : {}),
        ...(historyPage.windowReset ? { windowReset: true } : {}),
        ...(historyPage.responseOffset !== undefined ? { offset: historyPage.responseOffset } : {}),
        defaults,
        sessionInfo,
        thinkingLevel,
        fastMode: prepareSessionFastModePresentation(client)(entry?.fastMode),
        // Internal adapters own mutable overrides; the selected entry stays an immutable snapshot.
        toolOverrides: entry?.toolOverrides && structuredClone(entry.toolOverrides),
        verboseLevel,
        ...(boundedInFlightRun ? { inFlightRun: boundedInFlightRun } : {}),
        ...(startupMetadata ? { metadata: startupMetadata } : {}),
      };
      if (retainedTranscript) {
        return () =>
          selection.publishRetainedTranscript({
            verify: async () =>
              (await readTranscriptOwner()) &&
              ((await retainedTranscript.verifyRetainedState?.()) ?? true),
            requireCurrentSession: retainedTranscript.requireCurrentSession === true,
            sharing: currentSharing,
            publish: () => respond(true, presentHistory(payload)),
          });
      }
      respond(true, presentHistory(payload));
      return undefined;
    };
    const publishDelta = await measureDiagnosticsTimelineSpan(
      `gateway.${method}.projection_final`,
      () => withReadySessionRows(rowProjection, queries, presentRead),
    );
    await publishDelta?.();
  } finally {
    selection.release();
  }
}

export const chatHistoryHandlers: GatewayRequestHandlers = {
  "chat.history": defineValidatedGatewayHandler("chat.history", validateChatHistoryParams, (opts) =>
    handleChatHistoryRequest({ ...opts, method: "chat.history" }),
  ),
  "chat.startup": withChatStartupDiagnostics(async (opts) => {
    if (!assertValidParams(opts.params, validateChatStartupParams, "chat.startup", opts.respond)) {
      return;
    }
    if ("sessionKey" in opts.params) {
      await handleChatHistoryRequest({ ...opts, params: opts.params, method: "chat.startup" });
      return;
    }
    const connId = opts.client?.connId?.trim();
    if (connId) {
      // This snapshot precedes pane mount. Enroll the connection before any read
      // so a concurrent sessions.subscribe cannot leave a gap in live delivery.
      opts.context.subscribeSessionEvents(connId);
      if (!opts.context.getSessionEventSubscriberConnIds().has(connId)) {
        opts.respond(
          false,
          undefined,
          errorShape(ErrorCodes.UNAVAILABLE, "connection closed before chat startup"),
        );
        return;
      }
    }
    const { shortId, slugHint, agentId, limit, maxBytes, toolResultMaxChars } = opts.params;
    const projection = getSessionRowProjection(opts.context);
    if (!projection) {
      respondChatHistoryUnavailable(
        "chat.startup",
        opts.respond,
        "session rows are initializing; reload the conversation",
      );
      return;
    }
    const resolution = await withPreparedSessionResolve(
      {
        projection,
        client: opts.client,
        p: { shortId, slugHint, agentId, allowMissing: true },
        isCurrent: () => getSessionRowProjection(opts.context) === projection,
      },
      (resolved) => {
        opts.sessionMutationAuthorization?.assertCurrent();
        if (!resolved.ok) {
          opts.respond(false, undefined, resolved.error);
          return undefined;
        }
        if ("missing" in resolved || "ambiguous" in resolved) {
          opts.respond(true, {
            resolution: {
              ok: false,
              ...("ambiguous" in resolved ? { candidates: resolved.candidates } : {}),
            },
          });
          return undefined;
        }
        return resolved;
      },
    );
    if (!resolution) {
      return;
    }
    await handleChatHistoryRequest({
      ...opts,
      params: {
        sessionKey: resolution.key,
        agentId: resolution.agentId,
        limit,
        maxBytes,
        toolResultMaxChars,
      },
      method: "chat.startup",
      respond: (ok, payload, error, meta) =>
        opts.respond(ok, ok ? { ...asOptionalRecord(payload), resolution } : payload, error, meta),
    });
  }),
  "chat.metadata": handleChatMetadataRequest,
};
