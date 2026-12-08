import { appendCurrentInboundContext } from "../../../agents/embedded-agent-runner/run/runtime-context-prompt.js";
import { compareChannelAdmissionParticipants } from "../../../channels/message-access/admission-evidence.js";
import { runWithoutSessionActorStorage } from "../../../config/sessions/session-actor-storage-binding.js";
import { racePromiseWithAbortSignal } from "../../../infra/abort-signal.js";
import { isOperatorAuthorityUnavailable } from "../../../infra/operator-authority-error.js";
import { GatewayDispatchUnavailableError } from "../../../infra/restart-recovery-errors.js";
import { PluginInstanceUnavailableError } from "../../../plugins/plugin-instance-error.js";
import {
  getGatewayRestartDrainSignal,
  isGatewayRestartDrainError,
  isGatewayRestartDraining,
  runWithGatewayDetachedWorkContinuation,
} from "../../../process/gateway-work-admission.js";
import { defaultRuntime } from "../../../runtime.js";
import type { ReplyOperation } from "../../../sessions/session-controller.contracts.js";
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
import { isFollowupRunAborted, type FollowupRun, type InternalFollowupRun } from "./types.js";

type AdmissionSessionRebind = { from: string; to: string };

/** The queued input owns this fact through preparation retries and consumes it with its turn. */
export function handoffCompletedSourceReply(
  operation: ReplyOperation,
  source: InternalFollowupRun,
): void {
  const mailbox = getSessionControllerEntryForOperation(operation).mailbox;
  const next: InternalFollowupRun | undefined = mailbox?.entries.find(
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
    next.originatingNativeChannelId !== source.originatingNativeChannelId ||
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
  // Mixed or unverifiable people share no downstream sender authority. The
  // opaque admission aggregate records unknown identity at the run boundary.
  const collected = {
    ...source,
    senderId: undefined,
    mcpRequesterProfileId: undefined,
    senderName: undefined,
    senderUsername: undefined,
    senderE164: undefined,
    senderIsOwner: false,
    traceAuthorized: false,
    ownerNumbers: [],
    requesterOrigin: source.requesterOrigin
      ? { ...source.requesterOrigin, senderId: undefined, senderE164: undefined }
      : undefined,
  };
  // Spreading the source also copies its private owner grant. Replace it with
  // a source-free denial so no requester identity or recovery reference survives.
  bindCommandOwnerAuthority(collected, { isCurrent: () => false });
  return collected;
}

/** Executes an already-selected claim. This adapter never chooses a successor. */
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
    // Accepted collection consumes every source even when an ingress ack fails.
    detachSessionControllerSources(sources);
    const admissions = sources.map((item) => admitFollowupRunLifecycle(item));
    try {
      await Promise.all(admissions);
    } catch (error) {
      // Retry eligibility depends on every source's final adoption outcome.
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
  // Collect and overflow batches render the same way: every source keeps its full text.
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
        admission: "cancel-only",
        cronCreatorAuthorityUnavailable: sources.find(
          (item) => item.turnAdoptionLifecycle?.cronCreatorAuthorityUnavailable,
        )?.turnAdoptionLifecycle?.cronCreatorAuthorityUnavailable,
        onAdopted: adopt,
        onAbandoned: () => settleSources(),
        onSettled: () => settleSources("consumed"),
      },
    };
  }
  let adoptionRefused = false;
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
        // Keep FIFO custody until replacement or rollback, but let channel stop
        // return the unexecuted source to ingress before disposing its instance.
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
    adoptionRefused = sources.some((item) => {
      const custody = item.controllerInput?.custody;
      return (
        custody && !custody.adopted && custody.failure !== undefined && custody.failure === error
      );
    });
    if (adoptionRefused) {
      // Adoption is the last reversible producer boundary before model/tool work.
      // Match the custody owner's exact rejection so later execution errors cannot replay.
      deferSessionControllerClaimBeforeExecution(claim);
    }
    waitForFreshKick =
      claim.retryBeforeExecution === true &&
      (error instanceof AgentDatabaseExecutionAdmissionClosedError ||
        isOperatorAuthorityUnavailable(error) ||
        (error instanceof GatewayDispatchUnavailableError && error.retryable));
    defaultRuntime.error?.("mailbox execution failed for " + queue.key + ": " + String(error));
  } finally {
    // Only a producer receipt retries within this mailbox. An escaped runner error
    // instead abandons unadopted lifecycle-backed input for durable ingress replay.
    const preparationRefused = claim.retryBeforeExecution === true;
    if (preparationRefused && !pluginUnavailable && !waitForFreshKick) {
      // Every retry yields so failed preparation cannot starve reload or cancellation.
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 250).unref?.();
      });
    }
    // An unavailable owner without a replacement cannot recover in this drain.
    // Preserve the preparation refusal so its source records abandonment.
    const retrySources =
      claim.retryBeforeExecution && !pluginUnavailable
        ? sources.filter(
            (item) =>
              !isFollowupRunAborted(item) &&
              !item.controllerInput?.retirementRequested &&
              (!adoptionRefused || !item.controllerInput?.custody.adopted) &&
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
      item.controllerInput!.payload = claim.summary ? "summary" : "ready";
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
    if (!waitForFreshKick && queue.abortController === generation) {
      queue.dispatchEnabled = true;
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
      mailbox.dispatchEnabled = false;
      releaseSessionControllerClaim(claim);
      return;
    }
    let entered = false;
    try {
      // The turn owns a fresh async work scope: tracked agent work must keep running
      // after the request that triggered the drain has closed its own scope.
      await runWithGatewayDetachedWorkContinuation(
        () =>
          runOutsideAdmittedTurnScopes(() => {
            entered = true;
            // Consume this request; a kick during execution re-enables dispatch.
            mailbox.dispatchEnabled = false;
            // The retiring turn may wake this mailbox from its own async context.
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
        // Rollback alone must not create a background backlog. The next ordinary
        // kick re-enables dispatch of the retained, unexecuted input.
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
