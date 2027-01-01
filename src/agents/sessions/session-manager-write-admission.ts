import { AsyncLocalStorage } from "node:async_hooks";
import { err, ok } from "@openclaw/normalization-core/result";
import { captureRuntimeConfig } from "../../config/runtime-source-projection.js";
import {
  resolveSqliteReadScope,
  toDatabaseOptions,
} from "../../config/sessions/session-accessor.sqlite-scope.js";
import { isTranscriptMessageAppendCurrentTail } from "../../config/sessions/session-accessor.sqlite-transcript-append-result.js";
import { prepareTranscriptMessageAppendForWorker } from "../../config/sessions/session-accessor.sqlite-transcript-message-append.js";
import type { SessionTranscriptRuntimeTarget } from "../../config/sessions/session-accessor.types.js";
import { transcriptWriteKeys } from "../../config/sessions/session-actor-command.js";
import type { SessionManagerIncognitoDatabase } from "../../config/sessions/session-manager-write-contract.js";
import { resolveUnsuffixedSqliteTargetFromSessionStorePath } from "../../config/sessions/session-sqlite-target-paths.js";
import { captureSessionStoreReadCandidate } from "../../config/sessions/session-store-read-candidates.js";
import { recoverSessionTranscriptProjection } from "../../config/sessions/session-transcript-projection-recovery.js";
import {
  captureSessionTranscriptStorageEnvironment,
  captureSessionTranscriptTargetBinding,
  sameSessionTranscriptTargetBinding,
} from "../../config/sessions/transcript-target-binding.js";
import {
  captureOwnedTranscriptWriteAssertion,
  getOwnedSessionTranscriptActor,
  withOwnedSessionTranscriptWriterFence,
} from "../../config/sessions/transcript-write-context.js";
import type { Message } from "../../llm/types.js";
import { trackAsyncWork } from "../../shared/async-work-scope.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { runInDetachedAsyncContext } from "../../shared/detached-async-context.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import { runQueuedStoreWrite, type StoreWriterQueue } from "../../shared/store-writer-queue.js";
import {
  registerOpenClawAgentDatabaseAsyncResource,
  registerOpenClawAgentDatabaseReadCandidateResource,
} from "../../state/openclaw-agent-db-resources.js";
import type { OpenClawAgentDatabaseOptions } from "../../state/openclaw-agent-db.js";
import { resolveOpenClawAgentSqlitePath } from "../../state/openclaw-agent-db.paths.js";
import type { OpenClawAgentDatabaseExecution } from "../../state/openclaw-agent-execution-contract.js";
import { captureOpenClawAgentDatabaseExecutionAsync } from "../../state/openclaw-agent-execution.js";
import {
  holdsOpenClawAgentWriteAdmission,
  runOpenClawAgentWriteAdmission,
} from "../../state/openclaw-agent-write-admission.js";
import {
  captureOpenClawStateDatabaseReadAdmission,
  registerOpenClawStateDatabaseAsyncResource,
} from "../../state/openclaw-state-db-cache.js";
import { resolveOpenClawStateSqlitePath } from "../../state/openclaw-state-db.paths.js";
import type { BashExecutionMessage, CustomMessage } from "./messages.js";
import type { SessionManagerCore } from "./session-manager-core.js";
import {
  captureSessionManagerIncognitoBinding,
  withSessionManagerMemoryActor,
  withSessionManagerMemoryBinding,
  installSessionManagerIncognitoBinding,
} from "./session-manager-incognito-scope.js";
import { createSessionManagerMemoryDatabase } from "./session-manager-memory.js";
import { SessionTranscriptMessageCommittedError } from "./session-manager-message-error.js";
import type { SessionTranscriptAppendResult } from "./session-manager-message-runtime.js";
import { receiveSessionManagerCommit } from "./session-manager-persistence-error.js";
import type { AppendPersistenceOptions } from "./session-manager-types.js";

