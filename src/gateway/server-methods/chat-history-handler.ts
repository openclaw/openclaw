import { randomUUID } from "node:crypto";
import { sha256StableValue } from "@openclaw/normalization-core/node-crypto";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import {
  GATEWAY_CLIENT_CAPS,
  hasGatewayClientCap,
  isControlUiClient,
} from "../../../packages/gateway-protocol/src/client-info.js";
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
import {
  captureSessionEntryView,
  pendingSessionFailure,
} from "../../config/sessions/session-entry-view.js";
import type { TranscriptPreambleSource } from "../../config/sessions/transcript-tool-preamble.js";
import { isTerminalSessionStatus } from "../../config/sessions/types.js";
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
import {
  decodeChatHistoryPageCursor,
  resolveChatHistorySelectorError,
} from "../chat-history-page-cursor.js";
import { resolveClaudeCliHistoryBinding } from "../cli-session-history.claude.js";
import { projectOperatorModelRead } from "../operator-model-presentation.js";
import { resolveOperatorRolePolicy } from "../operator-role-policy.js";
import { readPreparedGatewayModelMetadata } from "../server-model-catalog-view.js";
import { buildGatewaySessionSnapshot } from "../session-event-payload.js";
import { prepareSessionFastModePresentation } from "../session-fast-mode-presentation.js";
import { usesLegacySessionPins } from "../session-pin-compatibility.js";
import { tryResolveSessionCompatibilityOwnerAgentId } from "../session-request-agent.js";
import type { SessionRowReadView } from "../session-row-prepared-read.js";
import { prepareProjectedSessionPresentation } from "../session-row-presentation.js";
import { getSessionRowProjection } from "../session-row-projection-access.js";
import { captureRuntimeSessionTarget } from "../session-runtime-scope.js";
import { resolveGatewayModelThinkingProfile } from "../session-utils-model.js";
import { getSessionDefaults, resolveSessionModelRef } from "../session-utils.js";
import { withPreparedSessionResolve } from "../sessions-resolve.js";
import { readChatHistoryDelta } from "./chat-history-delta.js";
import { readChatHistoryPendingInputs } from "./chat-history-pending-inputs.js";
import {
  respondChatHistoryUnavailable,
  respondChatHistoryReadError,
  captureHistoryRunCut,
  applyHistoryActiveRun,
  resumeHistoryToolEvents,
  type ChatHistoryMethod,
} from "./chat-history-recovery.js";
import {
  buildUnsavedHistoryRow,
  prepareChatHistorySessionRead,
  readChatHistoryRequestPage,
} from "./chat-history-session-read.js";
import { handleChatMetadataRequest } from "./chat-metadata-handler.js";
import { withChatStartupDiagnostics } from "./chat-server-timing.js";
import { resolveVisibleActiveSessionRunState } from "./session-active-runs.js";
import { resolveGatewayModelSelectionPolicy } from "./session-model-selection-policy.js";
import type { GatewayRequestHandlerOptions, GatewayRequestHandlers } from "./types.js";
import { assertValidParams, defineValidatedGatewayHandler } from "./validation.js";

