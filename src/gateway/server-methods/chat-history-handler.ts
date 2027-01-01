import { sha256StableValue } from "@openclaw/normalization-core/node-crypto";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import {
  GATEWAY_CLIENT_CAPS,
  hasGatewayClientCap,
  isControlUiClient,
  supportsSubscriptionTail,
} from "../../../packages/gateway-protocol/src/client-info.js";
import {
  ErrorCodes,
  errorShape,
  validateChatHistoryParams,
  validateChatStartupParams,
} from "../../../packages/gateway-protocol/src/index.js";
import type { ChatHistoryParams } from "../../../packages/gateway-protocol/src/schema/logs-chat.js";
import { readAcpSessionMetaForEntries } from "../../acp/runtime/session-meta-readonly.js";
import {
  resolveAgentConfig,
  resolveAgentVerboseDefault,
  resolveConfiguredAgentIdSelector,
} from "../../agents/agent-scope.js";
import { findModelCatalogEntry } from "../../agents/model-catalog-lookup.js";
import { resolveConfiguredThinkingDefault } from "../../agents/model-thinking-default.js";
import {
  getSubagentSessionListReadSnapshotIdentity,
  prepareOptionalSubagentSessionListReadCache,
} from "../../agents/subagents/registry/subagent-registry-state.js";
import {
  captureSessionEntryView,
  selectBySessionId,
} from "../../config/sessions/session-entry-view.js";
import { completedSilentReplyRunId } from "../../config/sessions/terminal-status.js";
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
import { createChatHistoryReset } from "../chat-history-diagnostics.js";
import {
  decodeChatHistoryPageCursor,
  resolveChatHistorySelectorError,
} from "../chat-history-page-cursor.js";
import { resolveClaudeCliHistoryBinding } from "../cli-session-history.claude.js";
import { projectOperatorModelRead } from "../operator-model-presentation.js";
import { resolveOperatorRolePolicy } from "../operator-role-policy.js";
import { SerializedJsonField } from "../serialized-json.js";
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
  referenceKnownHistoryRows,
} from "./chat-history-session-read.js";
import { handleChatMetadataRequest } from "./chat-metadata-handler.js";
import { withChatStartupDiagnostics } from "./chat-server-timing.js";
import { resolveVisibleActiveSessionRunState } from "./session-active-runs.js";
import { resolveGatewayModelSelectionPolicy } from "./session-model-selection-policy.js";
import { readGatewayRequestMutationAuthority } from "./session-mutation-guards.js";
import type { GatewayRequestHandlerOptions, GatewayRequestHandlers } from "./types.js";
import { assertValidParams, defineValidatedGatewayHandler } from "./validation.js";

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
  params: ChatHistoryParams & { recentTail?: boolean; sessionOnly?: boolean };
  method: ChatHistoryMethod;
  retainedTranscript?: {
    sessionId: string;
    requireCurrentSession?: boolean;
    verifyRetainedState?: () => Promise<boolean>;
  };
}) {
  const commandsOnDemand =
    params.recentTail &&
    !params.sessionOnly &&
    !context.unavailableGatewayMethods?.has("commands.list") &&
    context.getGatewayMethodRegistry?.().getDescriptor("commands.list")?.scope === "operator.read";
  const {
    sessionKey,
    limit,
    offset,
    cursor,
    knownState = commandsOnDemand ? {} : undefined,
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
    const sessionId = requestedSessionId ?? entry?.sessionId;
    const runtimeScope = {
      storePath,
      physicalPaths: rowProjection.physicalPaths,
      resolveGatewayContext: context.resolveGatewayContext,
    };
    const describesPage = (candidate: typeof entry) => sessionId === candidate?.sessionId;
    const isCurrentSession =
      describesPage(entry) && (!retainedSessionId || describesPage(selection.currentRecord?.entry));
    const historyEntry = isCurrentSession ? entry : undefined;
    const currentFailure = () =>
      selectBySessionId(selection.currentRecord?.facts?.pendingFailure(), sessionId);
    const pendingFailure = currentFailure();
    // A retained transcript can outlive the root's rollover. Its successor's terminal
    // metadata does not describe this page; keep checking the selected failure event.
    const failureEntry = () => {
      const current = selection.currentRecord?.entry;
      return retainedSessionId && !describesPage(current) ? undefined : current;
    };
    const failureView = captureSessionEntryView(failureEntry(), ["lastRunId", "lastRunError"]);
    const failureChanged = () =>
      currentFailure() !== pendingFailure || !failureView.matches(failureEntry());
    const resolvedSessionModel = resolveSessionModelRef(cfg, entry, sessionAgentId, {
      allowPluginNormalization: false,
    });
    const max = limit ?? 200;
    const maxHistoryBytes = Math.min(maxBytes ?? Infinity, getMaxChatHistoryMessagesBytes());
    const maxResponseBytes = Math.min(maxBytes ?? 512 * 1024, maxHistoryBytes);
    const boundedTail = params.recentTail && !resolveClaudeCliHistoryBinding(historyEntry);
    const effectiveMaxChars = resolveEffectiveChatHistoryMaxChars(maxChars);
    const projectMentions = createChannelMentionProjector(context, client, canonicalKey);
    const encodeResponse = acceptsSerializedJson === true && method === req.method;
    const deflateResponse =
      encodeResponse &&
      acceptsDeflatedSegments &&
      !resolveOperatorRolePolicy(client, context.getCommittedRuntimeConfig?.() ?? cfg)?.modelPolicy;
    const readPage = async (budget: number) => {
      const page = await readChatHistoryRequestPage(
        {
          encodeResponse: encodeResponse && !pendingFailure,
          deflateResponse,
          includePluginSteering: controlUi,
          includeSilentReply:
            controlUi &&
            isCurrentSession &&
            !retainedTranscript &&
            !pendingFailure &&
            hasGatewayClientCap(
              client?.connect.caps,
              GATEWAY_CLIENT_CAPS.CHAT_HISTORY_SILENT_REPLY,
            ),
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
          boundedTail,
          includeAssistantPhase:
            pageCursor?.direction === "older" &&
            supportsSubscriptionTail(client?.connect) &&
            !resolveClaudeCliHistoryBinding(historyEntry),
          responseHistoryBytes: boundedTail ? Math.min(budget, 8192) : budget,
          effectiveMaxChars,
          toolResultMaxChars,
          offset,
          messageId,
          ...(pageCursor ? { pageCursor } : {}),
        },
        { cfg, method, respond, signal, deltaCursor, projectMentions, pendingFailure },
      );
      return page && { ...page, responseHistoryBytes: budget };
    };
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
    const [initialPage, startupProjection] = await Promise.all([
      readPage(maxResponseBytes),
      readStartupProjection(),
    ]);
    if (!initialPage) {
      return;
    }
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
          // Retained pages publish recorded messages, not the root's live input queue.
          isCurrentSession: isCurrentSession && !retainedTranscript,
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
      const deferDeltaCommands =
        controlUi &&
        projected.kind === "delta" &&
        projected.metadata !== undefined &&
        knownState.commands === undefined &&
        hasGatewayClientCap(
          client?.connect.caps,
          GATEWAY_CLIENT_CAPS.CHAT_CURSOR_COMMANDS_ON_DEMAND,
        );
      const deferCommands =
        deferDeltaCommands ||
        (commandsOnDemand &&
          projected.metadata !== undefined &&
          (!knownState.commands || knownState.commands !== startupProjection?.commandsRevision));
      const rowReferences =
        projected.messages &&
        cursor === undefined &&
        !offset &&
        !messageId &&
        !("deltaCursor" in projected)
          ? referenceKnownHistoryRows(projected.messages, knownState.messages)
          : undefined;
      const stateRevision = {
        messages: rowReferences?.digests,
        commands:
          startupMetadata && !deferCommands ? startupProjection?.commandsRevision : undefined,
        pendingInputs: sha256StableValue(projected.pendingInputs).digest,
        sessionInfo: projected.sessionInfo
          ? sha256StableValue({ ...projected.sessionInfo, snapshotAt: undefined }).digest
          : undefined,
      };
      return {
        ...projected,
        ...(rowReferences && { messages: rowReferences.messages }),
        stateRevision,
        ...(deferCommands ||
        (stateRevision.commands && knownState.commands === stateRevision.commands)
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
        includeTerminalPersistence: true,
      });
    const [unsavedAcpMeta] = entry
      ? []
      : await readAcpSessionMetaForEntries({
          cfg,
          entries: [{ agentId: sessionAgentId, sessionKey: canonicalKey, entry: undefined }],
        });
    type PreparedPage = NonNullable<Awaited<ReturnType<typeof readPage>>>;
    let runReserve = 0;
    let preambleSource: TranscriptPreambleSource | undefined;
    const presentRead = (read: SessionRowReadView, page: PreparedPage) => {
      const { historyPage, responsePage: saved, responseHistoryBytes } = page;
      const {
        messages,
        messagesBytes,
        responseHistoryBytes: cap,
        omission,
        ...responseFields
      } = saved;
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
        return async () => {
          if (!supportsDelta) {
            respond(true, createChatHistoryReset("unsupported"));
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
                omitSessionSnapshot: hasGatewayClientCap(
                  client?.connect.caps,
                  GATEWAY_CLIENT_CAPS.CHAT_HISTORY_COMPACT_DELTA,
                ),
                agentId: sessionAgentId,
                cursor: deltaCursor,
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
                sessionInfo.activeRunIds = current.runIds;
                applyHistoryActiveRun(sessionInfo, current);
              } else if (sessionInfo.hasActiveRun) {
                return "run-changed" as const;
              }
            }
            if (!hasCompatibleQueue(sessionInfo.hasActiveRun, selection.currentRecord?.entry)) {
              return "run-changed" as const;
            }
            sessionInfo.activeLeafEntryId = delta.activeLeafEntryId;
            let wakeOmitted = false;
            const boundedInFlightRun = boundInFlightRunSnapshotForChatHistory({
              snapshot: inFlightRun,
              messages: delta.messages,
              messagesBytes: delta.messagesBytes,
              encodeSnapshot: encodeResponse,
              maxBytes: maxResponseBytes - delta.activityBytes,
              onBudgetMiss: (_bytes, miss) => {
                wakeOmitted ||= miss === "wake";
              },
            });
            if (wakeOmitted) {
              respond(true, createChatHistoryReset("too-large"));
              return undefined;
            }
            const payload = {
              kind: "delta",
              messages: delta.messages,
              ...(delta.activity.length > 0 ? { activity: delta.activity } : {}),
              deltaCursor: delta.deltaCursor,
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
      // A successor can replace its live buffer while the recorded generation is read.
      // Keep transcript ownership, sharing and run binding checks at publication below.
      const inFlightRun = retainedTranscript ? undefined : readInFlightRun(read.physicalPaths);
      if (
        inFlightRun === "run-changed" ||
        !hasCompatibleQueue(sessionInfo?.hasActiveRun, selection.currentRecord?.entry)
      ) {
        return "run-changed" as const;
      }
      const boundedInFlightRun = boundInFlightRunSnapshotForChatHistory({
        snapshot: inFlightRun,
        messages,
        messagesBytes,
        encodeSnapshot: encodeResponse,
        maxBytes: maxResponseBytes,
        preambleSource,
        onBudgetMiss: (bytes, miss) => {
          if (
            !messageId &&
            !offset &&
            isCurrentSession &&
            responseHistoryBytes === maxResponseBytes &&
            runReserve + bytes + 2 <= maxResponseBytes
          ) {
            runReserve += bytes;
            preambleSource = miss === "wake" ? preambleSource : miss;
          }
        },
      });
      if (runReserve) {
        return undefined;
      }
      if (omission) {
        reportOmittedChatHistory({
          ...omission,
          maxHistoryBytes: cap,
          logDebug: (message) => context.logGateway.debug(message),
        });
      }
      if (sessionInfo && !inFlightRun && historyPage.silentReply) {
        const silentReplyRunId = completedSilentReplyRunId(sessionInfo, historyPage.silentReply);
        if (silentReplyRunId) {
          Object.assign(sessionInfo, { silentReplyRunId });
        }
      }
      const returnedRun =
        boundedInFlightRun instanceof SerializedJsonField
          ? boundedInFlightRun.value
          : boundedInFlightRun;
      const unclippedRun =
        inFlightRun &&
        returnedRun === inFlightRun &&
        inFlightRun.textFromMessage === undefined &&
        method === "chat.history" &&
        maxBytes !== undefined &&
        !cursor &&
        !messageId &&
        !offset &&
        !omission &&
        responseHistoryBytes === maxResponseBytes &&
        responseFields.hasMore === false &&
        !responseFields.olderCursor &&
        !responseFields.newerCursor &&
        !historyPage.windowReset &&
        supportsDelta &&
        historyPage.deltaCursor &&
        hasGatewayClientCap(client?.connect.caps, GATEWAY_CLIENT_CAPS.CHAT_HISTORY_UNCLIPPED_RUN);
      const payload = {
        sessionKey,
        sessionId,
        messages,
        ...responseFields,
        ...(boundedTail ? { boundedTail: true } : {}),
        pendingInputs,
        ...(inputReceipts ? { inputReceipts, inputConsumptions } : {}),
        ...(supportsDelta && historyPage.deltaCursor
          ? { deltaCursor: historyPage.deltaCursor }
          : {}),
        ...(historyPage.windowReset ? { windowReset: true } : {}),
        ...(historyPage.responseOffset !== undefined ? { offset: historyPage.responseOffset } : {}),
        defaults,
        sessionInfo,
        thinkingLevel,
        fastMode: prepareSessionFastModePresentation(client)(entry?.fastMode),
        toolOverrides:
          encodeResponse || !entry?.toolOverrides
            ? entry?.toolOverrides
            : structuredClone(entry.toolOverrides),
        verboseLevel,
        ...(boundedInFlightRun ? { inFlightRun: boundedInFlightRun } : {}),
        ...(unclippedRun ? { inFlightRunUnclipped: true } : {}),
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
    if (runReserve) {
      const page = await readPage(maxResponseBytes - runReserve);
      if (!page) {
        return;
      }
      runReserve = 0;
      publish = await presentPage(page);
    }
    return typeof publish === "function" ? publish() : publish;
  };
  try {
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
      const { retryInitialHistory: retry, cursor, offset, messageId, sessionId } = opts.params;
      const opening = [cursor, offset, messageId, sessionId].every((value) => value === undefined);
      const recentTail = retry && opening && supportsSubscriptionTail(opts.client?.connect);
      const { sessionScope } = readGatewayRequestMutationAuthority(opts);
      const sessionOnly = sessionScope === "operator.sessions.read";
      const params = { ...opts.params, recentTail, sessionOnly };
      await handleChatHistoryRequest({ ...opts, params, method: "chat.startup" });
      return;
    }
    let startupAgentId = opts.params.agentId;
    if (opts.params.agentId.trim()) {
      const resolvedAgentId = resolveConfiguredAgentIdSelector(
        opts.context.getRuntimeConfig(),
        opts.params.agentId,
      );
      if (resolvedAgentId === undefined) {
        opts.respond(
          false,
          undefined,
          errorShape(ErrorCodes.INVALID_REQUEST, `Unknown agent id "${opts.params.agentId}"`),
        );
        return;
      }
      startupAgentId = resolvedAgentId;
    }
    const connId = opts.client?.connId?.trim();
    if (connId) {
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
    const { shortId, slugHint, limit, maxBytes, toolResultMaxChars } = opts.params;
    const agentId = startupAgentId;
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
