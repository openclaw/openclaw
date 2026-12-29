import { isFollowupRunAborted, type FollowupRun } from "../auto-reply/reply/queue/types.js";
import { notifyGatewayWorkMetricsChanged } from "../infra/gateway-work-metrics-events.js";
import {
  bindGatewayContextResolver,
  getGatewayContextResolver,
} from "../plugins/runtime/gateway-request-scope.js";
import { createDeferredCore } from "../shared/deferred.js";
import { notifyListeners } from "../shared/listeners.js";
import {
  isProgressCardRefreshOnlyClaim,
  type ReplyOperation,
  type SessionControllerMailboxClaim,
} from "./session-controller.contracts.js";
import {
  retireSessionControllerInput,
  settleSessionControllerSourceInjectionOrder,
} from "./session-controller.mailbox-source.js";
import { waitForReplyOperationSourceRelease } from "./session-controller.settlement.js";
import {
  isCurrentSessionControllerOperation,
  getSessionControllerEntryForOperation,
} from "./session-controller.state.js";

export function bindSessionControllerInputOperation(
  source: FollowupRun,
  operation: ReplyOperation,
): void {
  const input = source.controllerInput;
  if (!input?.claim || input.mailbox.claim !== input.claim) {
    throw new Error("Turn has no current mailbox claim");
  }
  if (
    !isCurrentSessionControllerOperation(operation) ||
    getSessionControllerEntryForOperation(operation) !== input.mailbox.owner ||
    (input.claim.operation && input.claim.operation !== operation)
  ) {
    throw new Error("Foreign operation cannot adopt source custody");
  }
  input.claim.operation = operation;
}

export function attachSessionControllerInputOperation(
  source: FollowupRun,
  operation: ReplyOperation,
): void {
  const input = source.controllerInput;
  if (
    !input ||
    input.injection ||
    input.withdrawalHolds ||
    input.retirementRequested ||
    input.phase === "consumed" ||
    !isCurrentSessionControllerOperation(operation) ||
    input.mailbox.owner !== getSessionControllerEntryForOperation(operation)
  ) {
    throw new Error("Cannot attach source to a foreign turn");
  }
  let claim = input.mailbox.claim;
  if (claim) {
    if (claim.operation !== operation || claim.releaseRequested) {
      throw new Error("Another source owns the selected turn");
    }
    if (!claim.inputs.includes(input)) {
      claim.inputs = [...claim.inputs, input];
    }
    if (!claim.sources.includes(source)) {
      claim.sources = [...claim.sources, source];
    }
  } else {
    claim = {
      mailbox: input.mailbox,
      inputs: [input],
      sources: [source],
      summary: false,
      operation,
      custody: {},
      released: false,
      settlement: createDeferredCore(),
      abortController: new AbortController(),
    };
    bindGatewayContextResolver(claim, getGatewayContextResolver(operation));
    input.mailbox.claim = claim;
  }
  settleSessionControllerSourceInjectionOrder(input, false);
  input.claim = claim;
  input.phase = "claimed";
  if (input.custody.rpcAccepted) {
    notifyGatewayWorkMetricsChanged(input.mailbox.owner.aliases);
  }
}

export function deferSessionControllerClaimBeforeExecution(
  claim: SessionControllerMailboxClaim,
): boolean {
  if (
    claim.released ||
    claim.releaseRequested ||
    claim.mailbox.claim !== claim ||
    (!claim.sources.length && claim.operation !== undefined) ||
    claim.custody.completed ||
    claim.inputs.some((input) => input.injection)
  ) {
    return false;
  }
  claim.retryBeforeExecution = true;
  return true;
}

export function commitQueuedReplyTakeover(claim: SessionControllerMailboxClaim | undefined): void {
  if (!claim?.pendingReplyTakeovers) {
    return;
  }
  const listeners = claim.pendingReplyTakeovers;
  claim.pendingReplyTakeovers = undefined;
  notifyListeners(listeners, undefined);
}

export function releaseSessionControllerClaim(claim: SessionControllerMailboxClaim): void {
  if (claim.released || claim.releaseRequested) {
    return;
  }
  claim.releaseRequested = true;
  const pending = [
    claim.operation ? waitForReplyOperationSourceRelease(claim.operation) : undefined,
    claim.custody.adopting,
    claim.custody.settling,
    ...claim.inputs.flatMap((input) => [
      input.custody.adopting,
      input.custody.settling,
      input.injection?.settled,
    ]),
  ].filter((promise): promise is Promise<unknown> => Boolean(promise));
  const finish = () => {
    claim.released = true;
    if (claim.retryBeforeExecution) {
      claim.pendingReplyTakeovers = undefined;
    } else {
      commitQueuedReplyTakeover(claim);
    }
    const mailbox = claim.mailbox;
    const wasClearing = mailbox.clearing;
    mailbox.clearing = true;
    try {
      for (const input of claim.inputs) {
        const retry =
          (!input.source || !isFollowupRunAborted(input.source)) &&
          input.claim === claim &&
          input.phase === "claimed" &&
          claim.retryBeforeExecution &&
          !input.retirementRequested &&
          !input.abortSignal.aborted &&
          !input.custody.completed;
        if (retry) {
          input.ready = undefined;
          input.task = undefined;
          input.taskTurnKind = undefined;
          input.reject = undefined;
          input.claim = undefined;
          input.phase = "waiting";
          input.putBack = true;
          mailbox.personStreak = claim.personStreakBefore ?? mailbox.personStreak;
        } else {
          if (
            mailbox.replyTakeovers?.size &&
            !claim.operation &&
            !isProgressCardRefreshOnlyClaim(claim) &&
            input.taskTurnKind !== "direct" &&
            (claim.failedBeforeExecution || input.custody.failure !== undefined)
          ) {
            notifyListeners(mailbox.replyTakeovers, undefined);
          }
          retireSessionControllerInput(input);
        }
      }
    } finally {
      mailbox.clearing = wasClearing;
      notifyGatewayWorkMetricsChanged(mailbox.owner.aliases);
      void Promise.allSettled(
        claim.inputs
          .filter((input) => input.claim === claim)
          .map((input) => input.settlement.promise),
      ).then((results) => {
        const failures = results.flatMap((result) =>
          result.status === "rejected" ? [result.reason] : [],
        );
        if (mailbox.claim === claim) {
          mailbox.claim = undefined;
        }
        if (failures.length) {
          claim.settlement.reject(new AggregateError(failures, "Source cleanup failed"));
        } else {
          claim.settlement.resolve();
        }
        mailbox.wake();
      });
      void claim.settlement.promise.catch(() => {});
    }
  };
  if (pending.length) {
    void Promise.allSettled(pending).then(finish);
  } else {
    finish();
  }
}
