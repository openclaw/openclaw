import crypto from "node:crypto";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { formatMediaUnderstandingBody } from "../../../packages/media-understanding-common/src/format.js";
import { renderAgentHarnessPreflightUserMessage } from "../../agents/embedded-agent-helpers/user-facing-text.js";
import { readAgentRunAbortCause } from "../../agents/run-termination.js";
import { normalizeChatType } from "../../channels/chat-type.js";
import { prepareChildSessionPublication } from "../../channels/message-access/child-session-publication.js";
import { selectLiveRuntimeConfig } from "../../config/runtime-snapshot.js";
import { captureRuntimeConfig } from "../../config/runtime-source-projection.js";
import type { SessionEntry } from "../../config/sessions.js";
import { readSessionEntryInWorker } from "../../config/sessions/session-entry-read-runtime.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { racePromiseWithAbortSignal } from "../../infra/abort-signal.js";
import { formatErrorMessage, toErrorObject } from "../../infra/errors.js";
import { rebindModelCatalogThinkingPolicies } from "../../plugins/provider-thinking.js";
import {
  getInProcessGatewayRequestContext,
  getPluginRuntimeGatewayRequestScope,
} from "../../plugins/runtime/gateway-request-scope.js";
import { resolveSendPolicy } from "../../sessions/send-policy.js";
import { ReplyRunLifecycleAdmissionBlockedError } from "../../sessions/session-controller.contracts.js";
import { deferSessionControllerClaimBeforeExecution } from "../../sessions/session-controller.mailbox-claim.js";
import {
  attachSessionControllerInputOperation,
  bindSessionControllerInputOperation,
  claimSessionControllerInput,
  releaseSessionControllerClaim,
  type SessionControllerMailboxClaim,
} from "../../sessions/session-controller.mailbox.js";
import { sessionDeliveryChannel } from "../../utils/delivery-context.read.js";
import { markReplyPayloadForSourceSuppressionDelivery } from "../reply-payload.js";
import { resolveRunAfterAutoFallbackPrimaryProbeRecheck } from "./agent-runner-auto-fallback.js";
import { buildPreflightCompactionFailureText } from "./agent-runner-failure-reply.js";
import { resolveQueuedReplyExecutionConfig } from "./agent-runner-utils.js";
import { settleQueuedFollowupPresentation } from "./followup-presentation.js";
import {
  isAutomaticSuccessorCurrent,
  isGoalContinuationPlacementCurrent,
} from "./goal-continuation.js";
import { prepareGroupParticipation } from "./group-participation.js";
import { refreshActiveGoalContext } from "./inbound-meta.js";
import { getFollowupQueueDepth } from "./queue/enqueue.js";
import {
  admitFollowupRunLifecycle,
  prepareFollowupRunOperatorAuthority,
} from "./queue/lifecycle.js";
import {
  isFollowupRunAborted,
  resolveFollowupAbortSignal,
  type InternalFollowupRun,
} from "./queue/types.js";
import {
  prepareReplySourceAdmission,
  prepareReplySystemPrincipalAuthority,
  prepareReplyCommandOwnerAuthority,
} from "./reply-source-admission.js";
import { admitReplyTurn } from "./reply-turn-admission.js";
import type {
  AdmittedFollowupTurn,
  PrepareReplyAgentTurnParams,
  PreparedReplyAgentTurn,
} from "./reply-turn-admission.types.js";
import { createReplySessionEntryHandle } from "./session-entry-handle.js";
import { readSourceReplyDeliveryRuntime } from "./source-reply-delivery-runtime.js";

