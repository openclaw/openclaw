import { isDeepStrictEqual } from "node:util";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { isPendingBackgroundResultMessage } from "../../../../packages/agent-core/src/harness/session/background-result-placement.js";
import type { AgentMessage } from "../../../../packages/agent-core/src/types.js";
import {
  prepareForeignLiveSessionPendingInputEntries,
  readSessionSubmittedInput,
} from "../../../config/sessions/session-accessor.pending-inputs.js";
import type { SessionTranscriptWriteScope } from "../../../config/sessions/session-accessor.sqlite-contract.js";
import type { SessionTranscriptRuntimeTarget } from "../../../config/sessions/session-accessor.types.js";
import { runWithSessionActorStorage } from "../../../config/sessions/session-actor-storage-binding.js";
import { readSessionTranscriptAnchorsAsync } from "../../../config/sessions/session-transcript-anchor-read.js";
import { SessionTranscriptReadFenceError } from "../../../config/sessions/session-transcript-read-fence-error.js";
import { resolveSessionTranscriptReadFence } from "../../../config/sessions/session-transcript-read-fence.js";
import { withSessionTranscriptReadSource } from "../../../config/sessions/session-transcript-read-source.js";
import {
  sameTranscriptEntryAnchor,
  type TranscriptEntryAnchor,
} from "../../../config/sessions/transcript-entry-anchor.js";
import { messagesMatchForIdempotentReplay } from "../../../config/sessions/transcript-message-equality.js";
import { sameSessionTranscriptTargetBinding } from "../../../config/sessions/transcript-target-binding.js";
import {
  captureOwnedTranscriptWriteAssertion,
  getOwnedSessionTranscriptInitialWriter,
  getOwnedSessionTranscriptReader,
  type InitialSessionTranscriptWriter,
  SessionTranscriptWriterClaimReboundError,
  withOwnedSessionTranscriptWriterFence,
} from "../../../config/sessions/transcript-write-context.js";
import {
  isSessionWorkStartInvalidatedError,
  SessionReplayAdmissionConflictError,
  SessionWorkStartChangedError,
} from "../../../config/sessions/work-start-error.js";
import { readOwnNestedToolActivity } from "../../../sessions/nested-tool-activity.js";
import type { PersistedUserTurnMessage } from "../../../sessions/user-turn-input.types.js";
import type { UserTurnTranscriptRecorder } from "../../../sessions/user-turn-transcript.types.js";
import { MODEL_FALLBACK_NOTICE_KIND } from "../../../shared/model-fallback-notice.js";
import {
  isOpenClawDeliveryMirrorAssistantMessage,
  PLUGIN_NOTICE_KIND,
} from "../../../shared/transcript-only-openclaw-assistant.js";
import {
  AGENT_RUN_RESTART_ABORT_ERROR,
  AGENT_RUN_RESTART_ABORT_ERROR_CODE,
} from "../../run-termination.js";
import type { AgentSession } from "../../sessions/index.js";
import { sessionManagerReloadTranscriptCohort } from "../../sessions/session-manager-core.js";
import {
  sessionManagerPrepareCurrentTurnReplay,
  type CurrentTurnReplaySelection,
} from "../../sessions/session-manager-current-turn.js";
import { withSessionManagerMemoryActor } from "../../sessions/session-manager-incognito-scope.js";
import { prepareSessionManagerHydration } from "../../sessions/session-manager-incognito.js";
import type { SessionEntry } from "../../sessions/session-manager-types.js";
import type {
  PreparedSessionTranscriptReload,
  SessionManagerPersistenceTarget,
  SessionManagerTranscriptCohort,
} from "../../sessions/session-manager-view-types.js";
import type { SessionManager } from "../../sessions/session-manager.js";

export type InitialUserTurnReplayPreparation = (
  signal?: AbortSignal,
) => Promise<((onAdmitted: () => void) => Promise<void>) | undefined>;

type CurrentTurnReplayWitness = CurrentTurnReplaySelection & { anchor: TranscriptEntryAnchor };
type InitialPersistedUserTurn = { anchor: TranscriptEntryAnchor | undefined };

/** Keep the admission retry small: it only absorbs concurrent append races. */
const REPLAY_ADMISSION_MAX_ATTEMPTS = 3;
const REPLAY_ADMISSION_RETRY_DELAYS_MS: readonly number[] = [5, 15];

