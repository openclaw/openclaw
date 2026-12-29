import { appendCurrentInboundContext } from "../../../agents/embedded-agent-runner/run/runtime-context-prompt.js";
import { NO_REQUESTER_SENDER } from "../../../agents/requester-origin.js";
import { compareChannelAdmissionParticipants } from "../../../channels/message-access/admission-evidence.js";
import { runWithoutSessionActorStorage } from "../../../config/sessions/session-actor-storage-binding.js";
import { racePromiseWithAbortSignal } from "../../../infra/abort-signal.js";
import { isOperatorAuthorityUnavailable } from "../../../infra/operator-authority-error.js";
import { GatewayDispatchUnavailableError } from "../../../infra/restart-recovery-errors.js";
import { diagnosticLogger } from "../../../logging/diagnostic-runtime.js";
import { PluginInstanceUnavailableError } from "../../../plugins/plugin-instance-error.js";
import {
  getGatewayRestartDrainSignal,
  isGatewayRestartDrainError,
  isGatewayRestartDraining,
  runWithGatewayDetachedWorkContinuation,
} from "../../../process/gateway-work-admission.js";
import { defaultRuntime } from "../../../runtime.js";
import {
  type ReplyOperation,
  ReplyRunLifecycleAdmissionBlockedError,
} from "../../../sessions/session-controller.contracts.js";
import { deferSessionControllerClaimBeforeExecution } from "../../../sessions/session-controller.mailbox-claim.js";
import { detachSessionControllerSummarySources } from "../../../sessions/session-controller.mailbox-cleanup.js";
import { isSessionControllerSourceQueued } from "../../../sessions/session-controller.mailbox-source.js";
import {
  detachSessionControllerSources,
  getExistingSessionControllerMailbox,
  releaseSessionControllerClaim,
  trackSessionControllerSourceWork,
  type SessionControllerMailbox,
  type SessionControllerMailboxClaim,
} from "../../../sessions/session-controller.mailbox.js";
import { runWithSessionControllerCleanup } from "../../../sessions/session-controller.owner-context.js";
import {
  getSessionControllerEntryForOperation,
  type SessionControllerEntry,
} from "../../../sessions/session-controller.state.js";
import { AgentDatabaseExecutionAdmissionClosedError } from "../../../state/agent-database-admission-error.js";
import { buildCollectPrompt } from "../../../utils/queue-helpers.js";
import { bindCommandOwnerAuthority } from "../../command-owner-authority.js";
import { attachAmbientOverflowContext, attachPendingGroupHistory } from "./ambient-context.js";
import { collectRuntimeMetadata, resolveFollowupReplyDeliveryKey } from "./delivery-context.js";
import { runOutsideAdmittedTurnScopes } from "./drain-admission-scope.js";
import {
  buildCollectTranscriptInput,
  collectQueuedPromptMedia,
  createAggregateCancellation,
  createCollectUserTurnTranscriptRecorder,
  renderCollectItem,
  resolveAggregateOwner,
  resolveOriginRoutingMetadata,
} from "./envelope.js";
import {
  admitFollowupRunLifecycle,
  completeFollowupRunLifecycle,
  retireFollowupRunCancellation,
  updateFollowupRetryHeartbeats,
} from "./lifecycle.js";
import { followupQueueSources, followupSourceRunners } from "./state.js";
import { isFollowupRunAborted, type FollowupRun } from "./types.js";

type AdmissionSessionRebind = { from: string; to: string };