// Chat cursors are not portable across Gateway processes, even when SQLite survives.
const chatHistoryCursorPrefix = `chat-delta:${randomUUID()}:`;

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
  const controlUi = isControlUiClient(client?.connect.client);
  const messageId = pageCursor?.messageId ?? wireMessageId;
  const deltaCursor = pageCursor ? undefined : cursor;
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
    controlUiMessageAnchor:
      controlUi && method === "chat.history" && Boolean(wireSessionId) && !retainedTranscript,
    retainedSessionId,
  });
  if (!selection) {
    return;
  }
  const readSelectedHistory = async () => {
    const { selectedSession, entry, readCurrentSharing, readTranscriptOwner, rowProjection } =
      selection;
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
    const isCurrentSession = sessionId === entry?.sessionId;
    const historyEntry = isCurrentSession ? entry : undefined;
    const currentFailure = () =>
      pendingSessionFailure(selection.currentRecord?.facts?.pendingFailure(), sessionId);
    const pendingFailure = currentFailure();
    const failureView = captureSessionEntryView(selection.currentRecord?.entry, [
      "lastRunId",
      "lastRunError",
    ]);
    const failureChanged = () =>
      currentFailure() !== pendingFailure || !failureView.matches(selection.currentRecord?.entry);
    const resolvedSessionModel = resolveSessionModelRef(cfg, entry, sessionAgentId, {
      allowPluginNormalization: false,
    });
    const max = limit ?? 200;
    // Bound default responses independently of recovery lookahead and explicit back-scroll budgets.
    const maxHistoryBytes = Math.min(maxBytes ?? Infinity, getMaxChatHistoryMessagesBytes());
    const maxResponseBytes = Math.min(maxBytes ?? 512 * 1024, maxHistoryBytes);
    const effectiveMaxChars = resolveEffectiveChatHistoryMaxChars(maxChars);
    const projectMentions = createChannelMentionProjector(context, client, canonicalKey);
    // Internal adapters may inspect message objects before responding.
    const encodeResponse = acceptsSerializedJson === true && method === req.method;
    // Model projection replaces serialized messages, so their compressed bytes go unused.
    const deflateResponse =
      encodeResponse &&
      acceptsDeflatedSegments &&
      !resolveOperatorRolePolicy(client, context.getCommittedRuntimeConfig?.() ?? cfg)?.modelPolicy;
    const readPage = (responseHistoryBytes: number) =>
      readChatHistoryRequestPage(
        {
          encodeResponse: encodeResponse && !pendingFailure,
          deflateResponse,
          includePluginSteering: controlUi,
          includeCommentaryLineRanges: hasGatewayClientCap(
            client?.connect.caps,
            GATEWAY_CLIENT_CAPS.SESSION_SEARCH_MATCH_LINES,
          ),
          entry: historyEntry,
          provider: resolvedSessionModel?.provider,
          sessionId,
          storePath,
          sessionAgentId,
          canonicalKey,
          max,
          maxHistoryBytes,
          responseHistoryBytes,
          effectiveMaxChars,
          toolResultMaxChars,
          offset,
          messageId,
          ...(pageCursor ? { pageCursor } : {}),
        },
        { cfg, method, respond, signal, deltaCursor, projectMentions, pendingFailure },
      );
    const compatibilityOwnerAgentId = tryResolveSessionCompatibilityOwnerAgentId(cfg, sessionKey);
    const readInFlightRun = captureHistoryRunCut({
      ...runtimeScope,
      chatRunState: context.chatRunState,
      captureEventSeq: (group) => context.captureChatHistoryEventSeq?.(client, group),
      requestedSessionKey: sessionKey,
      canonicalSessionKey: canonicalKey,
      agentId: sessionAgentId,
      defaultAgentId: compatibilityOwnerAgentId,
    });
    const initialPage = await readPage(maxResponseBytes);
    if (!initialPage) {
      return;
    }
    const startupProjection = await (startupProjectionPromise ?? readStartupProjection());
    const startupMetadata = method === "chat.startup" ? startupProjection?.metadata : undefined;
    const { pendingInputs, inputReceipts, inputConsumptions, hasCompatibleQueue } =
      await readChatHistoryPendingInputs(
        { agentId: sessionAgentId, sessionKey: canonicalKey, sessionId, storePath },
        {
          ...runtimeScope,
          before: pendingBefore,
          limit: max,
          maxChars: effectiveMaxChars,
          cronStorePath: context.cronStorePath,
          isCurrentSession,
          inputRunIds,
          messageId,
          client,
          method,
        },
      );
    const { sessionModelCatalog, defaultModelCatalog } = startupProjection ?? {};
    const modelReadScope = {
      context,
      client,
      agentId: sessionAgentId,
      catalog: defaultModelCatalog,
    };
    const presentHistory = (
      payload: Parameters<typeof projectOperatorModelRead>[1] & {
        pendingInputs: typeof pendingInputs;
      },
    ) => {
      const projected = projectOperatorModelRead(modelReadScope, payload);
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
    const readActiveRun = (read: SessionRowReadView) =>
      resolveVisibleActiveSessionRunState({
        ...runtimeScope,
        physicalPaths: read.physicalPaths,
        requestedKey: sessionKey,
        canonicalKey,
        sessionId,
        ...(sessionAgentId ? { agentId: sessionAgentId } : {}),
        defaultAgentId: compatibilityOwnerAgentId,
        // History stays active until the terminal row is queryable or its write fails.
        includeTerminalPersistence: true,
      });
    const [unsavedAcpMeta] = entry
      ? []
      : await readAcpSessionMetaForEntries({
          cfg,
          entries: [{ agentId: sessionAgentId, sessionKey: canonicalKey, entry: undefined }],
        });
    type PreparedPage = NonNullable<Awaited<ReturnType<typeof readPage>>>;
    let preambleReserve = 0;
    let preambleSource: TranscriptPreambleSource | undefined;
    const presentRead = (read: SessionRowReadView, { historyPage, responsePage }: PreparedPage) => {
      const { messages, messagesBytes, responseHistoryBytes, omission, ...responseFields } =
        responsePage;
      const currentSharing = readCurrentSharing(read);
      if (!currentSharing) {
        return undefined;
      }
      if (failureChanged()) {
        return "run-changed" as const;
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
            : buildUnsavedHistoryRow({
                ...selectedSession,
                client,
                key: canonicalKey,
                preparedAcpMeta: unsavedAcpMeta ?? null,
                preparedRuntimeOwnership: null,
                modelCatalog: sessionModelCatalog,
                rowContext: rowProjection.state.rowContext,
              })),
        { config: cfg, phase: method },
      );

      if (entry && !sessionInfo) {
        respondChatHistoryUnavailable(
          method,
          respond,
          "session changed while reading history; reload the conversation",
        );
        return undefined;
      }
      const activeRunState = readActiveRun(read);
      if (sessionInfo) {
        Object.assign(sessionInfo, currentSharing);
        applyHistoryActiveRun(sessionInfo, activeRunState);
      }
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
      const supportsDelta =
        sessionInfo &&
        sessionId &&
        storePath &&
        !pendingFailure &&
        !resolveClaudeCliHistoryBinding(entry);
      if (deltaCursor !== undefined) {
        const supportsReplacement = hasGatewayClientCap(
          client?.connect.caps,
          GATEWAY_CLIENT_CAPS.CHAT_HISTORY_REPLACE_WINDOW,
        );
        const respondReset = (replaceWindow?: boolean) =>
          respond(
            true,
            replaceWindow && supportsReplacement
              ? { kind: "reset", replaceWindow: true }
              : { kind: "reset" },
          );
        return async () => {
          if (!supportsDelta || !deltaCursor.startsWith(chatHistoryCursorPrefix)) {
            respondReset(true);
            return undefined;
          }
          const sessionSnapshot = buildGatewaySessionSnapshot({
            sessionRow: sessionInfo,
            includeLegacyPins: usesLegacySessionPins(client),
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
                includePluginSteering: controlUi,
                agentId: sessionAgentId,
                cursor: deltaCursor.slice(chatHistoryCursorPrefix.length),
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
          return selection.readRows((publicationRead) => {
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
              respondReset("replaceWindow" in delta && delta.replaceWindow === true);
              return undefined;
            }
            const inFlightRun = readInFlightRun(publicationRead.physicalPaths);
            if (inFlightRun === "run-changed" || failureChanged()) {
              return "run-changed" as const;
            }
            if (
              inFlightRun ||
              sessionInfo.hasActiveRun ||
              (sessionInfo.lastRunId && isTerminalSessionStatus(sessionInfo.status))
            ) {
              const current = readActiveRun(publicationRead);
              if (current.active) {
                // The cursor read may have crossed a start or a queued successor.
                sessionInfo.activeRunIds = current.runIds;
                applyHistoryActiveRun(sessionInfo, current);
              } else if (sessionInfo.hasActiveRun) {
                // Read the settled row and its queue receipts together.
                return "run-changed" as const;
              }
            }
            if (!hasCompatibleQueue(sessionInfo)) {
              return "run-changed" as const;
            }
            sessionInfo.activeLeafEntryId = delta.activeLeafEntryId;
            const boundedInFlightRun = boundInFlightRunSnapshotForChatHistory({
              snapshot: inFlightRun,
              messages: delta.messages,
              messagesBytes: delta.messagesBytes,
              encodeSnapshot: encodeResponse,
              maxBytes: maxResponseBytes - delta.activityBytes,
            });
            const payload = {
              kind: "delta",
              messages: delta.messages,
              ...(delta.activity.length > 0 ? { activity: delta.activity } : {}),
              deltaCursor: chatHistoryCursorPrefix + delta.deltaCursor,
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
      const inFlightRun = readInFlightRun(read.physicalPaths);
      if (inFlightRun === "run-changed" || !hasCompatibleQueue(sessionInfo)) {
        return "run-changed" as const;
      }
      const boundedInFlightRun = boundInFlightRunSnapshotForChatHistory({
        snapshot: inFlightRun,
        messages,
        messagesBytes,
        encodeSnapshot: encodeResponse,
        maxBytes: maxResponseBytes,
        preambleSource,
        onPreambleBudgetMiss: (bytes, source) => {
          if (
            !messageId &&
            !offset &&
            isCurrentSession &&
            responseHistoryBytes === maxResponseBytes &&
            bytes + 2 <= maxResponseBytes
          ) {
            preambleReserve = bytes;
            preambleSource = source;
          }
        },
      });
      if (preambleReserve) {
        return undefined;
      }
      if (omission) {
        reportOmittedChatHistory({
          ...omission,
          maxHistoryBytes: responseHistoryBytes,
          logDebug: (message) => context.logGateway.debug(message),
        });
      }
      const payload = {
        sessionKey,
        sessionId,
        messages,
        ...responseFields,
        pendingInputs,
        ...(inputReceipts ? { inputReceipts, inputConsumptions } : {}),
        ...(supportsDelta && historyPage.deltaCursor
          ? { deltaCursor: chatHistoryCursorPrefix + historyPage.deltaCursor }
          : {}),
        ...(historyPage.windowReset ? { windowReset: true } : {}),
        ...(historyPage.responseOffset !== undefined ? { offset: historyPage.responseOffset } : {}),
        defaults,
        sessionInfo,
        thinkingLevel,
        fastMode: prepareSessionFastModePresentation(client)(entry?.fastMode),
        // Internal adapters own mutable overrides; the selected entry stays an immutable snapshot.
        toolOverrides:
          encodeResponse || !entry?.toolOverrides
            ? entry?.toolOverrides
            : structuredClone(entry.toolOverrides),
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
      // Hand the authorized live snapshot directly to the replacement socket's event stream.
      if (
        method === "chat.history" &&
        isCurrentSession &&
        sessionId &&
        boundedInFlightRun &&
        inFlightRun &&
        params.resumeToolEventsForRun
      ) {
        const target = captureRuntimeSessionTarget(
          { storePath, physicalPaths: read.physicalPaths },
          { sessionKey: canonicalKey, aliases: [sessionKey], agentId: sessionAgentId },
        );
        resumeHistoryToolEvents(
          context,
          client,
          params.resumeToolEventsForRun,
          inFlightRun.runId,
          sessionId,
          target,
        );
      }
      respond(true, presentHistory(payload));
      return undefined;
    };
    const presentPage = (page: PreparedPage) =>
      measureDiagnosticsTimelineSpan(`gateway.${method}.projection_final`, () =>
        selection.readRows((read) => presentRead(read, page)),
      );
    let publish = await presentPage(initialPage);
    if (preambleReserve) {
      // Only a verified prefix that cannot fit beside the normal newest page earns a smaller
      // page. The same reader owns its back-scroll cursors; resolve the run and row again.
      const page = await readPage(maxResponseBytes - preambleReserve);
      if (!page) {
        return;
      }
      preambleReserve = 0;
      publish = await presentPage(page);
    }
    return typeof publish === "function" ? publish() : publish;
  };
  try {
    // Re-read the same selection once so its transcript, live tail and queue receipts agree.
    for (let attempt = 0; attempt < 2; attempt++) {
      signal?.throwIfAborted();
      if ((await readSelectedHistory()) !== "run-changed") {
        return;
      }
    }
    respondChatHistoryUnavailable(
      method,
      respond,
      "session run changed while reading history; reload the conversation",
    );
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