/** Claims and prepares immediate and queued turns through one admission and preflight owner. */
export function prepareReplyAgentTurn<TConfigured>(
  params: PrepareReplyAgentTurnParams<TConfigured> & {
    configure: (config: OpenClawConfig) => Promise<TConfigured> | TConfigured;
  },
): Promise<PreparedReplyAgentTurn<TConfigured>>;
export function prepareReplyAgentTurn(
  params: PrepareReplyAgentTurnParams<undefined>,
): Promise<PreparedReplyAgentTurn<undefined>>;
export async function prepareReplyAgentTurn<TConfigured>(
  params: PrepareReplyAgentTurnParams<TConfigured>,
): Promise<PreparedReplyAgentTurn<TConfigured | undefined>> {
  let operatorAuthority = params.queued.operatorAuthority;
  // Queued start: a retired cron delivery refuses before claim.
  params.queued.run.scheduledAutomation?.deliveryAttemptFence?.assertCurrent();
  const readAdmissionConfig = () =>
    params.queued.readAdmissionConfig?.() ?? selectLiveRuntimeConfig(params.queued.run.config);
  let config = captureRuntimeConfig(params.queued.run.config);
  const existingClaim = params.queued.controllerInput?.claim;
  const claimQueuedFirst = !params.providedReplyOperation && !params.claimSource;
  let mailboxClaim: SessionControllerMailboxClaim | undefined;
  try {
    // Queued sources become selectable by Stop before asynchronous preparation.
    if (claimQueuedFirst) {
      mailboxClaim = await claimSessionControllerInput(params.queued);
    }
    if (!claimQueuedFirst && !params.providedReplyOperation) {
      mailboxClaim = await params.claimSource?.();
    }
    if (!mailboxClaim && !params.providedReplyOperation) {
      return {
        kind: "skipped",
        reason: resolveFollowupAbortSignal(params.queued)?.aborted ? "aborted" : "active-run",
      } as const;
    }
    const sources = mailboxClaim?.sources ?? [params.queued];
    const authoritySource = sources.find(
      (source) => source.operatorAuthority === operatorAuthority,
    );
    for (const source of sources) {
      const context = getInProcessGatewayRequestContext(params.defaults.resolveGatewayContext) ?? {
        getRuntimeConfig:
          source.readAdmissionConfig ?? (() => selectLiveRuntimeConfig(source.run.config)),
        resolveGatewayContext:
          params.defaults.resolveGatewayContext ??
          getPluginRuntimeGatewayRequestScope()?.resolveGatewayContext,
      };
      await prepareFollowupRunOperatorAuthority(source, context);
    }
    operatorAuthority = authoritySource?.operatorAuthority ?? params.queued.operatorAuthority;
    params.queued.operatorAuthority = operatorAuthority;
    const replySessionKey = params.queued.run.sessionKey ?? params.defaults.sessionKey;
    const initialStoredEntry = replySessionKey
      ? params.defaults.sessionStore?.[replySessionKey]
      : undefined;
    const initialEntry =
      initialStoredEntry ??
      (replySessionKey === params.defaults.sessionKey ? params.defaults.sessionEntry : undefined);
    let run = { ...params.queued.run, config };
    const resolveRunSessionFile = (source: InternalFollowupRun["run"]) =>
      normalizeOptionalString(replySessionKey) ?? source.sessionFile;
    const kind = params.kind ?? "queued_followup";
    const sourceSignal = resolveFollowupAbortSignal(params.queued);
    const admission = params.providedReplyOperation
      ? {
          status: "owned" as const,
          operation: params.providedReplyOperation,
          sessionEntry: initialEntry,
        }
      : await admitReplyTurn({
          operatorAuthority,
          mailboxClaim,
          rotationEvidence: params.rotationEvidence,
          runId: params.queued.controllerInput?.protocolRunId,
          onDatabaseRegistration: params.defaults.opts?.onDatabaseRegistration,
          providerReviewAcknowledgment: params.defaults.opts?.providerReviewAcknowledgment,
          agentId: run.agentId,
          resolveGatewayContext: params.defaults.resolveGatewayContext,
          sessionId: params.queued.admissionSessionId ?? run.sessionId,
          sessionKey: replySessionKey ?? "",
          expectedSessionId: initialEntry?.sessionId,
          storePath: params.defaults.storePath,
          kind,
          // Settings writers can refresh this queued source while admission waits.
          // Capture configuration and selection at the admission owner’s writer fence, before any
          // source-adoption await. Session identity and authority keep their original
          // bindings; later preference edits cannot alter this detached turn selection.
          captureRunSelection: () => {
            const selected = params.queued.run;
            config = captureRuntimeConfig(readAdmissionConfig());
            run = {
              ...run,
              config,
              provider: selected.provider,
              model: selected.model,
              preparedModelProfile: selected.preparedModelProfile,
              requestedRouteResolution: selected.requestedRouteResolution,
              hasAutoFallbackProvenance: selected.hasAutoFallbackProvenance,
              autoFallbackPrimaryProbe: selected.autoFallbackPrimaryProbe
                ? { ...selected.autoFallbackPrimaryProbe }
                : undefined,
              hasSessionModelOverride: selected.hasSessionModelOverride,
              modelOverrideSource: selected.modelOverrideSource,
              // Scheduled fallback policy is derived from the selection; its authority stays bound.
              ...(run.scheduledAutomation
                ? {
                    scheduledAutomation: {
                      ...run.scheduledAutomation,
                      modelFallbackPolicy: selected.scheduledAutomation?.modelFallbackPolicy,
                    },
                  }
                : {}),
              authProfileId: selected.authProfileId,
              authProfileIdSource: selected.authProfileIdSource,
              thinkLevel: selected.thinkLevel,
              thinkingCatalog: selected.thinkingCatalog,
              cyberAccessProgram: selected.cyberAccessProgram,
            };
          },
          resetTriggered: params.resetTriggered === true,
          routeThreadId: params.routeThreadId ?? params.queued.originatingThreadId,
          originatingLeafEntryId: params.queued.turnAdoptionLifecycle?.originatingLeafEntryId,
          upstreamAbortSignal:
            sourceSignal && mailboxClaim
              ? AbortSignal.any([sourceSignal, mailboxClaim.abortController.signal])
              : (sourceSignal ?? mailboxClaim?.abortController.signal),
        });
    if (admission.status === "skipped") {
      if (admission.error) {
        params.queued.run.internalEventExecution?.onFailed?.(admission.error);
      }
      if (!existingClaim && mailboxClaim) {
        releaseSessionControllerClaim(mailboxClaim);
      }
      return {
        kind: "skipped",
        reason:
          kind === "queued_followup" && admission.reason === "active-run"
            ? "lifecycle-invalidated"
            : admission.reason,
      } as const;
    }
    const operation = admission.operation;
    const assertAdmissionCurrent = () => {
      operation.abortSignal.throwIfAborted();
      if (operation.result) {
        throw new Error("Reply execution is no longer current");
      }
    };
    if (params.providedReplyOperation) {
      attachSessionControllerInputOperation(params.queued, operation);
    } else {
      bindSessionControllerInputOperation(params.queued, operation);
    }
    const selectionEntry = admission.sessionEntry ?? initialEntry;
    const admittedSelectionEntry = selectionEntry ? { ...selectionEntry } : undefined;
    // An edit before enqueue can miss the queue refresh; admission owns the saved preference.
    if (kind === "queued_followup" && admission.sessionEntry) {
      run.cyberAccessProgram =
        run.scheduledAutomation?.job.cyberAccessProgram ??
        admittedSelectionEntry?.cyberAccessProgram;
    }
    let queuedFollowupAdmitted = false;
    let admissionFailed = false;
    let callerOwnsOperation = false;
    let releaseSourceAdmission: (() => Promise<void>) | undefined;
    let principalAuthority: Awaited<ReturnType<typeof prepareReplySystemPrincipalAuthority>>;
    try {
      callerOwnsOperation = params.onOperationOwned?.(operation) === true;
      params.queued.run.onOperationAdmitted?.(operation);
      if (isFollowupRunAborted(params.queued)) {
        return { kind: "skipped", reason: "aborted", operation } as const;
      }

      // The queued source retains its runner, including its own dispatcher callbacks.
      if (kind === "queued_followup") {
        queuedFollowupAdmitted = true;
        await params.defaults.opts?.onQueuedFollowupAdmitted?.();
      }
      config = await resolveQueuedReplyExecutionConfig(config, {
        originatingChannel: params.queued.originatingChannel,
        messageProvider: run.messageProvider,
        originatingAccountId: params.queued.originatingAccountId,
        agentAccountId: run.agentAccountId,
      });
      assertAdmissionCurrent();
      run = { ...run, config };
      if (claimQueuedFirst && run.thinkingCatalog?.length) {
        const { getPublishedPreparedModelCatalogOwnerSnapshot } =
          await import("../../agents/prepared-model-catalog.js");
        const published = getPublishedPreparedModelCatalogOwnerSnapshot({
          config,
          agentId: run.agentId,
          agentDir: run.agentDir,
        });
        if (published) {
          run = {
            ...run,
            thinkingCatalog: rebindModelCatalogThinkingPolicies(
              run.thinkingCatalog,
              published.readFullModelCatalog?.() ?? published.modelCatalog,
            ),
          };
        }
      }
      principalAuthority = await prepareReplySystemPrincipalAuthority({
        followupRun: { ...params.queued, run },
        sessionKey: replySessionKey,
        sessionId: operation.sessionId,
        storePath: params.defaults.storePath,
        resolveGatewayContext: params.defaults.resolveGatewayContext,
        assertCurrent: () => operation.abortSignal.throwIfAborted(),
      });
      operatorAuthority = principalAuthority?.authority ?? operatorAuthority;
      assertAdmissionCurrent();
      if (!principalAuthority && !params.providedReplyOperation) {
        await prepareReplyCommandOwnerAuthority({
          run,
          config,
          operation,
          hasOperatorAuthority: operatorAuthority !== undefined,
          assertCurrent: assertAdmissionCurrent,
        });
      }
      const configured = await params.configure?.(config);
      assertAdmissionCurrent();
      const sessionRotated = operation.sessionId !== run.sessionId;
      const admissionEntry =
        admission.sessionEntry?.sessionId === operation.sessionId
          ? admission.sessionEntry
          : undefined;
      let activeEntry =
        admissionEntry ??
        (initialEntry?.sessionId === operation.sessionId ? initialEntry : undefined);
      const goalContinuation = params.queued.goalContinuation;
      const automaticSuccessor = Boolean(goalContinuation || params.queued.planFollowup);
      if (automaticSuccessor) {
        const successorEntry =
          replySessionKey && params.defaults.storePath
            ? await readSessionEntryInWorker({
                storePath: params.defaults.storePath,
                sessionKey: replySessionKey,
              })
            : activeEntry;
        if (
          !isAutomaticSuccessorCurrent(params.queued, successorEntry) ||
          getFollowupQueueDepth(replySessionKey ?? "") > 0
        ) {
          return { kind: "skipped", reason: "goal-inactive", operation } as const;
        }
      }
      const lifecycleRevisionChanged =
        operation.sessionId === params.queued.run.sessionId &&
        activeEntry?.sessionId === operation.sessionId &&
        activeEntry.lifecycleRevision !==
          (initialEntry?.sessionId === operation.sessionId
            ? initialEntry.lifecycleRevision
            : undefined);
      if (sessionRotated || activeEntry?.sessionId === operation.sessionId) {
        run = {
          ...run,
          ...(sessionRotated ? { sessionId: operation.sessionId } : {}),
          sessionFile: resolveRunSessionFile(run),
          modelSelectionLocked: activeEntry?.modelSelectionLocked === true,
          ...(sessionRotated || lifecycleRevisionChanged
            ? {
                cliSessionBindingFacts: undefined,
                autoFallbackPrimaryProbe: undefined,
              }
            : {}),
        };
      }
      run = resolveRunAfterAutoFallbackPrimaryProbeRecheck({
        run,
        // Preferences stay fixed at admission; lifecycle checks and compaction
        // independently consume current session state.
        entry: admittedSelectionEntry,
        sessionKey: replySessionKey,
      });
      const profileContext = run.preparedModelProfile?.modelProfile.resolved.context;
      if (
        profileContext &&
        (profileContext.providerId !== run.provider ||
          profileContext.canonicalModelId !== run.model)
      ) {
        // Detached admission has no selected provider generation. The actual
        // candidate prepares this new selection before using thinking defaults.
        delete run.preparedModelProfile;
      }
      const queued: InternalFollowupRun = { ...params.queued, operatorAuthority, run };
      const queuedSource: InternalFollowupRun | undefined =
        sources.length === 1 ? sources[0] : undefined;
      const lifecycle = queuedSource?.turnAdoptionLifecycle;
      const message = lifecycle?.queuedMessage;
      const outputs = queuedSource?.queuedMessageMedia;
      const render = (body: string) =>
        outputs?.length ? formatMediaUnderstandingBody({ body, outputs }) : body;
      const original = message?.original && render(message.original);
      const sourceBody = queuedSource?.summaryLine ?? original;
      const promptOffset =
        queuedSource && sourceBody ? queuedSource.prompt.length - sourceBody.length : 0;
      const recorder = queuedSource?.userTurnTranscriptRecorder;
      if (
        kind === "queued_followup" &&
        queuedSource &&
        lifecycle?.admission === "exclusive" &&
        message &&
        original &&
        sourceBody?.startsWith(original) &&
        queuedSource.prompt.endsWith(sourceBody) &&
        (queuedSource.transcriptPrompt === undefined ||
          queuedSource.transcriptPrompt.startsWith(
            queuedSource.prompt.slice(0, promptOffset + original.length),
          )) &&
        !recorder?.hasPersisted() &&
        !recorder?.getPendingInputMessage?.()
      ) {
        const signal = operation.abortSignal;
        const latest = await racePromiseWithAbortSignal(() => message.read(signal), signal).catch(
          () => undefined,
        );
        if (signal.aborted) {
          const cause = readAgentRunAbortCause(signal.reason);
          if (cause === "user-stop" || cause === "rpc" || cause === "stop") {
            await admitFollowupRunLifecycle(queuedSource);
          }
        }
        assertAdmissionCurrent();
        if (
          latest !== undefined &&
          latest !== message.original &&
          !isFollowupRunAborted(queuedSource)
        ) {
          const replacement = render(latest);
          const update = (body: string, offset: number) =>
            body.slice(0, offset) + replacement + body.slice(offset + original.length);
          const edited = {
            summaryLine: update(sourceBody, 0),
            prompt: update(queuedSource.prompt, promptOffset),
            transcriptPrompt:
              queuedSource.transcriptPrompt === undefined
                ? undefined
                : update(queuedSource.transcriptPrompt, promptOffset),
          };
          recorder?.replaceTextBeforePersistence?.(edited.transcriptPrompt ?? edited.prompt);
          Object.assign(queuedSource, edited);
          Object.assign(queued, edited);
        }
        lifecycle.queuedMessage = undefined;
      }
      const sessionEntryHandle = createReplySessionEntryHandle({
        sessionEntry: activeEntry,
        sessionKey: replySessionKey,
        sessionStore: params.defaults.sessionStore,
      });
      const session: AdmittedFollowupTurn["session"] = {
        ...(replySessionKey
          ? { kind: "session" as const, key: replySessionKey, storePath: params.defaults.storePath }
          : { kind: "detached" as const }),
        current: () => sessionEntryHandle.getCurrent(),
        publish: (entry) => entry && sessionEntryHandle.replaceCurrent(entry),
      };
      const sessionStore = replySessionKey
        ? sessionEntryHandle.toCompatSessionStore()
        : params.defaults.sessionStore;
      const resolveTurnSendPolicy = (
        entry: SessionEntry | undefined,
        source: InternalFollowupRun = queued,
      ) =>
        resolveSendPolicy({
          cfg: config,
          entry,
          sessionKey: source.run.runtimePolicySessionKey ?? replySessionKey,
          channel:
            source.originatingChannel ??
            source.run.messageProvider ??
            sessionDeliveryChannel(entry),
          chatType: normalizeChatType(
            source.originatingChatType ?? source.run.chatType ?? entry?.chatType,
          ),
        });
      const currentInboundContext = refreshActiveGoalContext(
        queued.currentInboundContext,
        activeEntry,
      );
      // Preallocate the one lifecycle identity passed as opts.runId; canonical
      // execution owns registration and cleanup under this same id.
      const turn: AdmittedFollowupTurn = {
        runId:
          params.queued.controllerInput?.protocolRunId ??
          (kind !== "queued_followup" ? params.defaults.opts?.runId : undefined) ??
          crypto.randomUUID(),
        queued: { ...queued, currentInboundContext },
        operation,
        config,
        session,
        sessionStore,
        sendPolicy: resolveTurnSendPolicy(activeEntry),
        preflightCompactionApplied: false,
      };
      const refreshTurnSessionState = (
        entry: SessionEntry | undefined,
        previousEntry: SessionEntry | undefined,
      ) => {
        const generationRotated = Boolean(
          entry &&
          (!previousEntry ||
            entry.sessionId !== previousEntry.sessionId ||
            entry.lifecycleRevision !== previousEntry.lifecycleRevision),
        );
        if (entry && generationRotated) {
          operation.updateSessionId(entry.sessionId);
          turn.queued = {
            ...turn.queued,
            run: {
              ...turn.queued.run,
              sessionId: entry.sessionId,
              sessionFile: resolveRunSessionFile(turn.queued.run),
              cliSessionBindingFacts: undefined,
              autoFallbackPrimaryProbe: undefined,
              modelSelectionLocked: entry.modelSelectionLocked === true,
            },
          };
        }
        const refreshedInboundContext = refreshActiveGoalContext(
          params.queued.currentInboundContext,
          entry,
        );
        turn.sendPolicy = resolveTurnSendPolicy(entry, turn.queued);
        turn.queued = { ...turn.queued, currentInboundContext: refreshedInboundContext };
        return generationRotated;
      };
      const previousCompactionCount = activeEntry?.compactionCount ?? 0;
      const releaseInput = await prepareReplySourceAdmission({
        operation,
        followupRun: turn.queued,
        recorder: turn.queued.userTurnTranscriptRecorder,
        runId: turn.runId,
      });
      const principal = principalAuthority;
      releaseSourceAdmission = async () => {
        try {
          await releaseInput?.();
        } finally {
          principal?.release();
        }
      };
      principalAuthority = undefined;
      turn.releaseSourceAdmission = releaseSourceAdmission;
      const preflightEntry = session.current();
      let participation: Awaited<ReturnType<typeof prepareGroupParticipation>> = undefined;
      try {
        // This same once-only preparation also guards runtime admission below.
        // Check before maintenance can invoke a model for the queued request.
        await prepareChildSessionPublication(turn.queued.run);
        await params.signalRunStart?.(turn);
        participation = await prepareGroupParticipation({
          run: turn.queued,
          operation,
          sessionKey: replySessionKey,
          storePath: params.defaults.storePath,
          sessionEntry: activeEntry,
        });
        if (participation?.reply === false) {
          session.publish(participation.sessionEntry);
          queuedFollowupAdmitted = false;
          releaseSourceAdmission = undefined;
          return { kind: "observed", configured, turn } as const;
        }
        if (activeEntry) {
          session.publish(activeEntry);
          activeEntry = session.current() ?? activeEntry;
        }
        const generationRotated = refreshTurnSessionState(activeEntry, preflightEntry);
        turn.preflightCompactionApplied =
          generationRotated || (activeEntry?.compactionCount ?? 0) > previousCompactionCount;
      } catch (error) {
        const failureEntry = session.current();
        if (failureEntry) {
          session.publish(failureEntry);
          activeEntry = session.current() ?? failureEntry;
        }
        refreshTurnSessionState(activeEntry, preflightEntry);
        turn.preflightError = toErrorObject(error, "Reply preparation failed");
        const admittedVerboseLevel =
          turn.queued.run.verboseLevelOverride ??
          session.current()?.verboseLevel ??
          turn.queued.run.verboseLevel;
        const text =
          renderAgentHarnessPreflightUserMessage(error) ??
          buildPreflightCompactionFailureText(formatErrorMessage(error), {
            includeDetails: admittedVerboseLevel === "on" || admittedVerboseLevel === "full",
          });
        if (text) {
          turn.preflightFailurePayload = markReplyPayloadForSourceSuppressionDelivery({ text });
        }
      }
      if (participation?.reply && turn.queued.currentInboundContext?.participationAssessed) {
        const { participationAssessed, ...context } = turn.queued.currentInboundContext;
        turn.queued.currentInboundContext = { ...context, ...participationAssessed };
      }
      if (participation?.reply && turn.queued.groupParticipation?.promptComponentByMode) {
        readSourceReplyDeliveryRuntime(turn.queued.run)?.selectPromptComponents(
          turn.queued.run,
          turn.queued.groupParticipation.promptComponentByMode,
        );
      }
      if (automaticSuccessor) {
        const currentEntry =
          replySessionKey && params.defaults.storePath
            ? await readSessionEntryInWorker({
                storePath: params.defaults.storePath,
                sessionKey: replySessionKey,
              })
            : session.current();
        const placementCurrent =
          !goalContinuation ||
          (await isGoalContinuationPlacementCurrent({
            continuation: goalContinuation,
            agentId: run.agentId,
            sessionKey: replySessionKey ?? "",
            hasOperatorAuthority: Boolean(operatorAuthority),
            requiresWorker: Boolean(run.config?.cloudWorkers?.requiredProfile),
          }));
        if (
          !placementCurrent ||
          operation.abortSignal.aborted ||
          !isAutomaticSuccessorCurrent(params.queued, currentEntry) ||
          getFollowupQueueDepth(replySessionKey ?? "") > 0
        ) {
          return { kind: "skipped", reason: "goal-inactive", operation } as const;
        }
      }
      const source = turn.queued.queuedFollowupReplyDisposition;
      if (source?.kind === "deliver" && source.deliver.onYielded) {
        turn.queued.queuedFollowupReplyDisposition = { ...source, sendPolicy: turn.sendPolicy };
      }
      // Only a returned turn transfers presentation cleanup to the runner.
      queuedFollowupAdmitted = false;
      releaseSourceAdmission = undefined;
      return { kind: "admitted", configured, turn } as const;
    } catch (error) {
      admissionFailed = true;
      const failure = error instanceof Error ? error : new Error(formatErrorMessage(error));
      if (!operation.result) {
        operation.fail("run_failed", failure);
      }
      throw failure;
    } finally {
      try {
        if (queuedFollowupAdmitted) {
          await settleQueuedFollowupPresentation(
            params.defaults.opts?.onQueuedFollowupSettled,
            admissionFailed ? "failed" : "aborted",
          );
        }
      } finally {
        try {
          try {
            await releaseSourceAdmission?.();
          } finally {
            principalAuthority?.release();
          }
        } finally {
          if (admissionFailed && !callerOwnsOperation) {
            operation.complete();
          }
        }
      }
    }
  } catch (error) {
    if (
      error instanceof ReplyRunLifecycleAdmissionBlockedError &&
      mailboxClaim &&
      !mailboxClaim.operation
    ) {
      // The admission owner refused before acquiring an operation; its receipt retains
      // the exact sources for the existing FIFO drain.
      deferSessionControllerClaimBeforeExecution(mailboxClaim);
    }
    if (!existingClaim && mailboxClaim) {
      releaseSessionControllerClaim(mailboxClaim);
    }
    throw error;
  }
}