export function handoffCompletedSourceReply(operation: ReplyOperation, source: FollowupRun): void {
  const mailbox = getSessionControllerEntryForOperation(operation).mailbox;
  const next = mailbox?.entries.find(
    (input) =>
      !input.claim &&
      isSessionControllerSourceQueued(input) &&
      !input.retirementRequested &&
      !input.abortSignal.aborted,
  )?.source;
  if (
    operation.result ||
    operation.abortSignal.aborted ||
    !next ||
    (next.admissionSessionId ?? next.run.sessionId) !== operation.sessionId ||
    next.currentInboundEventKind === "room_event" ||
    next.run.sourceReplyDeliveryMode !== "message_tool_only" ||
    next.originatingChatId !== source.originatingChatId ||
    resolveFollowupReplyDeliveryKey(next) !== resolveFollowupReplyDeliveryKey(source)
  ) {
    return;
  }
  next.currentInboundContext = appendCurrentInboundContext(next.currentInboundContext, [
    {
      kind: "runtime-instruction",
      text: "The immediately preceding turn already delivered its final user-visible reply via the message tool. Treat the current queued content as a fresh request; do not replay that answer merely to finish the preceding turn. Answer the new request normally, including explicit requests to repeat or discuss the prior reply.",
    },
  ]);
}

function resolveCollectedRun(items: readonly FollowupRun[], source: FollowupRun["run"]) {
  const participantComparison = compareChannelAdmissionParticipants(
    items.map((item) => item.channelAdmissionEvidence),
  );
  if (
    participantComparison === "same" ||
    !items.every(
      (item) => compareChannelAdmissionParticipants([item.channelAdmissionEvidence]) === "same",
    )
  ) {
    return source;
  }
  const collected = {
    ...source,
    ...NO_REQUESTER_SENDER,
    mcpRequesterProfileId: undefined,
    senderIsOwner: false,
    traceAuthorized: false,
    ownerNumbers: [],
    requesterOrigin: source.requesterOrigin
      ? { ...source.requesterOrigin, ...NO_REQUESTER_SENDER }
      : undefined,
  };
  bindCommandOwnerAuthority(collected, { isCurrent: () => false });
  return collected;
}

function reportClaimError(claim: SessionControllerMailboxClaim, error: unknown): void {
  const fail = () =>
    defaultRuntime.error?.(
      "mailbox execution failed for " + claim.mailbox.key + ": " + String(error),
    );
  if (
    !(error instanceof ReplyRunLifecycleAdmissionBlockedError) ||
    !claim.retryBeforeExecution ||
    claim.operation
  ) {
    fail();
    return;
  }
  void claim.settlement.promise.then(() => {
    if (claim.inputs.every((input) => input.claim !== claim)) {
      diagnosticLogger.warn("mailbox turn admission deferred after a session change", {
        queuedInputs: claim.inputs.length,
      });
    } else {
      fail();
    }
  }, fail);
}

