import { isOperatorAuthorityUnavailable } from "../../infra/operator-authority-error.js";
import { KeyedAsyncQueue } from "../../plugin-sdk/keyed-async-queue.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";

const injectionQueues = resolveGlobalSingleton(
  Symbol.for("openclaw.messageInjectionQueues"),
  () => new WeakMap<object, KeyedAsyncQueue>(),
);

type MessageInjectionAdmission = <T>(consume: () => T) => Promise<T>;
const injectionAdmissions = resolveGlobalSingleton(
  Symbol.for("openclaw.messageInjectionAdmissions"),
  () => new WeakMap<() => Promise<void>, MessageInjectionAdmission>(),
);
const questionAssertionFrame = resolveGlobalSingleton(
  Symbol.for("openclaw.messageInjectionQuestionAssertionFrame"),
  () => ({ active: false }),
);

export function withQuestionInputAssertion(assertCurrent: () => void): void {
  const previous = questionAssertionFrame.active;
  questionAssertionFrame.active = true;
  try {
    assertCurrent();
  } finally {
    questionAssertionFrame.active = previous;
  }
}

export function createLegacyMessageInjectionAuthority(
  assertCurrent: () => void,
  assertQueueCurrent: () => void,
): () => void {
  return createMessageInjectionAuthority(() => {
    assertCurrent();
    if (!questionAssertionFrame.active) {
      assertQueueCurrent();
      assertCurrent();
    }
    return true;
  });
}

export function bindMessageInjectionAdmission(
  prepare: () => Promise<void>,
  admission: MessageInjectionAdmission,
): void {
  injectionAdmissions.set(prepare, admission);
}

export async function withMessageInjectionAdmission<T>(
  prepare: (() => Promise<void>) | undefined,
  consume: () => T,
): Promise<T> {
  let consumed = false;
  const consumeSync = () => {
    const result = consume();
    consumed = true;
    return result;
  };
  const admission = prepare && injectionAdmissions.get(prepare);
  if (!admission) {
    if (prepare) {
      await prepare();
    }
    return consumeSync();
  }
  try {
    return await admission(consumeSync);
  } catch (cause) {
    if (consumed) {
      throw new MessageInjectionAcceptedUnconfirmedError({ cause });
    }
    throw cause;
  }
}

export function enqueueMessageInjection<T>(backend: object, run: () => Promise<T>): Promise<T> {
  let queue = injectionQueues.get(backend);
  if (!queue) {
    queue = new KeyedAsyncQueue();
    injectionQueues.set(backend, queue);
  }
  return queue.enqueue("input", run);
}

export class MessageInjectionAuthorityError extends Error {
  constructor(options?: ErrorOptions) {
    super("The message input is no longer available. Start a new turn to retry.", options);
    this.name = "MessageInjectionAuthorityError";
  }
}

export class MessageInjectionRequesterMismatchError extends Error {
  override name = "MessageInjectionRequesterMismatchError";

  constructor() {
    super("Steering requires the active turn's authenticated requester");
  }
}

export class MessageInjectionPolicyMismatchError extends Error {
  override name = "MessageInjectionPolicyMismatchError";

  constructor(
    readonly reason: "execution-settings-changed" | "tool_authority_mismatch",
    message = "Current caller policy does not match the active execution",
  ) {
    super(message);
  }
}

export type ReplyMessageInjectionReply = { text: string; terminal: boolean };

export type ReplyMessageInjectionOutcome =
  | { status: "indeterminate"; errorMessage: string }
  | { status: "accepted"; reply?: Promise<ReplyMessageInjectionReply> }
  | { status: "failed"; error: Error }
  | {
      status: "rejected";
      reason: ReplyMessageInjectionRejectionReason;
      runtimeReason?: MessageInjectionRuntimeReason;
      errorMessage?: string;
    };

export type ReplyMessageInjectionRejectionReason =
  | "no_active_run"
  | "not_running"
  | "stale_run"
  | "injection_unavailable"
  | "guarded_injection_unsupported"
  | "requester_origin_mismatch"
  | "collaborative_steering_disabled"
  | ReplyBackendQueueMessageMismatch
  | "runtime_rejected";

export type ReplyBackendQueueMessageMismatch =
  | "transcript_commit_wait_unsupported"
  | "input_visibility_mismatch"
  | "tool_authority_mismatch"
  | "audio_input_unsupported"
  | "image_input_unsupported"
  | "source_reply_delivery_mode_mismatch"
  | "reply_expectation_mismatch"
  | "task_suggestion_delivery_mode_mismatch";

export type MessageInjectionRuntimeReason =
  | "transcript_commit_timeout"
  | "tool_boundary_timeout"
  | "session_ended"
  | "session_handoff"
  | "steering_closed"
  | "source_cancelled"
  | "compaction_in_progress"
  | "compaction_state_unavailable"
  | "availability_check_failed"
  | "turn_not_steerable"
  | "injection_unsupported";

export class MessageInjectionTargetUnavailableError extends Error {
  constructor(
    message: string,
    readonly runtimeReason?: MessageInjectionRuntimeReason,
  ) {
    super(message);
    this.name = "MessageInjectionTargetUnavailableError";
  }
}

export class MessageInjectionClosedError extends MessageInjectionTargetUnavailableError {
  constructor() {
    super("active session is finalizing", "steering_closed");
  }
}

export class MessageInjectionWithdrawnError extends MessageInjectionTargetUnavailableError {
  constructor(message: string, runtimeReason?: MessageInjectionRuntimeReason) {
    super(message, runtimeReason);
    this.name = "MessageInjectionWithdrawnError";
  }
}

export class MessageInjectionAcceptedUnconfirmedError extends Error {
  constructor(options?: ErrorOptions) {
    super("Message injection was accepted but its completion is unconfirmed", options);
    this.name = "MessageInjectionAcceptedUnconfirmedError";
  }
}

export function createMessageInjectionAuthority(canInject: () => boolean): () => void {
  let revoked: MessageInjectionAuthorityError | undefined;
  return () => {
    if (!revoked) {
      try {
        if (canInject()) {
          return;
        }
      } catch (cause) {
        if (isOperatorAuthorityUnavailable(cause)) {
          throw cause;
        }
        revoked = new MessageInjectionAuthorityError({ cause });
      }
      revoked ??= new MessageInjectionAuthorityError();
    }
    throw revoked;
  };
}
