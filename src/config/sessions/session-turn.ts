import { randomUUID } from "node:crypto";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { getDatabaseEngineInput } from "../../infra/database-engine/context.js";
import { withPostgresWriter } from "../../infra/database-engine/writer-operation.js";
import { observeDiagnosticsTimelinePhases } from "../../infra/diagnostics-timeline.js";
import {
  createSqliteLifecycleAggregateError,
  throwSqliteLifecycleErrors,
} from "../../infra/sqlite-lifecycle-errors.js";
import { retainSqliteWorkerErrorCode } from "../../infra/sqlite-worker-contract.js";
import { captureOpenClawAgentDatabaseExecution } from "../../state/openclaw-agent-execution.js";
import { holdsOpenClawAgentWriteAdmission } from "../../state/openclaw-agent-write-admission.js";
import { captureSessionPendingInputWorkerCustody } from "./session-accessor.sqlite-pending-inputs.js";
import { withSessionEntryWorker } from "./session-accessor.sqlite-replacement-worker.js";
import {
  captureLifecycleDatabaseScope,
  toDatabaseOptions,
  type ResolvedTranscriptScope,
} from "./session-accessor.sqlite-scope.js";
import { sanitizeTranscriptMessageForStorage } from "./session-accessor.sqlite-transcript-store.js";
import { resolveSessionTranscriptRuntimeTarget } from "./session-accessor.transcript-target.js";
import type {
  SessionTranscriptTurnMessageAppend,
  SessionTranscriptTurnWriteContext,
} from "./session-accessor.types.js";
import { sessionActorWriteKeys, transcriptWriteKeys } from "./session-actor-command.js";
import type { SessionActorAuthority } from "./session-actor-contract.js";
import type { SessionActorMemoryTurnReads } from "./session-actor-memory-turn-contract.js";
import {
  runSessionEntryWorkerOperation,
  runWithResolvedSessionWrite,
} from "./session-entry-patch.js";
import { getSessionInputActor, throwSessionInputActorFailure } from "./session-input-actor.js";
import { prepareSessionInputFromReplica } from "./session-input-preparation.js";
import type { SessionPendingInputAuthorityFacts } from "./session-pending-input-authority.js";
import {
  acceptSessionSourceValidation,
  admitPublishedSessionSource,
  prepareSessionSourceAuthority,
  releaseSessionSourceAuthorities,
  type PreparedSessionSourceAuthority,
  type SessionSourceValidation,
} from "./session-source-authority.js";
import { SessionTranscriptColdError } from "./session-transcript-cold-error.js";
import { restoreSessionTurnColdTranscript } from "./session-turn-cold.js";
import {
  acceptSessionTurnFreshAuthority,
  prepareSessionTurnMention,
} from "./session-turn-fresh-authority.js";
import { commitSessionTurnInGroup } from "./session-turn-group.js";
import {
  completeSessionTurnPublication,
  publishCommittedSessionTurn,
} from "./session-turn-publication.js";
import type {
  SessionTurnCommitted,
  SessionTurnPlan,
  SqliteSessionTurnOptions,
  SqliteExpectedSessionTranscriptTurnResult,
} from "./session-turn.types.js";

type TurnResult = SqliteExpectedSessionTranscriptTurnResult | { kind: "restore-cold-transcript" };

function sessionTurnSucceeded(value: SqliteExpectedSessionTranscriptTurnResult) {
  return { ok: true as const, value };
}