async function executeClaim(
  claim: SessionControllerMailboxClaim,
  execute: (run: FollowupRun) => Promise<void>,
  admissionSessionRebind?: AdmissionSessionRebind,
): Promise<void> {
  const queue = claim.mailbox;
  const generation = queue.abortController;
  const sources = [...claim.sources];
  const source = sources.at(-1);
  if (!source) {
    releaseSessionControllerClaim(claim);
    return;
  }
  const cancellation = createAggregateCancellation(sources);
  const aggregateOwner = resolveAggregateOwner(sources);
  const adopt = async () => {
    detachSessionControllerSources(sources);
    const admissions = sources.map((item) => admitFollowupRunLifecycle(item));
    try {
      await Promise.all(admissions);
    } catch (error) {
      await Promise.allSettled(admissions);
      throw error;
    }
    cancellation.admit();
    for (const item of sources) {
      if (item !== aggregateOwner) {
        retireFollowupRunCancellation(item);
      }
    }
  };
  for (const item of sources) {
    attachPendingGroupHistory(item);
    attachAmbientOverflowContext(item);
  }
  const settleSources = async (outcome?: "consumed") => {
    for (const item of sources) {
      completeFollowupRunLifecycle(item, outcome);
    }
    await Promise.all(sources.flatMap((item) => item.controllerInput?.custody.settling ?? []));
  };
  let run = source;
  if (sources.length > 1) {
    run = {
      ...source,
      ...resolveOriginRoutingMetadata(sources),
      ...collectRuntimeMetadata(sources, cancellation.signal),
      ...collectQueuedPromptMedia(sources),
      prompt: buildCollectPrompt({
        title: "[Queued messages while agent was busy]",
        items: sources,
        renderItem: renderCollectItem,
      }),
      transcriptPrompt: buildCollectTranscriptInput(sources).text,
      userTurnTranscriptRecorder: createCollectUserTurnTranscriptRecorder(sources),
      run: resolveCollectedRun(sources, source.run),
      controllerInput: source.controllerInput,
      controllerClaim: claim,
      turnAdoptionLifecycle: {
        abortSignal: aggregateOwner?.turnAdoptionLifecycle?.abortSignal,
        admission: "cancel-only",
        cronCreatorAuthorityUnavailable: sources.find(
          (item) => item.turnAdoptionLifecycle?.cronCreatorAuthorityUnavailable,
        )?.turnAdoptionLifecycle?.cronCreatorAuthorityUnavailable,
        assertDispatchable: () => {
          for (const item of sources) {
            item.turnAdoptionLifecycle?.assertDispatchable?.();
          }
        },
        onAdopted: adopt,
        onAbandoned: () => settleSources(),
        onSettled: () => settleSources("consumed"),
      },
    };
  }
  let adoptionFailure: unknown;
  let waitForFreshKick = false;
  let pluginUnavailable = false;
  let executionFailed = false;
  try {
    if (admissionSessionRebind && run.run.sessionId === admissionSessionRebind.from) {
      run = { ...run, admissionSessionId: admissionSessionRebind.to };
    }
    const runFollowup =
      (source.controllerInput && followupSourceRunners.get(source.controllerInput)) ?? execute;
    await runFollowup(run);
  } catch (error) {
    executionFailed = true;
    if (claim.retryBeforeExecution && error instanceof PluginInstanceUnavailableError) {
      pluginUnavailable = !error.replacement;
      if (error.replacement) {
        const signal = AbortSignal.any([
          claim.abortController.signal,
          generation.signal,
          getGatewayRestartDrainSignal(),
          ...(cancellation.signal ? [cancellation.signal] : []),
        ]);
        try {
          await racePromiseWithAbortSignal(error.replacement, signal);
        } catch (waitError) {
          if (!signal.aborted) {
            throw waitError;
          }
        }
      }
    }
    updateFollowupRetryHeartbeats(error, sources);
    const adoptionRefused = sources.some((item) => {
      const custody = item.controllerInput?.custody;
      return (
        custody && !custody.adopted && custody.failure !== undefined && custody.failure === error
      );
    });
    if (adoptionRefused) {
      adoptionFailure = error;
      deferSessionControllerClaimBeforeExecution(claim);
    }
    waitForFreshKick =
      claim.retryBeforeExecution === true &&
      (error instanceof AgentDatabaseExecutionAdmissionClosedError ||
        isOperatorAuthorityUnavailable(error) ||
        (error instanceof GatewayDispatchUnavailableError && error.retryable));
    reportClaimError(claim, error);
  } finally {
    const preparationRefused = claim.retryBeforeExecution === true;
    if (preparationRefused && !pluginUnavailable && !waitForFreshKick) {
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 250).unref?.();
      });
    }
    const retrySources =
      claim.retryBeforeExecution && !pluginUnavailable
        ? sources.filter(
            (item) =>
              !isFollowupRunAborted(item) &&
              !item.controllerInput?.retirementRequested &&
              (adoptionFailure === undefined || !item.controllerInput?.custody.adopted) &&
              !item.controllerInput?.custody.completed,
          )
        : [];
    if (!retrySources.length) {
      claim.retryBeforeExecution = false;
    }
    const consumed = sources.filter((item) => !retrySources.includes(item));
    detachSessionControllerSources(consumed);
    detachSessionControllerSummarySources(queue, (item) => consumed.includes(item));
    for (const item of retrySources) {
      const input = item.controllerInput!;
      if (adoptionFailure !== undefined && input.custody.failure === adoptionFailure) {
        input.custody.retryFailure = adoptionFailure;
      }
      input.payload = claim.summary ? "summary" : "ready";
    }
    if (retrySources.length) {
      queue.lastEnqueuedAt = performance.now();
    }
    for (const item of sources) {
      if (retrySources.includes(item)) {
        continue;
      }
      try {
        completeFollowupRunLifecycle(
          item,
          preparationRefused || (executionFailed && item.turnAdoptionLifecycle)
            ? undefined
            : "consumed",
        );
      } catch (error) {
        defaultRuntime.error?.("mailbox custody settlement failed: " + String(error));
      }
    }
    cancellation.dispose();
    if (queue.abortController === generation) {
      queue.stalled = waitForFreshKick;
      queue.dispatchEnabled ||= !waitForFreshKick;
    }
    releaseSessionControllerClaim(claim);
  }
}
export function rememberFollowupDrainCallback(
  key: string,
  runFollowup: (run: FollowupRun) => Promise<void>,
  captured?: SessionControllerMailbox,
  admissionSessionRebind?: AdmissionSessionRebind,
): void {
  const mailbox = captured ?? getExistingSessionControllerMailbox(key);
  if (!mailbox) {
    return;
  }
  mailbox.dispatch = async (claim) => {
    if (isGatewayRestartDraining() && deferSessionControllerClaimBeforeExecution(claim)) {
      releaseSessionControllerClaim(claim);
      return;
    }
    let entered = false;
    try {
      await runWithGatewayDetachedWorkContinuation(
        () =>
          runOutsideAdmittedTurnScopes(() => {
            entered = true;
            mailbox.dispatchEnabled = false;
            return runWithSessionControllerCleanup(() =>
              runWithoutSessionActorStorage(() =>
                executeClaim(claim, runFollowup, admissionSessionRebind),
              ),
            );
          }),
        "session:mailbox-turn",
      );
    } catch (error) {
      if (
        !entered &&
        isGatewayRestartDrainError(error) &&
        !getGatewayRestartDrainSignal().aborted &&
        deferSessionControllerClaimBeforeExecution(claim)
      ) {
        mailbox.dispatchEnabled = false;
        releaseSessionControllerClaim(claim);
        return;
      }
      defaultRuntime.error?.("mailbox root admission failed: " + String(error));
      for (const source of claim.sources) {
        completeFollowupRunLifecycle(source);
      }
      detachSessionControllerSources(claim.sources);
      detachSessionControllerSummarySources(mailbox, (item) => claim.sources.includes(item));
      releaseSessionControllerClaim(claim);
    }
  };
}

