import { resolveSystemEventQueueKey } from "../infra/system-event-ownership.js";
import { createDeferredCore } from "../shared/deferred.js";
import { resolveGlobalMap } from "../shared/global-singleton.js";
import type { InputProvenance } from "./input-provenance.js";
import { buildRunUserTurnIdempotencyKey } from "./user-turn-transcript.metadata.js";

type Target = { agentId: string; sessionKey: string };
type Input = { idempotencyKey?: string; provenance?: InputProvenance };
const pending = resolveGlobalMap<
  string,
  { target: Target; queueKey: string; input: (input?: Input) => void; close: () => void }
>(Symbol.for("openclaw.sessionSendExecReplies"), (observers) => {
  for (const observer of observers.values()) {
    observer.close();
  }
});

/** Observes one requested run. Only its existing peer reply owner can send the resulting text. */
export function observeSessionSendExecReply({ agentId, sessionKey }: Target, runId: string) {
  if (pending.has(runId)) {
    return undefined;
  }
  const completion = createDeferredCore<string | undefined>();
  const target = { agentId, sessionKey };
  const originalInputId = buildRunUserTurnIdempotencyKey(runId);
  let processId: string | undefined;
  let accepted = false;
  const ownsRun = (key: string | undefined): boolean =>
    key !== undefined && pending.get(key) === observer;
  const close = () => {
    if (ownsRun(runId)) {
      pending.delete(runId);
    }
    completion.resolve(undefined);
  };
  const observer = {
    target,
    queueKey: resolveSystemEventQueueKey(sessionKey, agentId),
    close,
    input(input?: Input) {
      const provenance = input?.provenance;
      if (
        provenance?.kind === "inter_session" &&
        provenance.sourceTool === "sessions_send" &&
        input?.idempotencyKey === originalInputId
      ) {
        accepted = true;
      } else if (
        accepted &&
        !(
          provenance?.kind === "internal_system" &&
          provenance.sourceTool === "exec" &&
          ownsRun(provenance.runId) &&
          processId &&
          (input?.idempotencyKey === `exec:${processId}` ||
            input?.idempotencyKey === `exec-stall:${processId}`)
        )
      ) {
        close();
      }
    },
  };
  pending.set(runId, observer);
  return {
    target,
    ownsRun,
    close,
    observed: false,
    attach(id: string) {
      if (accepted && ownsRun(runId) && !processId) {
        processId = id;
        return completion.resolve;
      }
      return undefined;
    },
    take: () => (ownsRun(runId) && processId ? completion.promise : undefined),
    assertCurrent() {
      if (!ownsRun(runId)) {
        throw new Error("The private background reply no longer belongs to the original request.");
      }
    },
  };
}
export type SessionSendExecReply = NonNullable<ReturnType<typeof observeSessionSendExecReply>>;

/** Input owners report acceptance, including queued and injected input, not just model execution. */
export function noteSessionSendExecInput(
  target: { agentId?: string; sessionKey: string } | { queueKey: string },
  input?: Input,
) {
  for (const observer of pending.values()) {
    if (
      "queueKey" in target
        ? observer.queueKey === target.queueKey
        : observer.target.sessionKey === target.sessionKey &&
          (!target.agentId || observer.target.agentId === target.agentId)
    ) {
      observer.input(input);
    }
  }
}