const managerWriterQueues = resolveGlobalSingleton(
  Symbol.for("openclaw.sessionManagerDetachedWriterQueues"),
  () => new WeakMap<object, Map<string, StoreWriterQueue>>(),
);

type SessionManagerWriteAssertion = (() => void) & { signal?: AbortSignal };

const managerWriteAssertions = resolveGlobalSingleton(
  Symbol.for("openclaw.sessionManagerWriteAssertions"),
  () => new AsyncLocalStorage<ReadonlyMap<object, SessionManagerWriteAssertion>>(),
);

export function withSessionManagerWriteAssertion<T>(
  manager: Pick<SessionManagerCore, "getSessionTarget">,
  assertCurrent: () => void,
  run: () => T,
  signal?: AbortSignal,
): T {
  const assertions = new Map(managerWriteAssertions.getStore());
  const parent = assertions.get(manager);
  const assertBound: SessionManagerWriteAssertion = () => {
    parent?.();
    assertCurrent();
  };
  assertBound();
  assertBound.signal =
    parent?.signal && signal
      ? AbortSignal.any([parent.signal, signal])
      : (signal ?? parent?.signal);
  assertions.set(manager, assertBound);
  return managerWriteAssertions.run(assertions, run);
}

export function captureSessionManagerWriteAssertion(
  manager: object,
): SessionManagerWriteAssertion | undefined {
  return managerWriteAssertions.getStore()?.get(manager);
}

export type SessionManagerWriteAdmission = {
  database: OpenClawAgentDatabaseExecution | SessionManagerIncognitoDatabase;
  options: OpenClawAgentDatabaseOptions;
  assertCurrent(): void;
};

export function runSessionManagerWrite<T>(
  manager: Pick<SessionManagerCore, "getSessionTarget" | "getSessionId">,
  run: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  const target = manager.getSessionTarget();
  const identity = target && { ...target };
  const sessionId = manager.getSessionId();
  const assertOwner = captureSessionManagerWriteAssertion(manager);
  assertOwner?.();
  const queues = managerWriterQueues.get(manager) ?? new Map<string, StoreWriterQueue>();
  managerWriterQueues.set(manager, queues);
  return trackAsyncWork(() =>
    runQueuedStoreWrite({
      queues,
      signal,
      storePath: "session",
      label: "session manager write admission",
      reentrant: true,
      fn: () => {
        if (
          manager.getSessionId() !== sessionId ||
          !sameSessionTranscriptTargetBinding(identity, manager.getSessionTarget())
        ) {
          throw new Error("Session manager identity changed before transcript write admission");
        }
        assertOwner?.();
        return run();
      },
    }),
  );
}

type SessionManagerOwner = Pick<SessionManagerCore, "getSessionTarget" | "getSessionId">;
type AdmittedWork<T, Admission = SessionManagerWriteAdmission> = (
  admission?: Admission,
) => T | Promise<T>;
type RewriteWork<T> = AdmittedWork<T, Pick<SessionManagerWriteAdmission, "assertCurrent">>;
type WriteScope = "store" | "transcript";
type AfterWrite<T> = (written: T) => T | Promise<T>;

export function withSessionManagerWrite<T>(
  manager: SessionManagerOwner,
  write: AdmittedWork<T>,
  afterWriteAdmission?: AfterWrite<T>,
  scope: WriteScope = "store",
): Promise<T> {
  return trackAsyncWork(() =>
    withSessionManagerAdmission(manager, { write, afterWriteAdmission, scope }),
  );
}

export class TranscriptRewriteReadPending extends Error {
  constructor(
    readonly manager: object,
    readonly reason: "cold" | "projection",
    readonly assertSelection: () => void,
    cause: unknown,
  ) {
    super("Transcript rewrite needs a readable suffix", { cause });
  }
}

export function withSessionManagerRewrite<T>(
  manager: SessionManagerOwner,
  rewrite: RewriteWork<T>,
  owner?: { abortSignal?: AbortSignal; assertActive?: () => void },
): Promise<T> {
  const run = () => trackAsyncWork(() => withSessionManagerAdmission(manager, { rewrite }));
  return owner
    ? withSessionManagerWriteAssertion(
        manager,
        () => {
          owner.abortSignal?.throwIfAborted();
          owner.assertActive?.();
        },
        run,
        owner.abortSignal,
      )
    : run();
}