export function scheduleFollowupDrain(
  key: string,
  runFollowup: (run: FollowupRun) => Promise<void>,
  owner?: SessionControllerEntry,
  admissionSessionRebind?: AdmissionSessionRebind,
): void {
  const mailbox = owner ? owner.mailbox : getExistingSessionControllerMailbox(key);
  if (!mailbox) {
    return;
  }
  rememberFollowupDrainCallback(key, runFollowup, mailbox, admissionSessionRebind);
  mailbox.dispatchEnabled = true;
  mailbox.wake();
}

export async function dropAbortedFollowups(
  queue: SessionControllerMailbox,
  runFollowup: (run: FollowupRun) => Promise<void>,
): Promise<number> {
  const sources = [...new Set(followupQueueSources(queue))].filter(
    (source) =>
      isFollowupRunAborted(source) &&
      source.controllerInput?.phase !== "injecting" &&
      !queue.inFlight.has(source),
  );
  detachSessionControllerSources(sources);
  detachSessionControllerSummarySources(queue, (item) => sources.includes(item));
  for (const source of sources) {
    const execute =
      (source.controllerInput && followupSourceRunners.get(source.controllerInput)) ?? runFollowup;
    const presentation = Promise.resolve().then(() => execute(source));
    if (source.controllerInput) {
      trackSessionControllerSourceWork(source.controllerInput, presentation);
    }
    completeFollowupRunLifecycle(source);
    try {
      await presentation;
    } catch (error) {
      defaultRuntime.error?.("mailbox cancellation presentation failed: " + String(error));
    }
  }
  queue.wake();
  return sources.length;
}