async function waitForReplayAdmissionRetry(
  signal: AbortSignal | undefined,
  delayMs: number,
): Promise<void> {
  signal?.throwIfAborted();
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, delayMs);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason instanceof Error ? signal.reason : new Error("Replay retry aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Reports written by another run into this transcript. They are history for the
 * next model call, but they never advance or close this session's foreground turn.
 * Keep these in sync with the writers in
 * `src/agents/subagents/completion/subagent-completion-admission.store.ts` and
 * `src/agents/tools/sessions-send-tool.delivery.ts`.
 */
const OUT_OF_TURN_TRANSCRIPT_REPORT_CUSTOM_TYPES = new Set([
  "subagent-completion",
  "subagent-completion-notice",
  "sessions-send-child-message",
]);

function isOutOfTurnTranscriptReport(entry: SessionEntry): boolean {
  return (
    entry.type === "custom_message" &&
    OUT_OF_TURN_TRANSCRIPT_REPORT_CUSTOM_TYPES.has(entry.customType)
  );
}

/** Bounded, log-safe facts only: client-provided text never reaches the error verbatim. */
const ADMISSION_IDENTIFIER_PATTERN = /^[A-Za-z0-9._:-]{1,64}$/;

function formatAdmissionIdentifier(value: unknown): string | undefined {
  return typeof value === "string" && ADMISSION_IDENTIFIER_PATTERN.test(value) ? value : undefined;
}

/**
 * Describe the observed entry by type, role, and server-side run id.
 * The client-derived idempotency key is deliberately omitted: it is untrusted
 * free-form text and this message feeds lifecycle presentation and logging.
 */
function describeAdmissionEntry(entry: SessionEntry | undefined): string {
  if (!entry) {
    return "no-current-entry";
  }
  if (entry.type === "custom_message") {
    const details = asOptionalRecord(entry.details);
    const customType = formatAdmissionIdentifier(entry.customType) ?? "custom";
    const runId = formatAdmissionIdentifier(details?.runId);
    return `custom_message:${customType}${runId ? ` runId=${runId}` : ""}`;
  }
  if (entry.type === "message") {
    const message = entry.message;
    const openclaw = asOptionalRecord(Reflect.get(message, "__openclaw"));
    const runId = formatAdmissionIdentifier(openclaw?.runId);
    const role = formatAdmissionIdentifier(message.role) ?? "unknown";
    return `message:${role}${runId ? ` runId=${runId}` : ""}`;
  }
  return entry.type;
}

/**
 * The selected user turn is no longer current; another retry cannot admit it.
 * It stays a `SessionReplayAdmissionConflictError` so terminal handling still
 * delivers the definitive conflict notice, while the subclass only stops the
 * admission retry loop from repeating a decision that cannot change.
 */
class PersistedUserTurnSupersededError extends SessionReplayAdmissionConflictError {
  constructor(message: string) {
    super();
    this.message = message;
  }
}

/** A bounded replay failure names the selected turn, the observed entry, and the leaf. */
function replayAdmissionChangedError(params: {
  sessionManager: SessionManager;
  expected?: { entryId: string; generation: string | null };
  observed?: CurrentTurnReplayWitness | undefined;
  superseded?: boolean;
}): SessionWorkStartChangedError {
  const expected = params.expected
    ? ` expected=${params.expected.entryId}/${params.expected.generation}`
    : "";
  const observed = params.observed
    ? ` observed=${params.observed.anchor.entryId}/${params.observed.anchor.generation}`
    : "";
  const observedEntry = params.observed
    ? params.sessionManager.getEntry(params.observed.anchor.entryId)
    : undefined;
  const observedDescription = observedEntry
    ? ` observedEntry=${describeAdmissionEntry(observedEntry)}`
    : "";
  const leaf = params.sessionManager.getLeafEntry();
  const leafDescription = leaf ? ` leaf=${describeAdmissionEntry(leaf)}` : "";
  const message = `Persisted user turn changed before replay admission. Retry the turn.${expected}${observed}${observedDescription}${leafDescription}`;
  if (params.superseded) {
    return new PersistedUserTurnSupersededError(message);
  }
  // Keep the shared replay-conflict identity so terminal handling reports the conflict notice,
  // while retaining the admission diagnostics that name the selected turn and the leaf.
  const error = new SessionReplayAdmissionConflictError();
  error.message = message;
  return error;
}

function isInterruptedTurnEntry(entry: SessionEntry, runId: string): boolean {
  if (entry.type === "custom_message") {
    return entry.customType === "openclaw:turn-aborted" || isOutOfTurnTranscriptReport(entry);
  }
  if (entry.type !== "message") {
    return false;
  }
  const message = entry.message;
  if (message.role === "custom") {
    return readOwnNestedToolActivity(message)?.details.runId === runId;
  }
  // Context-free command exchanges are visible in history without advancing the foreground turn.
  if (
    (message.role === "user" || message.role === "assistant") &&
    Reflect.get(message, "excludeFromContext") === true &&
    asOptionalRecord(Reflect.get(message, "__openclaw"))?.contextFreeCommand === true
  ) {
    return true;
  }
  const delivery = isOpenClawDeliveryMirrorAssistantMessage(message)
    ? asOptionalRecord(Reflect.get(message, "openclawDeliveryMirror"))
    : undefined;
  // Operational notices do not complete the foreground user turn.
  if (
    isPendingBackgroundResultMessage(message) ||
    delivery?.kind === PLUGIN_NOTICE_KIND ||
    delivery?.kind === MODEL_FALLBACK_NOTICE_KIND
  ) {
    return true;
  }
  if (Reflect.get(message, "__openclaw")?.runId !== runId) {
    return false;
  }
  if (message.role !== "assistant") {
    return message.role === "toolResult";
  }
  if (isOpenClawDeliveryMirrorAssistantMessage(message)) {
    // Only explicit same-run progress can cross this boundary; final or unmarked
    // mirrors still close the turn, even if more tool activity followed them.
    return delivery?.kind === "message-tool-source-reply" && delivery.final === false;
  }
  return (
    message.stopReason === "toolUse" ||
    ((message.stopReason === "aborted" || message.stopReason === "error") &&
      (message.errorCode === AGENT_RUN_RESTART_ABORT_ERROR_CODE ||
        (message.stopReason === "aborted" &&
          message.errorCode === undefined &&
          message.errorMessage === AGENT_RUN_RESTART_ABORT_ERROR &&
          message.content.every((part) => part.type === "text" && part.text === ""))))
  );
}

function selectCurrentUserTurnFromCohort(params: {
  sessionManager: SessionManager;
  message: PersistedUserTurnMessage;
  runId: string;
  prepared: PreparedSessionTranscriptReload;
  assertView: () => void;
  allowInitial: boolean;
  initialWriter: InitialSessionTranscriptWriter | undefined;
}): { current: CurrentTurnReplayWitness | undefined } | undefined {
  const { sessionManager, prepared, assertView } = params;
  assertView();
  const facts = prepared.kind === "bounded" ? prepared.transcript : undefined;
  if (
    !facts ||
    (facts.replayValidated !== "current" &&
      !(
        facts.replayValidated === "initial" &&
        params.allowInitial &&
        !params.initialWriter?.committedFence
      ))
  ) {
    throw new SessionTranscriptWriterClaimReboundError();
  }
  const entryId = sessionManager.resolveCurrentTurnEntryId((entry) =>
    isInterruptedTurnEntry(entry, params.runId),
  );
  const entry = entryId ? sessionManager.getEntry(entryId) : undefined;
  // The hint selects an anchor, never the current turn. Omitted ancestry keeps its fresh fallback.
  if (entryId && !entry) {
    return undefined;
  }
  const matchesUser =
    entry?.type === "message" &&
    entry.message.role === "user" &&
    isDeepStrictEqual(entry.message, params.message);
  const anchor = facts.anchors.find((candidate) => candidate.entryId === entryId);
  if (matchesUser && !anchor) {
    return undefined;
  }
  return {
    current:
      matchesUser && anchor
        ? {
            entryId: anchor.entryId,
            anchor,
            version: prepared.snapshot.version,
            assertCurrent: assertView,
          }
        : undefined,
  };
}

/** The receipt selects a hint; initial replay still consumes freshly hydrated persisted bytes. */
export function prepareInitialPersistedUserTurnCohort(params: {
  target: SessionTranscriptRuntimeTarget;
  message: PersistedUserTurnMessage | undefined;
  recorder: UserTurnTranscriptRecorder | undefined;
  runId: string;
}) {
  const { message, recorder } = params;
  const hint = recorder?.getAdmissionReceipt()?.entryId;
  if (!message?.idempotencyKey || !recorder || !hint) {
    return undefined;
  }
  const scope: SessionTranscriptRuntimeTarget & SessionTranscriptWriteScope =
    withOwnedSessionTranscriptWriterFence(params.target);
  const owner = getOwnedSessionTranscriptReader(scope);
  if (!owner) {
    return undefined;
  }
  const assertOwned = captureOwnedTranscriptWriteAssertion(scope);
  const initialWriter = getOwnedSessionTranscriptInitialWriter({ sessionTarget: scope });
  const allowInitial = Boolean(initialWriter) && !initialWriter?.committedFence;
  const selection: SessionManagerTranscriptCohort["selection"] = {
    sessionKey: scope.sessionKey,
    entryIds: [hint],
    includeMessagePresence: true,
    replayValidation: {
      expectedLifecycleRevision: scope.expectedLifecycleRevision,
      expectedWriterRunId: scope.expectedWriterRunId,
      allowInitial,
      admission: resolveSessionTranscriptReadFence(scope),
    },
  };
  let initial: InitialPersistedUserTurn | undefined;
  return {
    selection,
    consume(
      sessionManager: SessionManager,
      prepared: PreparedSessionTranscriptReload,
      assertView: () => void,
    ) {
      assertOwned();
      owner.assertCurrent();
      const selected = selectCurrentUserTurnFromCohort({
        sessionManager,
        message,
        runId: params.runId,
        prepared,
        assertView,
        allowInitial,
        initialWriter,
      });
      if (selected) {
        if (selected.current) {
          recorder.markRuntimePersisted(message, selected.current.anchor, { appended: false });
        }
        initial = { anchor: selected.current?.anchor };
      }
    },
    readInitial: () => initial,
  };
}

/** Re-adopt the current turn without reopening arbitrary historical keyed users. */
export async function preparePersistedCurrentUserTurn(params: {
  sessionManager: SessionManager;
  message: PersistedUserTurnMessage | undefined;
  recorder: UserTurnTranscriptRecorder | undefined;
  runId: string;
  fallbackReason?: string | null;
  signal?: AbortSignal;
  initial?: InitialPersistedUserTurn;
}): Promise<InitialUserTurnReplayPreparation | "already-delivered" | undefined> {
  const { sessionManager, message, recorder, runId } = params;
  const sessionTarget = sessionManager.getSessionTarget();
  if (!sessionTarget || !message?.idempotencyKey || !recorder) {
    return undefined;
  }
  const scope: typeof sessionTarget & SessionTranscriptWriteScope =
    withOwnedSessionTranscriptWriterFence(sessionTarget);
  const assertOwned = captureOwnedTranscriptWriteAssertion(scope);
  const initialWriter = getOwnedSessionTranscriptInitialWriter({ sessionTarget: scope });
  const reader = prepareSessionManagerHydration(scope, {
    signal: params.signal,
    manager: sessionManager,
  });
  const assertCurrent = () => {
    assertOwned();
    reader.assertCurrent();
  };
  const binding = reader.incognitoBinding;
  const withSource = <T>(
    signal: AbortSignal | undefined,
    operation: (target: typeof scope, assertSource: () => void) => Promise<T>,
  ): Promise<T> => {
    assertCurrent();
    return binding
      ? withSessionManagerMemoryActor(binding, false, async (selected) => {
          if (!selected) {
            throw new Error("Persisted user turn memory session is closed");
          }
          return runWithSessionActorStorage(
            {
              actor: selected.actor,
              authority: selected.authority,
              agentId: selected.database.agentId,
              path: selected.database.path,
            },
            () => operation(scope, assertCurrent),
          );
        })
      : withSessionTranscriptReadSource(
          scope,
          ({ scope: captured, assertCurrent: assertSource }) =>
            operation(
              { ...scope, agentId: captured.agentId, storePath: captured.storePath },
              assertSource,
            ),
          signal,
        );
  };
  const validate = async (
    target: typeof scope,
    assertSource: () => void,
    prepared: CurrentTurnReplaySelection | undefined,
    signal: AbortSignal | undefined,
    consume: (witness: CurrentTurnReplayWitness | undefined) => void,
  ) => {
    signal?.throwIfAborted();
    assertCurrent();
    const allowInitial = !prepared && Boolean(initialWriter) && !initialWriter?.committedFence;
    let accepted = false;
    await readSessionTranscriptAnchorsAsync(
      target,
      {
        entryIds: prepared ? [prepared.entryId] : [],
        replayValidation: {
          expectedLifecycleRevision: scope.expectedLifecycleRevision,
          expectedWriterRunId: scope.expectedWriterRunId,
          allowInitial,
          admission: resolveSessionTranscriptReadFence(target),
        },
        ...(prepared ? { contextValidation: { version: prepared.version } } : {}),
      },
      signal,
      (facts) => {
        assertSource();
        assertCurrent();
        prepared?.assertCurrent();
        if (
          facts.replayValidated !== "current" &&
          !(facts.replayValidated === "initial" && allowInitial && !initialWriter?.committedFence)
        ) {
          throw new SessionTranscriptWriterClaimReboundError();
        }
        if (prepared && !facts.contextValidated) {
          throw replayAdmissionChangedError({
            sessionManager,
            expected: {
              entryId: prepared.entryId,
              generation: prepared.version.generation,
            },
          });
        }
        // Consume under the reader's writer FIFO and native mutation witness.
        const anchor = facts.anchors[0];
        consume(prepared && anchor ? { ...prepared, anchor } : undefined);
        accepted = true;
      },
    );
    assertCurrent();
    if (!accepted) {
      throw replayAdmissionChangedError({
        sessionManager,
        expected: prepared
          ? { entryId: prepared.entryId, generation: prepared.version.generation }
          : undefined,
      });
    }
  };
  const readCurrentTurn = async (
    signal: AbortSignal | undefined,
    consume: (prepared: CurrentTurnReplayWitness | undefined) => void,
    initial?: TranscriptEntryAnchor,
  ) => {
    let selection: { entryId: string; generation: string | null } | undefined = initial;
    let consumed = false;
    const read = (refresh = false) =>
      withSource(signal, async (target, assertSource) => {
        const matchesUser = (entry: SessionEntry | undefined) =>
          entry?.type === "message" &&
          entry.message.role === "user" &&
          isDeepStrictEqual(entry.message, message);
        const select = () =>
          sessionManager[sessionManagerPrepareCurrentTurnReplay](
            (entry) => isInterruptedTurnEntry(entry, runId),
            matchesUser,
            signal,
          );
        let witness: CurrentTurnReplayWitness | undefined;
        const accept = (current: CurrentTurnReplayWitness | undefined) => {
          if (
            selection &&
            (!current ||
              current.anchor.entryId !== selection.entryId ||
              current.anchor.generation !== selection.generation ||
              (initial && !sameTranscriptEntryAnchor(initial, current.anchor)))
          ) {
            throw replayAdmissionChangedError({
              sessionManager,
              expected: selection,
              observed: current,
              superseded: true,
            });
          }
          witness = current;
          consumed = true;
          consume(current);
        };
        if (refresh || getOwnedSessionTranscriptReader(target)) {
          const allowInitial = Boolean(initialWriter) && !initialWriter?.committedFence;
          const hint =
            (refresh ? selection?.entryId : undefined) ??
            sessionManager.resolveCurrentTurnEntryId((entry) =>
              isInterruptedTurnEntry(entry, runId),
            );
          await sessionManager[sessionManagerReloadTranscriptCohort](
            {
              sessionKey: scope.sessionKey,
              entryIds: hint ? [hint] : [],
              replayValidation: {
                expectedLifecycleRevision: scope.expectedLifecycleRevision,
                expectedWriterRunId: scope.expectedWriterRunId,
                allowInitial,
                admission: resolveSessionTranscriptReadFence(target),
              },
            },
            (prepared, assertView) => {
              assertSource();
              assertCurrent();
              const selected = selectCurrentUserTurnFromCohort({
                sessionManager,
                message,
                runId,
                prepared,
                assertView,
                allowInitial,
                initialWriter,
              });
              if (selected) {
                accept(selected.current);
              }
            },
            signal,
          );
          if (consumed) {
            return witness;
          }
        }
        await sessionManager.reloadPersistedTranscriptAsync(signal);
        assertSource();
        assertCurrent();
        const prepared = await select();
        if (prepared) {
          selection ??= { entryId: prepared.entryId, generation: prepared.version.generation };
        }
        await validate(target, assertSource, prepared, signal, accept);
        return witness;
      });
    // A spawn burst can append several out-of-turn rows while admission is being
    // prepared. Retry a bounded number of times with a small jitter-free backoff;
    // the retry reuses the fenced hydration-and-anchor refresh with the pinned
    // selection hint, so a newer user turn or a real rewrite still refuses
    // admission immediately.
    let lastError: unknown;
    for (let attempt = 0; attempt < REPLAY_ADMISSION_MAX_ATTEMPTS; attempt += 1) {
      if (attempt > 0) {
        await waitForReplayAdmissionRetry(
          signal,
          REPLAY_ADMISSION_RETRY_DELAYS_MS[attempt - 1] ?? REPLAY_ADMISSION_RETRY_DELAYS_MS.at(-1)!,
        );
      }
      try {
        return await read(attempt > 0);
      } catch (error) {
        if (
          consumed ||
          error instanceof PersistedUserTurnSupersededError ||
          (!isSessionWorkStartInvalidatedError(error) &&
            !(error instanceof SessionTranscriptReadFenceError))
        ) {
          throw error;
        }
        lastError = error;
      }
    }
    throw lastError;
  };
  const initial = params.initial
    ? params.initial.anchor
    : (
        await readCurrentTurn(params.signal, (prepared) => {
          if (prepared) {
            recorder.markRuntimePersisted(message, prepared.anchor, { appended: false });
          }
        })
      )?.anchor;
  if (!initial) {
    const currentId = sessionManager.resolveCurrentTurnEntryId((entry) =>
      isInterruptedTurnEntry(entry, runId),
    );
    const current = currentId ? sessionManager.getEntry(currentId) : undefined;
    // A retry can retain the keyed current user with a newer prompt projection.
    // The fallback owner may continue its timed-out or output-limited request, not a historical retry.
    if (
      current?.type === "message" &&
      ((current.message.role === "user" &&
        Reflect.get(current.message, "idempotencyKey") === message.idempotencyKey) ||
        (current.message.role === "assistant" &&
          Reflect.get(current.message, "__openclaw")?.runId === runId &&
          (current.message.stopReason === "error" ||
            (params.fallbackReason === "timeout" && current.message.stopReason === "aborted") ||
            (params.fallbackReason === "format" && current.message.stopReason === "length"))))
    ) {
      return undefined;
    }
    // Fresh staged input has no prior commit to acknowledge.
    if (
      recorder.getPendingInputMessage?.() &&
      !recorder.validateCommittedReplay &&
      !recorder.hasPersisted()
    ) {
      return undefined;
    }
    await recorder.validateCommittedReplay?.();
    const submitted = await withSource(params.signal, async (target, assertSource) => {
      const result = await readSessionSubmittedInput(target, message.idempotencyKey!, {
        includeSource: true,
      });
      assertSource();
      assertCurrent();
      return result;
    });
    params.signal?.throwIfAborted();
    // Active-path sequence excludes reset/replaced branches. Matching all persisted
    // input fields preserves content and requester identity, not merely the key.
    return submitted?.messageSeq !== undefined &&
      messagesMatchForIdempotentReplay(submitted.message, message)
      ? "already-delivered"
      : undefined;
  }
  // Hooks and compaction can intervene before the core consumes this turn once.
  let pending = true;
  return async (signal = params.signal) => {
    if (!pending) {
      return undefined;
    }
    const replaySignal =
      signal && params.signal && signal !== params.signal
        ? AbortSignal.any([signal, params.signal])
        : signal;
    replaySignal?.throwIfAborted();
    assertCurrent();
    return async (onAdmitted) => {
      await readCurrentTurn(
        replaySignal,
        () => {
          if (!pending) {
            throw new Error("Persisted user turn replay was already consumed");
          }
          pending = false;
          onAdmitted();
        },
        initial,
      );
    };
  };
}

export function sessionMessagesContainIdempotencyKey(
  messages: AgentMessage[],
  idempotencyKey: string,
): boolean {
  return messages.some(
    (message) => "idempotencyKey" in message && message.idempotencyKey === idempotencyKey,
  );
}

export function reconcilePrePersistedCurrentUserTurn(params: {
  activeSession: { agent: { state: { messages: AgentMessage[] } } };
  currentUserTurnMessage: PersistedUserTurnMessage | undefined;
  durableUserTurnMessage: PersistedUserTurnMessage | undefined;
  userTurnAlreadyPersisted: boolean;
}): boolean {
  const idempotencyKey = params.currentUserTurnMessage?.idempotencyKey;
  if (typeof idempotencyKey !== "string" || idempotencyKey.length === 0) {
    return false;
  }
  // Recorder state is process-local; after restart the durable keyed leaf is the
  // authoritative proof that this exact admitted turn was already persisted.
  const durableTurnMatches = params.durableUserTurnMessage?.idempotencyKey === idempotencyKey;
  if (!params.userTurnAlreadyPersisted && !durableTurnMatches) {
    return false;
  }
  const messages = params.activeSession.agent.state.messages;
  const tail = messages.at(-1);
  const activeTailMatches =
    tail?.role === "user" && "idempotencyKey" in tail && tail.idempotencyKey === idempotencyKey;
  if (activeTailMatches) {
    // BTW snapshots represent prior conversation; keep the current user separate
    // until prompt submission reinjects it with the resolved runtime context.
    params.activeSession.agent.state.messages = messages.slice(0, -1);
  }
  // Excluded turns deliberately lack a model-context copy; writes still validate admission.
  return (
    activeTailMatches ||
    durableTurnMatches ||
    params.currentUserTurnMessage?.excludeFromContext === true
  );
}

type ForeignPendingUserTurns = {
  ownsEntry: (entryId: string) => boolean;
  omitInput: (messages: AgentMessage[]) => AgentMessage[];
};

type ForeignPendingUserTurnSession = {
  agent: { state: { messages: AgentMessage[] } };
  subscribe: AgentSession["subscribe"];
};

function readUserIdempotencyKey(message: AgentMessage): string | undefined {
  return message.role === "user" &&
    "idempotencyKey" in message &&
    typeof message.idempotencyKey === "string"
    ? message.idempotencyKey
    : undefined;
}

/** Resolve physical ownership before append admission, then sample live custody at preparation. */
export async function prepareForeignPendingUserTurns(
  sessionManager: { getSessionTarget: () => SessionManagerPersistenceTarget | undefined },
  signal?: AbortSignal,
): Promise<
  | ((
      activeSession: ForeignPendingUserTurnSession,
      currentUserIdempotencyKey: string | undefined,
    ) => Promise<ForeignPendingUserTurns | undefined>)
  | undefined
> {
  const target = sessionManager.getSessionTarget();
  if (!target) {
    return undefined;
  }
  const assertOwned = captureOwnedTranscriptWriteAssertion(target);
  const assertPrepared = () => {
    signal?.throwIfAborted();
    assertOwned();
    if (!sameSessionTranscriptTargetBinding(target, sessionManager.getSessionTarget())) {
      throw new Error("Session manager target changed during live input preparation");
    }
  };
  assertPrepared();
  const readEntries = await prepareForeignLiveSessionPendingInputEntries(target, signal);
  assertPrepared();
  const entries = new Map<string, string>();
  const adopted = new Set<string>();
  let observing = false;
  return async (activeSession, currentUserIdempotencyKey) => {
    assertPrepared();
    const liveEntries = await readEntries();
    assertPrepared();
    // Preserve the first sample through transcript reload even if a source finishes meanwhile.
    for (const [id, key] of liveEntries) {
      entries.set(id, key);
    }
    if (!entries.size) {
      return undefined;
    }
    if (!observing) {
      observing = true;
      // Steering can accept a sampled input after preparation. Once this attempt
      // commits it, the input is its own and later model calls must keep it.
      activeSession.subscribe((event) => {
        const key =
          event.type === "message_end" ? readUserIdempotencyKey(event.message) : undefined;
        if (key) {
          adopted.add(key);
        }
      });
    }
    const keys = new Set([...entries.values()].filter((key) => key !== currentUserIdempotencyKey));
    const omitInput = (messages: AgentMessage[]) =>
      messages.filter((message) => {
        const key = readUserIdempotencyKey(message);
        return !key || !keys.has(key) || adopted.has(key);
      });
    activeSession.agent.state.messages = omitInput(activeSession.agent.state.messages);
    return { ownsEntry: (entryId) => entries.has(entryId), omitInput };
  };
}