async function withSessionManagerAdmission<T>(
  manager: SessionManagerOwner,
  work:
    | { write: AdmittedWork<T>; afterWriteAdmission?: AfterWrite<T>; scope: WriteScope }
    | { rewrite: RewriteWork<T> },
): Promise<T> {
  const write = "rewrite" in work ? work.rewrite : work.write;
  const afterWriteAdmission = "write" in work ? work.afterWriteAdmission : undefined;
  const assertOwner = captureSessionManagerWriteAssertion(manager);
  assertOwner?.();
  const signal = "rewrite" in work ? assertOwner?.signal : undefined;
  const runWithManager = (fn: () => Promise<T>) => runSessionManagerWrite(manager, fn, signal);
  const target = manager.getSessionTarget();
  if (!target) {
    return runWithManager(async () => {
      const written = await write();
      return afterWriteAdmission ? afterWriteAdmission(written) : written;
    });
  }
  const identity = { ...target };
  const assertTranscript = captureOwnedTranscriptWriteAssertion(identity);
  const assertCurrent = () => {
    assertOwner?.();
    assertTranscript();
  };
  const incognitoBinding = captureSessionManagerIncognitoBinding(identity, manager);
  const assertManager = () => {
    if (!sameSessionTranscriptTargetBinding(identity, manager.getSessionTarget())) {
      throw new Error("Session manager identity changed before transcript write admission");
    }
    assertCurrent();
  };
  if (incognitoBinding) {
    return trackAsyncWork(() =>
      withSessionManagerMemoryActor(incognitoBinding, true, async (selected) => {
        if (!selected) {
          throw new Error("Session manager lost its memory owner");
        }
        return selected.actor.withPhase(
          "session-manager.write",
          { assertCurrent, authorize() {} },
          async ({ actor }) => {
            const active = { ...selected, actor, storage: actor.storage! };
            const database = createSessionManagerMemoryDatabase(active);
            return runWithManager(async () => {
              const written = await withSessionManagerMemoryBinding(manager, active, async () => {
                assertManager();
                try {
                  return await write({ database, options: active.database, assertCurrent });
                } finally {
                  const next = manager.getSessionTarget();
                  if (next?.sessionKey === identity.sessionKey) {
                    installSessionManagerIncognitoBinding(manager, {
                      ...incognitoBinding,
                      target: next,
                    });
                  }
                }
              });
              return afterWriteAdmission ? afterWriteAdmission(written) : written;
            });
          },
        );
      }),
    );
  }
  const options = {
    ...toDatabaseOptions(resolveSqliteReadScope(identity)),
    admissionScope:
      "write" in work && work.scope === "transcript" && identity.sessionKey
        ? { chatKeys: transcriptWriteKeys(identity.sessionKey, identity.sessionId) }
        : undefined,
  };
  options.env = captureSessionTranscriptStorageEnvironment(options.env ?? process.env);
  options.path = resolveOpenClawAgentSqlitePath(options);
  const captured = captureOpenClawAgentDatabaseExecutionAsync(options).then(
    (database) => ok(database),
    (error: unknown) => err<never, unknown>(error),
  );
  let releasePromise: Promise<void> | undefined;
  const releaseCaptured = () =>
    (releasePromise ??= captured.then((acquired) =>
      acquired.ok ? acquired.value.release() : undefined,
    ));
  try {
    return await runWithManager(async () => {
      const admit = (assertSelection?: () => void) =>
        runOpenClawAgentWriteAdmission(
          options,
          async () => {
            const acquired = await captured;
            if (!acquired.ok) {
              throw acquired.error;
            }
            assertManager();
            assertSelection?.();
            return write({ database: acquired.value, options, assertCurrent });
          },
          true,
          undefined,
          signal,
          "session-manager.write",
        );
      let written: T;
      try {
        let selected: (() => void) | undefined;
        let recovered: Set<"cold" | "projection"> | undefined;
        for (;;) {
          try {
            written = await admit(selected);
            break;
          } catch (error) {
            if (
              !("rewrite" in work) ||
              !(error instanceof TranscriptRewriteReadPending) ||
              error.manager !== manager ||
              holdsOpenClawAgentWriteAdmission(options) ||
              recovered?.has(error.reason)
            ) {
              throw error;
            }
            (recovered ??= new Set()).add(error.reason);
            selected = error.assertSelection;
            const check = () => {
              assertManager();
              error.assertSelection();
            };
            check();
            if (error.reason === "cold") {
              const { restoreSessionColdTranscript } =
                await import("../../config/sessions/session-cold-storage.js");
              await restoreSessionColdTranscript(identity, check, undefined, undefined, signal);
            } else {
              await recoverSessionTranscriptProjection(identity, signal, check);
            }
            check();
          }
        }
      } finally {
        await releaseCaptured();
      }
      return afterWriteAdmission ? afterWriteAdmission(written) : written;
    });
  } finally {
    await releaseCaptured();
  }
}