export async function appendSessionTurnInWorker(
  requested: ResolvedTranscriptScope,
  requestedOptions: SqliteSessionTurnOptions,
  context: SessionTranscriptTurnWriteContext,
  native: (
    messages: SessionTranscriptTurnMessageAppend[],
  ) => Promise<SqliteExpectedSessionTranscriptTurnResult>,
): Promise<SqliteExpectedSessionTranscriptTurnResult> {
  let options = requestedOptions;
  const scope = captureLifecycleDatabaseScope(requested);
  const database = { ...toDatabaseOptions(scope), path: scope.path };
  const inputActor = await getSessionInputActor(scope, options.resolveRuntimeTarget);
  if (inputActor && inputActor.target.readSource?.path !== database.path) {
    throw new Error("Input actor changed the transcript's physical target");
  }
  const memory = inputActor?.actor.target.database.kind === "memory";
  const execution = inputActor ? undefined : captureOpenClawAgentDatabaseExecution(database);
  const ownerSource = options.ownerSource;
  const custody = captureSessionPendingInputWorkerCustody();
  let custodyRequired = false;
  const freshCommitGuards = new Set<() => void>();
  const mentionCommitGuards: Array<(() => void) | undefined> = [];
  const sources: (PreparedSessionSourceAuthority | undefined)[] = [];
  const committedCompletions: Promise<void>[] = [];
  const assertOwnerCurrent = () =>
    (ownerSource?.assertPreparedCurrent ?? ownerSource?.assertCurrent)?.();
  const assertCurrent = () => {
    execution?.assertCurrent();
    inputActor?.storageAuthority?.assertCurrent();
    options.assertCurrent?.();
    for (const guard of freshCommitGuards) {
      guard();
    }
  };
  const {
    onMessageCommitted: _onMessageCommitted,
    onCommittedSource: _onCommittedSource,
    assertCurrent: _assertCurrent,
    messages,
    config: _config,
    ownerSource: _ownerSource,
    groupCommit,
    ...serializable
  } = options;
  const plan: SessionTurnPlan = {
    agentId: scope.agentId,
    sessionKey: scope.sessionKey,
    options: {
      ...serializable,
      initialSessionEntry: options.initialSessionEntry
        ? structuredClone(options.initialSessionEntry)
        : undefined,
      messages: [],
    },
    ownerSources: ownerSource?.checks.map(({ predicate }) => predicate),
    custody: custody?.facts,
    relocation: custody?.relocation,
  };
  const actor = inputActor?.actor;
  let runtimeTarget: SqliteExpectedSessionTranscriptTurnResult["runtimeTarget"];
  const selectRuntimeTarget = (
    selected: NonNullable<SqliteExpectedSessionTranscriptTurnResult["runtimeTarget"]>,
  ) => {
    if (inputActor && selected.sessionKey !== inputActor.actor.target.sessionKey) {
      throw new Error("Input actor differs from the recorder's admitted target");
    }
    runtimeTarget = selected;
    scope.sessionKey = selected.sessionKey;
    context.sessionKey = selected.sessionKey;
    const selection = {
      resolveRuntimeTarget: undefined,
      selectedSessionId: selected.selectedSessionId,
      selectedLifecycleRevision: selected.selectedLifecycleRevision,
      sessionFile: selected.sessionKey,
    };
    options = { ...options, ...selection };
    plan.sessionKey = selected.sessionKey;
    plan.options = { ...plan.options, ...selection };
  };
  const fixedMessages =
    !actor &&
    !memory &&
    !options.sessionLifecyclePatch &&
    !options.initialSessionEntry &&
    messages.every(
      (message) =>
        !message.shouldAppend &&
        !message.workerPreparation &&
        !message.preparation &&
        !message.prepareMessageAfterIdempotencyCheck &&
        !message.beforeFreshMessageCommit &&
        !message.shouldAppendInTransaction &&
        (!message.predicate || message.predicate.kind === "message-unsaved"),
    );
  const fixedVoiceTranscript = fixedMessages && !custody && Boolean(options.voiceTranscript);
  const prepareColdTranscript =
    !memory &&
    !fixedVoiceTranscript &&
    !messages.some((append) => append.shouldAppend) &&
    ((actor && options.resolveRuntimeTarget) ||
      messages.some(
        (append) =>
          append.workerPreparation ||
          (isRecord(append.message) &&
            append.message.role === "user" &&
            typeof append.message.idempotencyKey === "string"),
      ));
  if (prepareColdTranscript) {
    plan.prepareColdTranscript = true;
  }
  const restoreOnCold =
    fixedMessages && !options.voiceTranscript && !prepareColdTranscript && messages.length > 0;
  if (restoreOnCold) {
    plan.custody = undefined;
    plan.relocation = undefined;
  }
  const groupExecution =
    groupCommit &&
    restoreOnCold &&
    !options.resolveRuntimeTarget &&
    !options.onCommittedSource &&
    !holdsOpenClawAgentWriteAdmission(database)
      ? execution
      : undefined;
  let outcome = await (async () => {
    const resolveTarget = () =>
      withPostgresWriter(() =>
        resolveSessionTranscriptRuntimeTarget({ ...scope, storePath: scope.path }, options.config, {
          keyFormat: options.keyFormat,
        }),
      );
    const restore = async () => {
      if (memory) {
        return undefined;
      }
      if (!actor && options.resolveRuntimeTarget) {
        selectRuntimeTarget(await resolveTarget());
      }
      return restoreSessionTurnColdTranscript(
        scope,
        options,
        () => {
          assertCurrent();
          assertOwnerCurrent();
        },
        plan.options.initialSessionEntry,
        inputActor?.restoreSignal,
      );
    };
    if (!prepareColdTranscript && !restoreOnCold) {
      const rebound = await restore();
      if (rebound) {
        return rebound;
      }
    }
    const operation = {
      database,
      chatKeys:
        !actor &&
        (custody ||
          options.resolveRuntimeTarget ||
          messages.some((append) => append.workerPreparation?.beforeFreshMessageCommit))
          ? undefined
          : sessionActorWriteKeys(scope.sessionKey, plan),
      workspaceEvidence: ownerSource?.workspaceEvidence,
      readCustody: ownerSource?.readCustody,
      retainedExecution: execution,
      agentId: scope.agentId,
      assertCurrent,
      candidateKind: "session-turn",
      onTransactionFacts(this: void, facts) {
        if (isRecord(facts) && facts.kind === "session-turn-owner") {
          if (!ownerSource) {
            throw new Error("Session turn omitted its owner source authority");
          }
          acceptSessionSourceValidation(
            ownerSource,
            // SAFETY: The paired worker compares these predicates in the current transaction.
            facts.sourceValidation as SessionSourceValidation,
          );
          return true;
        }
        if (isRecord(facts) && facts.kind === "session-turn-fresh") {
          acceptSessionTurnFreshAuthority(facts, sources, mentionCommitGuards, freshCommitGuards);
          return true;
        }
        if (
          !isRecord(facts) ||
          (facts.kind !== "session-turn-custody" &&
            !(memory && facts.kind === "session-message" && facts.check === "pending"))
        ) {
          return false;
        }
        if (!custody) {
          throw new Error("Session turn has no pending-input owner");
        }
        // SAFETY: The paired worker captures the row and members in its current transaction.
        custody.assertCurrent(facts.authority as SessionPendingInputAuthorityFacts, assertCurrent);
        custodyRequired = true;
        return true;
      },
      assertCandidate(candidate: Pick<SessionTurnCommitted, "authority">) {
        assertOwnerCurrent();
        if (custodyRequired) {
          custody?.assertCurrent(candidate.authority, assertCurrent);
        }
      },
      async run(prepareTurn, commit) {
        using phase = observeDiagnosticsTimelinePhases("persist.turn.prepare");
        if (fixedVoiceTranscript) {
          plan.options.messages = messages.map(({ config: _messageConfig, ...message }) => ({
            ...message,
            message:
              options.atomicGroup === true
                ? message.message
                : sanitizeTranscriptMessageForStorage(message.message),
          }));
          return commit();
        }
        const prepareOwnedTurn = async () => {
          const prepared = await prepareTurn();
          if (prepared.runtimeTarget) {
            selectRuntimeTarget(prepared.runtimeTarget);
          }
          if (prepared.refusedOwnerSource) {
            ownerSource?.checks[prepared.refusedOwnerSource.index]?.refuse(
              prepared.refusedOwnerSource.facts,
            );
            throw new Error("Session owner source refusal omitted its authority assertion");
          }
          if (ownerSource) {
            acceptSessionSourceValidation(ownerSource, prepared.ownerSourceValidation);
          }
          return prepared;
        };
        if (messages.some((append) => append.shouldAppend)) {
          const selected = await prepareOwnedTurn();
          assertCurrent();
          if (selected.result) {
            return selected.result;
          }
        }
        const accepted: SessionTranscriptTurnMessageAppend[] = [];
        for (const append of messages) {
          if (append.shouldAppend) {
            assertOwnerCurrent();
          }
          if (!append.shouldAppend || (await append.shouldAppend(context))) {
            accepted.push(append);
          }
          assertCurrent();
        }
        plan.options.messages = accepted.map(
          ({
            config: _messageConfig,
            workerPreparation: _preparation,
            preparation: _publicPreparation,
            shouldAppend: _shouldAppend,
            shouldAppendInTransaction: _predicate,
            prepareMessageAfterIdempotencyCheck: _prepare,
            beforeFreshMessageCommit: _guard,
            ...append
          }) => append,
        );
        const needsPreparation =
          actor ||
          accepted.some(
            (append) =>
              append.workerPreparation ||
              (isRecord(append.message) &&
                append.message.role === "user" &&
                typeof append.message.idempotencyKey === "string"),
          );
        const preparation = needsPreparation ? await prepareOwnedTurn() : undefined;
        assertCurrent();
        if (preparation?.result) {
          return preparation.result;
        }
        if (preparation?.coldArchive) {
          return { kind: "restore-cold-transcript" };
        }
        phase.mark("persist.turn.authority");
        for (const [index, append] of accepted.entries()) {
          const hooks = append.workerPreparation;
          const facts = preparation?.messages[index];
          if (!facts?.pending && !facts?.existing && hooks?.beforeFreshMessageCommit) {
            let source = await prepareSessionSourceAuthority(hooks.beforeFreshMessageCommit);
            sources[index] = source;
            const foreign = source.checks.filter(
              (check) => check.predicate.source.path !== database.path,
            );
            if (
              actor &&
              !memory &&
              !source.nativeSource &&
              !source.opaqueCommitGuard &&
              !source.hasOpaqueCheck &&
              foreign.length
            ) {
              const prepared = source;
              source = {
                ...prepared,
                checks: prepared.checks.filter(
                  (check) => check.predicate.source.path === database.path,
                ),
                assertCurrent() {
                  prepared.assertCurrent();
                  for (const check of foreign) {
                    if (!admitPublishedSessionSource(check.predicate)) {
                      throw new Error("Session source publication is unavailable");
                    }
                  }
                },
              };
              source.assertCurrent();
              sources[index] = source;
            }
            if (
              (!actor && source.nativeSource) ||
              (memory && source.hasOpaqueCheck) ||
              source.checks.some((check) => check.predicate.source.path !== database.path)
            ) {
              assertCurrent();
              if (actor) {
                throw new Error(
                  "Incognito turns require source authority prepared for the same actor",
                );
              }
              return native(accepted.map(({ shouldAppend: _shouldAppend, ...message }) => message));
            }
          }
        }
        const saved = accepted.filter((_append, index) => preparation?.messages[index]?.existing);
        if (options.atomicGroup && saved.length > 0 && saved.length < accepted.length) {
          throw new Error("SQLite transcript batch was not wholly inserted or replayed");
        }
        phase.mark("persist.turn.message");
        for (const [index, append] of plan.options.messages.entries()) {
          const hooks = accepted[index]!.workerPreparation;
          const facts = preparation?.messages[index];
          const prepare =
            hooks?.prepareMessageAfterIdempotencyCheckAsync ??
            hooks?.prepareMessageAfterIdempotencyCheck;
          let message = append.message;
          if (!facts?.pending && !facts?.existing && prepare) {
            if (hooks?.prepareMessageAfterIdempotencyCheckAsync) {
              append.preparationVersion = preparation?.version;
            }
            assertOwnerCurrent();
            message = await prepare(message);
            assertCurrent();
          }
          if (!facts?.pending && message !== undefined && hooks?.beforeFreshMessageCommit) {
            append.sources = sources[index]?.checks.map(({ predicate }) => predicate);
            append.freshGuard = true;
          }
          if (!facts?.pending && message !== undefined && options.atomicGroup !== true) {
            message = sanitizeTranscriptMessageForStorage(message);
          }
          const mentionGuard = prepareSessionTurnMention(append, hooks, facts, message);
          if (mentionGuard) {
            mentionCommitGuards[index] = mentionGuard;
          }
          plan.options.messages[index] = {
            ...append,
            message: prepare ? append.message : message,
            ...(prepare && !facts?.pending
              ? {
                  preparedMessage: {
                    prepared: !facts?.existing,
                    message,
                  },
                }
              : {}),
          };
        }
        assertCurrent();
        phase.mark("persist.turn.commit");
        return await commit();
      },
      onAcknowledged(candidate) {
        if (candidate.result.runtimeTarget) {
          selectRuntimeTarget(candidate.result.runtimeTarget);
        }
        publishCommittedSessionTurn(candidate, {
          scope,
          database,
          options,
          custody,
          committedCompletions,
          execution,
          inputActor,
        });
      },
      async onCommitted(candidate, published, identity) {
        return completeSessionTurnPublication(candidate, scope.agentId, identity, published);
      },
    } satisfies Omit<
      Parameters<typeof runSessionEntryWorkerOperation<SessionTurnCommitted, TurnResult>>[0],
      "run"
    > & {
      run(
        prepare: () => Promise<SessionActorMemoryTurnReads["session.turn.prepare"]["output"]>,
        commit: () => Promise<TurnResult>,
      ): Promise<TurnResult>;
    };
    const run = () => {
      if (actor && inputActor) {
        let authorityFailure: unknown;
        const checkAuthority = (check: () => void) => {
          try {
            check();
          } catch (error) {
            authorityFailure = error;
            throw error;
          }
        };
        const authority: SessionActorAuthority = {
          workspaceEvidence: (inputActor.storageAuthority?.workspaceEvidence ?? []).concat(
            ownerSource?.workspaceEvidence ?? [],
          ),
          readCustody: (inputActor.storageAuthority?.readCustody ?? []).concat(
            ownerSource?.readCustody ?? [],
          ),
          assertCurrent: () => checkAuthority(assertCurrent),
          authorize(stage, state, publication) {
            checkAuthority(() => {
              inputActor.storageAuthority?.authorize(stage, state, publication);
              operation.onTransactionFacts(publication);
              if (isRecord(publication) && publication.kind === "session-turn") {
                // SAFETY: The paired actor publishes the transaction's pending-input custody facts.
                operation.assertCandidate(publication as Pick<SessionTurnCommitted, "authority">);
              }
              assertCurrent();
            });
          },
        };
        return operation.run(
          async () => {
            if (memory) {
              const hot = inputActor.snapshot(authority);
              const replicaPreparation = hot && prepareSessionInputFromReplica(plan, hot, scope);
              return (
                replicaPreparation ??
                actor.storage!.read({ type: "session.turn.prepare", input: plan }, authority)
              );
            }
            return withSessionEntryWorker(
              database,
              undefined,
              assertCurrent,
              async (preparedExecution, source) => {
                source.workspaceEvidence = authority.workspaceEvidence;
                source.readCustody = authority.readCustody;
                const prepared = await preparedExecution.runExisting(source, (worker) =>
                  worker.execute({ type: "session.turn.prepare", input: plan }),
                );
                if (!prepared) {
                  throw new Error("Input preparation lost its database");
                }
                return prepared;
              },
              undefined,
              undefined,
              undefined,
              undefined,
              operation.onTransactionFacts,
              undefined,
              undefined,
              "write",
              undefined,
              undefined,
              authority.workspaceEvidence,
              authority.readCustody,
              operation.chatKeys,
            );
          },
          async () => {
            inputActor.assertCurrent();
            let candidate: SessionTurnCommitted | undefined;
            const record = (turn: SessionTurnCommitted | undefined) => {
              if (!turn) {
                throw new Error("Input actor omitted its committed turn");
              }
              candidate = turn;
              operation.onAcknowledged(turn);
            };
            const phase = options.initialSessionEntry ? "acceptInput" : inputActor.phase;
            const command = {
              commandId: randomUUID(),
              phaseId: `${phase}:${options.expectedSessionId}`,
              expectedState: options.expectedSessionState,
              lifecycle: {},
              turn: plan,
            };
            const actorOutcome = await (phase === "acceptInput"
              ? actor.acceptInput(command, authority, {
                  committed: (commit) => record(commit.value.turn),
                })
              : actor.adoptRun(
                  {
                    ...command,
                    sessionId: options.expectedSessionId,
                  },
                  authority,
                  {
                    committed: (commit) => record(commit.value),
                  },
                ));
            if (actorOutcome.kind !== "committed") {
              throwSessionInputActorFailure(actorOutcome, authorityFailure);
            }
            if (actorOutcome.failure && actorOutcome.failure.origin !== "response") {
              throw Object.assign(new Error(actorOutcome.failure.message), {
                name: actorOutcome.failure.name,
              });
            }
            if (!candidate) {
              throw new Error("Input actor omitted its committed receipt");
            }
            return candidate.result;
          },
        );
      }
      const runAlone = (prepared?: true) =>
        runSessionEntryWorkerOperation<SessionTurnCommitted, TurnResult>({
          ...operation,
          run: (worker, commit) => {
            const commitTurn = () =>
              commit(() => worker.execute({ type: "session.turn.commit", input: plan }));
            return prepared
              ? commitTurn()
              : operation.run(
                  () => worker.execute({ type: "session.turn.prepare", input: plan }),
                  commitTurn,
                );
          },
        });
      return groupExecution
        ? operation.run(
            () => Promise.reject(new Error("Grouped session turn requires no preparation")),
            () =>
              commitSessionTurnInGroup<TurnResult>(database, {
                plan,
                execution: groupExecution,
                workspaceEvidence: operation.workspaceEvidence,
                readCustody: operation.readCustody,
                assertCurrent,
                assertOwnerCurrent,
                acceptOwnerValidation(validation) {
                  if (ownerSource) {
                    acceptSessionSourceValidation(ownerSource, validation);
                  }
                },
                publish: (turn) => operation.onAcknowledged(turn),
                runAlone: () => runAlone(true),
              }),
          )
        : runAlone();
    };
    const resolveAndRun = async () => {
      if (actor || !options.resolveRuntimeTarget || !getDatabaseEngineInput("agent")) {
        return run();
      }
      if (
        custody ||
        options.initialSessionEntry ||
        messages.some((append) => append.workerPreparation?.beforeFreshMessageCommit)
      ) {
        return run();
      }
      return runWithResolvedSessionWrite(
        operation,
        transcriptWriteKeys(scope.sessionKey, plan.options.expectedSessionId),
        async () => {
          selectRuntimeTarget(await resolveTarget());
          return sessionActorWriteKeys(scope.sessionKey, plan);
        },
        run,
      );
    };
    for (let restorations = 0; ; restorations++) {
      let result: TurnResult;
      try {
        result = await resolveAndRun();
      } catch (error) {
        if (
          !restoreOnCold ||
          !isRecord(error) ||
          error.name !== "SessionTranscriptColdError" ||
          error.code !== "TRANSCRIPT_COLD"
        ) {
          throw error;
        }
        result = { kind: "restore-cold-transcript" };
      }
      if (!("kind" in result)) {
        return result;
      }
      if (restorations === 2) {
        throw new SessionTranscriptColdError(scope.sessionId);
      }
      const rebound = await restore();
      if (rebound) {
        return rebound;
      }
    }
  })().then(sessionTurnSucceeded, (error: unknown) => ({ ok: false as const, error }));
  using settlementPhase = observeDiagnosticsTimelinePhases("persist.turn.completion");
  const completions = await Promise.allSettled(committedCompletions);
  const completionErrors = completions.flatMap((completion) =>
    completion.status === "rejected" ? [completion.reason] : [],
  );
  if (completionErrors.length) {
    try {
      throwSqliteLifecycleErrors(
        [...(!outcome.ok ? [outcome.error] : []), ...completionErrors],
        "Session turn committed completion failed",
      );
    } catch (error) {
      outcome = { ok: false as const, error };
    }
  }
  try {
    settlementPhase.mark("persist.turn.releaseAuthority");
    try {
      await releaseSessionSourceAuthorities(sources.filter((source) => source !== undefined));
    } finally {
      await execution?.release();
    }
  } catch (error) {
    if (outcome.ok) {
      throw error;
    }
    throw retainSqliteWorkerErrorCode(
      createSqliteLifecycleAggregateError(
        [outcome.error, error],
        "Session turn and executor cleanup failed",
        outcome.error,
      ),
      outcome.error,
    );
  }
  if (!outcome.ok) {
    throw outcome.error;
  }
  return runtimeTarget ? { ...outcome.value, runtimeTarget } : outcome.value;
}
