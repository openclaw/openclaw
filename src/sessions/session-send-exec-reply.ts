import { createDeferredCore } from "../shared/deferred.js";
import { resolveGlobalMap } from "../shared/global-singleton.js";
import type { InputProvenance } from "./input-provenance.js";

type Target = { agentId: string; sessionKey: string; sessionId: string };

/** Observes one requested run. Only its existing peer reply owner can send the resulting text. */
export function observeSessionSendExecReply(
  target: Target,
  runId: string,
  originalInputId: string,
) {
  // Reconciliation of an already-submitted input must not install a second observer.
  if (pending.has(runId)) return undefined;
  const completion = createDeferredCore<string | undefined>();
  let processId: string | undefined;
  const current = (): boolean => pending.get(runId) === observer;
  const observer = {
    target,
    runId,
    accepted: false,
    observed: false,
    get processId() {
      return processId;
    },
    originalInputId,
    attach(id: string) {
      if (current() && observer.accepted && !processId) {
        processId = id;
        return completion.resolve;
      }
      return undefined;
    },
    take: (): Promise<string | undefined> | undefined =>
      current() && processId ? completion.promise : undefined,
    assertCurrent() {
      if (!current())
        throw new Error("The private background reply no longer belongs to the original request.");
    },
    close() {
      if (current()) pending.delete(runId);
      completion.resolve(undefined);
    },
  };
  pending.set(runId, observer);
  return observer;
}
export type SessionSendExecReply = NonNullable<ReturnType<typeof observeSessionSendExecReply>>;
const pending = resolveGlobalMap<string, SessionSendExecReply>(
  Symbol.for("openclaw.sessionSendExecReplies"),
  (entries) => {
    for (const observer of entries.values()) observer.close();
  },
);

/** Input owners report acceptance, including queued and injected input, not just model execution. */
export function noteSessionSendExecInput(
  target: { agentId?: string; sessionKey: string },
  input?: { idempotencyKey?: string; provenance?: InputProvenance },
) {
  for (const observer of pending.values()) {
    if (
      observer.target.sessionKey !== target.sessionKey ||
      (target.agentId && target.agentId !== observer.target.agentId)
    )
      continue;
    const provenance = input?.provenance;
    if (
      provenance?.kind === "inter_session" &&
      provenance.sourceTool === "sessions_send" &&
      input?.idempotencyKey === observer.originalInputId
    ) {
      observer.accepted = true;
      continue;
    }
    if (!observer.accepted) continue;
    if (
      provenance?.kind === "internal_system" &&
      provenance.sourceTool === "exec" &&
      provenance.runId === observer.runId &&
      observer.processId &&
      (input?.idempotencyKey === `exec:${observer.processId}` ||
        input?.idempotencyKey === `exec-stall:${observer.processId}`)
    )
      continue;
    observer.close();
  }
}