export function appendSessionTranscriptNote(
  target: SessionTranscriptRuntimeTarget,
  message: CustomMessage,
  options?: Pick<AppendPersistenceOptions, "config">,
): Promise<SessionTranscriptAppendResult<CustomMessage>>;
export function appendSessionTranscriptNote(
  target: SessionTranscriptRuntimeTarget,
  message: Message | CustomMessage | BashExecutionMessage,
  options?: Pick<AppendPersistenceOptions, "config">,
): Promise<SessionTranscriptAppendResult<Message | CustomMessage | BashExecutionMessage>>;
export async function appendSessionTranscriptNote(
  target: SessionTranscriptRuntimeTarget,
  message: Message | CustomMessage | BashExecutionMessage,
  options?: Pick<AppendPersistenceOptions, "config">,
): Promise<SessionTranscriptAppendResult<Message | CustomMessage | BashExecutionMessage>> {
  const captured = withOwnedSessionTranscriptWriterFence(
    captureSessionTranscriptTargetBinding(target),
  );
  const append = {
    cwd: process.cwd(),
    message: structuredClone(message),
    ...(options?.config ? { config: captureRuntimeConfig(options.config) } : {}),
  };
  const actorBinding = getOwnedSessionTranscriptActor(captured);
  if (actorBinding && actorBinding.actor.target.database.kind !== "memory") {
    const { actor: sessionActor } = actorBinding;
    const assertOwned = captureOwnedTranscriptWriteAssertion(captured);
    const assertCurrent = () => {
      assertOwned();
      sessionActor.assertCurrent();
    };
    return trackAsyncWork(() =>
      sessionActor.withPhase(
        "session-manager.append",
        { assertCurrent, authorize: assertCurrent },
        async () => {
          assertCurrent();
          const { appendSessionTranscriptMessage } = await runInDetachedAsyncContext(
            () => import("./session-manager-message-runtime.js"),
          );
          return appendSessionTranscriptMessage({ target: captured, ...append, assertCurrent });
        },
      ),
    );
  }
  if (captureSessionManagerIncognitoBinding(captured)) {
    return await withSessionManagerWrite(
      { getSessionTarget: () => captured, getSessionId: () => captured.sessionId },
      async (admission) => {
        const actor =
          admission && "withMetadata" in admission.database ? admission.database : undefined;
        if (!actor || !admission) {
          throw new Error("Missing memory session write admission");
        }
        const prepared = prepareTranscriptMessageAppendForWorker(append);
        Object.freeze(prepared.persistedMessage);
        const { env: _env, ...scope } = captured;
        const receipt = await receiveSessionManagerCommit(
          "session.transcript.appendMessage",
          async () =>
            (await import("./session-manager-metadata-runtime.js")).withSessionMetadataWorker(
              admission.options,
              actor,
              () => admission.assertCurrent(),
              (worker) =>
                worker.execute({
                  type: "session.transcript.appendMessage",
                  input: {
                    scope: { ...scope, storePath: actor.path },
                    messageJson: prepared.messageJson,
                    cwd: append.cwd,
                  },
                }),
            ),
        );
        const snapshot = receipt.value.snapshot;
        if (!snapshot.ok) {
          throw new Error("Session transcript message was not persisted", {
            cause: snapshot.error,
          });
        }
        const result = snapshot.value.result;
        if (!result) {
          throw new Error("Session transcript message was not persisted");
        }
        try {
          if (receipt.failure) {
            throw receipt.failure;
          }
          admission.assertCurrent();
        } catch (cause) {
          throw new SessionTranscriptMessageCommittedError(
            result.messageId,
            cause,
            captured,
            snapshot.value.after,
            snapshot.value.lifecycleRevision,
          );
        }
        return {
          messageId: result.messageId,
          message: result.message ?? prepared.persistedMessage,
          appended: result.appended,
          currentTail: isTranscriptMessageAppendCurrentTail(snapshot.value),
        };
      },
    );
  }
  const unresolved = resolveUnsuffixedSqliteTargetFromSessionStorePath(captured.storePath);
  const candidate = captureSessionStoreReadCandidate(
    unresolved.path,
    unresolved.agentId || captured.storePath.endsWith(".sqlite") ? undefined : "sibling-family",
  );
  const state = captureOpenClawStateDatabaseReadAdmission(
    resolveOpenClawStateSqlitePath(captured.env),
  );
  const assertOwned = captureOwnedTranscriptWriteAssertion(captured);
  const completion = createDeferredCore();
  let revoked = false;
  const revoke = () => {
    revoked = true;
  };
  const assertCurrent = () => {
    if (revoked) {
      throw new Error("Session transcript append was revoked before completion");
    }
    state.assertCurrent();
    assertOwned();
    if (
      captureSessionStoreReadCandidate(candidate.path, candidate.scope).physicalPath !==
      candidate.physicalPath
    ) {
      throw new Error("Session store alias changed before transcript append completion");
    }
  };
  const input = {
    target: captured,
    candidate,
    admissionScope: captured.sessionKey
      ? { chatKeys: transcriptWriteKeys(captured.sessionKey, captured.sessionId) }
      : undefined,
    ...append,
    assertCurrent,
  };
  const releases: Array<() => void> = [];
  try {
    for (const pathname of new Set([candidate.path, candidate.physicalPath])) {
      const resource = { path: pathname, revoke, close: () => completion.promise };
      releases.push(
        unresolved.agentId
          ? registerOpenClawAgentDatabaseAsyncResource({
              ...resource,
              agentId: unresolved.agentId,
            })
          : registerOpenClawAgentDatabaseReadCandidateResource({
              ...resource,
              scope: candidate.scope,
            }),
      );
    }
    releases.push(
      registerOpenClawStateDatabaseAsyncResource({
        admission: state,
        close: async () => {
          revoke();
          await completion.promise;
        },
      }),
    );
    assertCurrent();
    return await trackAsyncWork(() =>
      runOpenClawAgentWriteAdmission(
        {
          agentId: captured.agentId,
          path: unresolved.path,
          env: captured.env,
          admissionScope: input.admissionScope,
        },
        async () => {
          assertCurrent();
          const { appendSessionTranscriptMessage } = await runInDetachedAsyncContext(
            () => import("./session-manager-message-runtime.js"),
          );
          const committed = await appendSessionTranscriptMessage(input);
          try {
            assertCurrent();
          } catch (error) {
            throw new SessionTranscriptMessageCommittedError(committed.messageId, error, captured);
          }
          return committed;
        },
        true,
        undefined,
        undefined,
        "session-manager.note",
      ),
    );
  } finally {
    completion.resolve();
    for (const unregister of releases.toReversed()) {
      unregister();
    }
  }
}
