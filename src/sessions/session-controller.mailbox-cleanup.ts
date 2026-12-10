/** Captured mailbox batch cleanup and summary bookkeeping. */
import type { ChatAbortDiagnosticReason } from "../agents/run-termination.js";
import type { FollowupRun } from "../auto-reply/reply/queue/types.js";
import { defaultRuntime } from "../runtime.js";
import { isCurrentSessionControllerTurnInput } from "./session-controller.context.js";
import type {
  SessionControllerInput,
  SessionControllerMailbox,
} from "./session-controller.contracts.js";
import {
  abortSessionControllerInput,
  markSessionControllerInputRetiring,
  retireSessionControllerInput,
} from "./session-controller.mailbox-source.js";

/** Snapshots aggregate summary sources shared by selection and captured cleanup. */
export function captureSessionControllerMailboxSummarySources(
  mailbox: SessionControllerMailbox,
): FollowupRun[] {
  return [...mailbox.summarySources];
}

/** Removes only authorized captured sources; reentrant successors keep their summaries. */
export function detachSessionControllerSummarySources(
  mailbox: Pick<SessionControllerMailbox, "summarySources" | "droppedCount">,
  selectedSource: (source: FollowupRun) => boolean,
): number {
  const kept = mailbox.summarySources.filter((source) => !selectedSource(source));
  const removed = mailbox.summarySources.length - kept.length;
  mailbox.summarySources = kept;
  mailbox.droppedCount = Math.max(0, mailbox.droppedCount - removed);
  return removed;
}

/**
 * Applies each captured input before proceeding to the next cancellation effect.
 * A clear requested from inside a turn never selects that turn's own input.
 */
export function clearSessionControllerMailbox(
  mailbox: SessionControllerMailbox,
  settleSource: (source: FollowupRun) => void,
  cause: ChatAbortDiagnosticReason,
  capturedInputs?: readonly SessionControllerInput[],
  assertCurrent: () => void = () => {},
): number {
  const reason = Object.assign(new Error("Session mailbox cleared"), { abortCause: cause });
  const inputs = capturedInputs
    ? capturedInputs.filter(
        (input) =>
          input.mailbox === mailbox &&
          mailbox.entries.includes(input) &&
          !input.retirementRequested &&
          input.phase !== "consumed" &&
          !isCurrentSessionControllerTurnInput(input),
      )
    : mailbox.entries.filter((input) => !isCurrentSessionControllerTurnInput(input));
  const selected = new Set(inputs);
  const summarySources = captureSessionControllerMailboxSummarySources(mailbox);
  const sources = new Map(
    [
      ...new Set([
        ...inputs.flatMap((input) => (input.source ? [input.source] : [])),
        ...summarySources.filter(
          (source) =>
            !capturedInputs || (source.controllerInput && selected.has(source.controllerInput)),
        ),
      ]),
    ].map((source) => [source, source.controllerInput]),
  );
  const cleared = capturedInputs ? inputs.length : mailbox.items.length + mailbox.droppedCount;
  const abort = mailbox.abortController;
  const nextAbort = capturedInputs ? undefined : new AbortController();
  const timer = mailbox.timer;
  const droppedCount = mailbox.droppedCount;
  let removedSummaries = 0;
  const wasClearing = mailbox.clearing;
  mailbox.clearing = true;
  const settle = (source: FollowupRun, input: SessionControllerInput | undefined) => {
    if (
      source.controllerInput !== input ||
      (input?.claim && !input.claim.released) ||
      input?.phase === "injecting"
    ) {
      return;
    }
    assertCurrent();
    try {
      settleSource(source);
    } catch (error) {
      defaultRuntime.error?.("mailbox clear custody failed: " + String(error));
    }
  };
  try {
    if (nextAbort) {
      assertCurrent();
      // Reentrant enqueues belong to the next generation; the captured one stays live
      // until this clear has permission to cancel every selected input.
      mailbox.abortController = nextAbort;
    }
    for (const input of inputs) {
      assertCurrent();
      // Detach only this authorized input. A callback can revoke the rest of the capture.
      removedSummaries += detachSessionControllerSummarySources(
        mailbox,
        (source) => source.controllerInput === input,
      );
      for (const [key, record] of mailbox.recentSources) {
        if (
          record.inputInstance === input.instance &&
          !input.custody.adopted &&
          input.phase !== "consumed"
        ) {
          mailbox.recentSources.delete(key);
        }
      }
      if (mailbox.priority === input) {
        mailbox.priority = undefined;
      }
      markSessionControllerInputRetiring(input);
      try {
        if (!input.withdrawalHolds) {
          abortSessionControllerInput(input, reason, assertCurrent);
        }
        for (const [source, capturedInput] of sources) {
          if (capturedInput === input) {
            sources.delete(source);
            settle(source, capturedInput);
          }
        }
      } finally {
        // Cleanup of a committed cancellation keeps its original source custody.
        retireSessionControllerInput(input);
      }
    }
    for (const [source, capturedInput] of sources) {
      if (source.controllerInput !== capturedInput) {
        continue;
      }
      assertCurrent();
      removedSummaries += detachSessionControllerSummarySources(
        mailbox,
        (candidate) => candidate === source,
      );
      settle(source, capturedInput);
    }
    if (nextAbort && mailbox.abortController === nextAbort) {
      assertCurrent();
      mailbox.droppedCount = Math.max(
        0,
        mailbox.droppedCount - Math.max(0, droppedCount - removedSummaries),
      );
      if (
        !mailbox.entries.some(
          (input) => !selected.has(input) && !isCurrentSessionControllerTurnInput(input),
        )
      ) {
        mailbox.dispatch = undefined;
        mailbox.dispatchEnabled = false;
        mailbox.lastRun = undefined;
        mailbox.lastEnqueuedAt = 0;
      }
      clearTimeout(timer);
      if (mailbox.timer === timer) {
        mailbox.timer = undefined;
      }
      abort.abort();
    }
  } finally {
    mailbox.clearing = wasClearing;
    mailbox.wake();
  }
  return cleared;
}
