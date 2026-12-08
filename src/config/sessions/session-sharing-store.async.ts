import { isDeepStrictEqual } from "node:util";
import {
  collectNestedErrorCandidates,
  extractErrorCode,
} from "@openclaw/normalization-core/error-coercion";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { runtimeProcessEntrypoints } from "../../infra/runtime-process-entrypoints.js";
import { resolveRuntimeWorkerUrl } from "../../infra/runtime-worker-url.js";
import { SqliteWorkerError, type SqliteWorkerCommand } from "../../infra/sqlite-worker-contract.js";
import { observeSqliteWorkerCommittedFacts } from "../../infra/sqlite-worker-operation-admission.js";
import type { RetainedWorkerTransactionAdmission } from "../../infra/sqlite-worker-operation-settlement.js";
import type { SqliteWorkerStore } from "../../infra/sqlite-worker-store.js";
import { emitSessionLifecycleEvent } from "../../sessions/session-lifecycle-events.js";
import { sessionChanges, type SessionRowChange } from "../../sessions/session-row-changes.js";
import { IncognitoSessionMissingError } from "../../state/incognito-session-error.js";
import { resolveOpenClawAgentSqlitePath } from "../../state/openclaw-agent-db.paths.js";
import { captureOpenClawAgentDatabaseExecutionAsync } from "../../state/openclaw-agent-execution.js";
import { openOpenClawAgentSqliteWorkerStore } from "../../state/openclaw-agent-worker-store.js";
import { runOpenClawAgentWriteAdmission } from "../../state/openclaw-agent-write-admission.js";
import { readResidentUserProfileAliases } from "../../state/user-profile-list.js";
import { cloneEnvWithPlatformSemantics } from "../config-env-vars.js";
import { resolveStateDir } from "../state-dir.js";
import type { SessionAccessScope } from "./session-accessor.sqlite-contract.js";
import {
  recordCommittedSessionMetadataPublication,
  retainedSharingReads,
} from "./session-accessor.sqlite-entry-cache-publication-state.js";
import {
  bindPreparedSessionEntryPublication,
  commitSessionSharingFieldChange,
  invalidateSessionEntryCaches,
} from "./session-accessor.sqlite-entry-cache-publication.js";
import { retainSessionEntryWorkerPublication } from "./session-accessor.sqlite-entry-worker-publication.js";
import type { recordSessionParticipant } from "./session-accessor.sqlite-participants.native.js";
import { prepareSessionEntryReplacementDatabase } from "./session-accessor.sqlite-replacement-worker.js";
import {
  prepareSqliteScope,
  resolveSqliteWriteAdmissionScope,
  toDatabaseOptions,
} from "./session-accessor.sqlite-scope.js";
import { publishRetainedSessionEntryPredicate } from "./session-accessor.sqlite-sharing-acquisition.js";
import type { SessionActorMemoryCollaborationCommand } from "./session-actor-memory-collaboration-contract.js";
import { withSessionActorStorage } from "./session-actor-storage-acquisition.js";
import { captureSessionActorStorageOwner } from "./session-actor-storage-binding.js";
import type { SessionCollaborationScope } from "./session-collaboration-scope.js";
import type { SessionEntryMetadataFact } from "./session-entry-metadata-receipt.js";
import type { SessionRecipientAuthority } from "./session-recipient-authority-types.js";
import type {
  addSessionMember,
  removeSessionMember,
  setSessionMemberAccess,
} from "./session-sharing-store.native.js";
import { readSessionCollaborationCandidate } from "./session-sharing-store.receipt.js";
import type {
  MembershipPublication,
  SessionSharingWorkerOperations,
  SessionSharingCommitReceipt,
} from "./session-sharing-store.types.js";

const MEMORY_RECIPIENT_AUTHORITY_REFUSAL =
  "Incognito collaboration command requires its dedicated owner";

function toMemoryCollaborationCommand(
  command: SqliteWorkerCommand<SessionSharingWorkerOperations>,
  scope: SessionCollaborationScope,
): SessionActorMemoryCollaborationCommand {
  if (command.type === "category.prepare" || command.type === "category.apply") {
    throw new Error("Memory categories require the category owner composition");
  }
  if (command.type === "authority.capture" || command.type === "authority.read") {
    // Memory-owned (incognito) sessions have no recipient-authority owner; refuse both.
    throw new Error(MEMORY_RECIPIENT_AUTHORITY_REFUSAL);
  }
  const { scope: _scope, ...input } = command.input;
  const profileAliases =
    command.type === "participant" && command.input.params.identity.type === "profile"
      ? [...readResidentUserProfileAliases(command.input.params.identity.id, { env: scope.env })]
      : undefined;
  return {
    type: `session.collaboration.${command.type}`,
    input: { ...input, ...(profileAliases ? { profileAliases } : {}) },
    // SAFETY: Only the command prefix changes; input and result remain paired by the same suffix.
  } as SessionActorMemoryCollaborationCommand;
}

export async function runSessionCollaborationWrite<
  Key extends keyof SessionSharingWorkerOperations,
  T,
>(
  scope: SessionCollaborationScope,
  command: {
    type: Key;
    input: SessionSharingWorkerOperations[Key]["input"];
  } & SqliteWorkerCommand<SessionSharingWorkerOperations>,
  publish: (
    result: SessionSharingWorkerOperations[Key]["output"],
    location: { agentId: string; storePath: string; sessionKey: string },
    databaseIdentity: string | undefined,
    currentKeys?: ReadonlySet<string>,
  ) => T,
  assertCurrent: () => void = () => undefined,
  prepare?: (
    operation: Pick<SqliteWorkerStore<SessionSharingWorkerOperations>, "execute">,
    scope: SessionAccessScope,
  ) => Promise<void | SessionSharingWorkerOperations[Key]["input"]>,
): Promise<T> {
  const owner = captureSessionActorStorageOwner(scope, { assertCurrent, authorize() {} });
  if (owner) {
    const actorCommand = toMemoryCollaborationCommand(command, scope);
    const result = await withSessionActorStorage(
      scope,
      {
        authority: owner.authority,
        lifetime: {
          assertCurrent: () => owner.authority.assertCurrent(),
          assertReadable: () => owner.authority.assertCurrent(),
        },
      },
      async (memory) => {
        let value: T | undefined;
        const outcome = await memory.actor.storage!.mutate(actorCommand, memory.authority, {
          committed(committedOutcome) {
            value = publish(
              // SAFETY: toMemoryCollaborationCommand preserves this Key's input/result pair.
              committedOutcome.value as SessionSharingWorkerOperations[Key]["output"],
              {
                agentId: memory.agentId,
                storePath: memory.path,
                sessionKey: memory.actor.target.sessionKey,
              },
              undefined,
            );
          },
        });
        if (outcome.kind === "rolled-back" || outcome.failure) {
          const failure = outcome.kind === "rolled-back" ? outcome.error : outcome.failure!;
          const error = new Error(failure.message);
          error.name = failure.name;
          throw error;
        }
        return { value: value! };
      },
    );
    if (!result) {
      throw new IncognitoSessionMissingError();
    }
    return result.value;
  }
  const env = cloneEnvWithPlatformSemantics(scope.env ?? process.env);
  env.OPENCLAW_STATE_DIR = resolveStateDir(env);
  const capturedScope = { ...scope, env };
  const reservationScope = resolveSqliteWriteAdmissionScope(capturedScope);
  const run = async () => {
    const resolved = await prepareSqliteScope(capturedScope);
    const resolvedOptions = toDatabaseOptions(resolved);
    const options = {
      ...resolvedOptions,
      env,
      path: resolveOpenClawAgentSqlitePath({ ...resolvedOptions, env }),
    };
    const location = {
      agentId: resolved.agentId,
      storePath: options.path,
      sessionKey: resolved.sessionKey,
    };
    const execution = await captureOpenClawAgentDatabaseExecutionAsync(options);
    const assertQueuedCurrent = () => {
      execution.assertCurrent();
      assertCurrent();
    };
    const commandScope = {
      agentId: resolved.agentId,
      sessionKey: resolved.sessionKey,
      storePath: options.path,
      env: { OPENCLAW_STATE_DIR: env.OPENCLAW_STATE_DIR },
    };
    const capturedCommand: { type: Key; input: SessionSharingWorkerOperations[Key]["input"] } = {
      type: command.type,
      input: { ...command.input, scope: commandScope },
    };
    try {
      // Register drainable resources only after earlier writers release their FIFO slot.
      return await runOpenClawAgentWriteAdmission(
        options,
        async () => {
          assertQueuedCurrent();
          if (!execution.fileIdentity) {
            await prepareSessionEntryReplacementDatabase(options, assertQueuedCurrent, execution);
          }
          const identity = execution.fileIdentity?.physicalIdentity;
          if (!identity) {
            throw new Error("Session collaboration worker requires a file-backed owner");
          }
          const publication = retainSessionEntryWorkerPublication({
            ...location,
            databaseIdentity: identity,
          });
          // Invitation grants share the membership writer's unknown-outcome latch.
          const authorityCommand: SqliteWorkerCommand<SessionSharingWorkerOperations> = command;
          const sharingAuthorityChanged =
            authorityCommand.type === "add" ||
            authorityCommand.type === "set-access" ||
            authorityCommand.type === "remove" ||
            authorityCommand.type === "owner.assign" ||
            (authorityCommand.type === "involvement" &&
              authorityCommand.input.params.change.kind === "mention" &&
              Boolean(authorityCommand.input.params.change.invitation?.profileIds.length));
          let publicationKeys = [location.sessionKey];
          let mutationDispatched = false;
          let resultReceived = false;
          let receiptFailed = false;
          const publicationState: { result?: { value: T } } = {};
          let activeAdmission: RetainedWorkerTransactionAdmission | undefined;
          let mutationAdmission: typeof activeAdmission;
          let candidate: SessionSharingCommitReceipt | undefined;
          const entryMetadata = new Map<string, SessionEntryMetadataFact>();
          const worker = await openOpenClawAgentSqliteWorkerStore<SessionSharingWorkerOperations>(
            options,
            { execution },
            {
              moduleUrl: resolveRuntimeWorkerUrl(runtimeProcessEntrypoints.sessionSharingStore),
              input: undefined,
              assertAdmission(request) {
                if (mutationDispatched && request.stage === "commit") {
                  if (!isRecord(request.facts)) {
                    throw new SqliteWorkerError(
                      "Session collaboration commit omitted its candidate",
                      "outcome-unknown",
                    );
                  }
                  candidate = structuredClone(
                    readSessionCollaborationCandidate(
                      request.facts.publication,
                      // SAFETY: Serialization and typed preparation preserve the command's input/discriminant pairing.
                      capturedCommand as SqliteWorkerCommand<SessionSharingWorkerOperations>,
                      publicationKeys,
                      identity,
                    ),
                  );
                  for (const metadata of candidate.entryMetadata ?? []) {
                    for (const [key, fact] of metadata.facts) {
                      if (fact.kind === "postimage") {
                        entryMetadata.set(key, fact.value);
                      }
                    }
                  }
                }
                return request;
              },
              onAdmitted(request) {
                if (mutationDispatched && request.stage === "commit") {
                  mutationAdmission = activeAdmission;
                  if (!capturedCommand.type.startsWith("suggestion.")) {
                    const memberships = new Map<string, string>();
                    const participantProjections = new Map<
                      string,
                      | SessionSharingWorkerOperations["participant"]["output"]["participants"]
                      | undefined
                    >();
                    for (const [key, fact] of candidate?.publication.facts ?? []) {
                      if (fact.kind === "postimage") {
                        for (const change of fact.value) {
                          if (change.kind === "member") {
                            memberships.set(key, change.sessionId);
                          }
                        }
                      }
                      if (
                        capturedCommand.type === "participant" &&
                        fact.kind === "postimage" &&
                        fact.value[0]?.kind === "participants" &&
                        fact.value[0].projection
                      ) {
                        participantProjections.set(key, fact.value[0].projection);
                      } else if (
                        capturedCommand.type === "participant" &&
                        fact.kind === "unchanged"
                      ) {
                        participantProjections.set(key, undefined);
                      }
                    }
                    publication.beginChanges(
                      publicationKeys,
                      memberships,
                      publicationKeys,
                      participantProjections,
                      entryMetadata.size > 0
                        ? new Map([...entryMetadata].map(([key, value]) => [key, value.entry]))
                        : undefined,
                      sharingAuthorityChanged,
                      entryMetadata.size > 0
                        ? new Map(
                            [...entryMetadata].flatMap(([key, value]) =>
                              value.fullEntry ? [[key, value.fullEntry] as const] : [],
                            ),
                          )
                        : undefined,
                    );
                  }
                }
              },
              observeAdmission(admission, retained) {
                activeAdmission = retained;
                observeSqliteWorkerCommittedFacts(admission, ({ facts }) => {
                  if (!mutationDispatched || publicationState.result) {
                    return;
                  }
                  try {
                    if (!candidate || !isDeepStrictEqual(facts, candidate)) {
                      throw new SqliteWorkerError(
                        "Session collaboration receipt differs from its admitted candidate",
                        "outcome-unknown",
                      );
                    }
                    const receipt = candidate;
                    const changes = [...receipt.publication.facts].flatMap<SessionRowChange>(
                      ([sessionKey, fact]) =>
                        fact.kind === "postimage"
                          ? fact.value.map((changeFacts) => ({
                              ...location,
                              sessionKey,
                              scope: "session-entry" as const,
                              facts: changeFacts,
                            }))
                          : [{ ...location, sessionKey, facts: { kind: "unchanged" as const } }],
                    );
                    const result =
                      // SAFETY: Candidate validation binds the result to this command; native receipt equality preserves that pairing.
                      receipt.result as SessionSharingWorkerOperations[Key]["output"];
                    publicationState.result = {
                      value: publication.settleChanges(
                        changes,
                        (currentKeys, invalidations, release) => {
                          for (const [sessionKey, fact] of receipt.publication.facts) {
                            if (fact.kind !== "postimage") {
                              continue;
                            }
                            const metadata = entryMetadata.get(sessionKey);
                            if (!currentKeys.has(sessionKey)) {
                              // A later receipt cannot erase a mismatch observed at this commit.
                              if (metadata) {
                                for (const read of retainedSharingReads(identity, sessionKey) ??
                                  []) {
                                  publishRetainedSessionEntryPredicate(read, metadata.entry, true, {
                                    preserveMatchingEntry: true,
                                    fullEntry: metadata.fullEntry,
                                  });
                                }
                              }
                              continue;
                            }
                            for (const change of fact.value) {
                              if (
                                change.kind === "member" ||
                                change.kind === "owner" ||
                                change.kind === "category"
                              ) {
                                commitSessionSharingFieldChange(identity, sessionKey, change);
                              } else {
                                recordCommittedSessionMetadataPublication(
                                  identity,
                                  sessionKey,
                                  change,
                                  metadata?.entry,
                                  metadata?.fullEntry,
                                );
                              }
                              if (
                                change.kind === "owner" ||
                                change.kind === "category" ||
                                change.kind === "unchanged"
                              ) {
                                invalidateSessionEntryCaches(identity);
                              }
                            }
                          }
                          release();
                          const selected = publish(result, location, identity, currentKeys);
                          sessionChanges.emitBatch(invalidations);
                          return selected;
                        },
                      ),
                    };
                  } catch (error) {
                    receiptFailed = true;
                    throw error;
                  }
                });
              },
            },
          );
          try {
            if (prepare) {
              await worker.run(async (operation) => {
                const prepared = await prepare(
                  {
                    async execute(prepareCommand, executeOptions) {
                      const result = await operation.execute(prepareCommand, executeOptions);
                      if (
                        prepareCommand.type === "category.prepare" &&
                        Array.isArray(result) &&
                        result.every((key) => typeof key === "string")
                      ) {
                        publicationKeys = result;
                      }
                      return result;
                    },
                  },
                  commandScope,
                );
                if (prepared) {
                  capturedCommand.input = { ...prepared, scope: commandScope };
                }
                assertQueuedCurrent();
                mutationDispatched = capturedCommand.type !== "category.prepare";
                await operation.execute(capturedCommand);
                resultReceived = true;
              }, assertQueuedCurrent);
            } else {
              assertQueuedCurrent();
              mutationDispatched = capturedCommand.type !== "category.prepare";
              await worker.execute(capturedCommand, assertQueuedCurrent);
              resultReceived = true;
            }
            if (!publicationState.result) {
              throw new SqliteWorkerError(
                "Session collaboration omitted its native commit receipt",
                "outcome-unknown",
              );
            }
            return publicationState.result.value;
          } catch (error) {
            await mutationAdmission?.settled;
            if (publicationState.result) {
              return publicationState.result.value;
            }
            const unknown =
              mutationDispatched &&
              (receiptFailed ||
                resultReceived ||
                collectNestedErrorCandidates(error).some(
                  (errorCandidate) => extractErrorCode(errorCandidate) === "outcome-unknown",
                ));
            if (unknown && !capturedCommand.type.startsWith("suggestion.")) {
              publication.beginChanges(
                publicationKeys,
                undefined,
                undefined,
                undefined,
                undefined,
                sharingAuthorityChanged,
              );
            }
            publication.settle(undefined, unknown);
            throw error;
          } finally {
            publication.settle(undefined, false);
            await worker.close();
          }
        },
        true,
      );
    } finally {
      await execution.release();
    }
  };
  // Join the exact-path FIFO before preparation yields so shutdown drains this write.
  return reservationScope
    ? runOpenClawAgentWriteAdmission(toDatabaseOptions(reservationScope), run, true)
    : run();
}

/** The receipt owner installs retained facts before releasing pending publication. */
export function publishSessionCollaborationChanges(
  changes: readonly SessionRowChange[],
  databaseIdentity?: string,
): void {
  if (databaseIdentity) {
    for (const change of changes) {
      const facts = "facts" in change ? change.facts : undefined;
      bindPreparedSessionEntryPublication(change, {
        kind: "marker",
        sharingChange:
          facts?.kind === "participants" || facts?.kind === "unchanged" ? "unchanged" : "changed",
        databaseIdentity,
      });
    }
  }
  sessionChanges.emitBatch(changes);
}

function publishSessionMembership(
  { facts }: MembershipPublication,
  location: { agentId: string; storePath: string; sessionKey: string },
  databaseIdentity: string | undefined,
) {
  publishSessionCollaborationChanges(
    [facts ? { ...location, facts } : { ...location, factsInvalidated: true }],
    databaseIdentity,
  );
}

export function addSessionMemberInWorker(
  scope: SessionCollaborationScope,
  params: Parameters<typeof addSessionMember>[1],
  assertCurrent?: () => void,
): Promise<ReturnType<typeof addSessionMember>> {
  const capturedParams = structuredClone({ ...params, addedAt: params.addedAt ?? Date.now() });
  return runSessionCollaborationWrite(
    scope,
    { type: "add", input: { scope, params: capturedParams } },
    (result, location, database, currentKeys) => {
      if (result.value.inserted && (!currentKeys || currentKeys.has(location.sessionKey))) {
        publishSessionMembership(result, location, database);
      }
      return result.value;
    },
    assertCurrent,
  );
}

export function setSessionMemberAccessInWorker(
  scope: SessionCollaborationScope,
  params: Parameters<typeof setSessionMemberAccess>[1],
  assertCurrent?: () => void,
): Promise<ReturnType<typeof setSessionMemberAccess>> {
  if (!params.identityId.trim()) {
    return Promise.resolve(undefined);
  }
  const capturedParams = structuredClone(params);
  return runSessionCollaborationWrite(
    scope,
    { type: "set-access", input: { scope, params: capturedParams } },
    (result, location, database, currentKeys) => {
      if (result.value?.changed && (!currentKeys || currentKeys.has(location.sessionKey))) {
        publishSessionMembership(result, location, database);
      }
      return result.value;
    },
    assertCurrent,
  );
}

export function removeSessionMemberInWorker(
  scope: SessionCollaborationScope,
  identityId: string,
  expected?: Parameters<typeof removeSessionMember>[2],
  expectedSessionId?: string,
  assertCurrent?: () => void,
  expectedEntry?: Parameters<typeof removeSessionMember>[4],
  revokedProfileId?: string,
): Promise<ReturnType<typeof removeSessionMember>> {
  if (!identityId.trim()) {
    return Promise.resolve(null);
  }
  const capturedExpected = expected && structuredClone(expected);
  const capturedExpectedEntry = expectedEntry && structuredClone(expectedEntry);
  return runSessionCollaborationWrite(
    scope,
    {
      type: "remove",
      input: {
        scope,
        identityId,
        expected: capturedExpected,
        expectedSessionId,
        expectedEntry: capturedExpectedEntry,
        revokedProfileId,
      },
    },
    (result, location, database, currentKeys) => {
      if (result.value && (!currentKeys || currentKeys.has(location.sessionKey))) {
        publishSessionMembership(result, location, database);
      }
      return result.value;
    },
    assertCurrent,
  );
}

export function recordSessionParticipantInWorker(
  scope: SessionCollaborationScope,
  params: Parameters<typeof recordSessionParticipant>[1],
): Promise<ReturnType<typeof recordSessionParticipant>> {
  if (
    !params.identity.id ||
    (params.identity.type === "agent" && params.identity.id === params.sessionAgentId)
  ) {
    return Promise.resolve(null);
  }
  const capturedParams = structuredClone({
    ...params,
    promptedAt: params.promptedAt ?? Date.now(),
  });
  return runSessionCollaborationWrite(
    scope,
    { type: "participant", input: { scope, params: capturedParams } },
    (result, location, database, currentKeys) => {
      if (
        (result.value === "inserted" || result.value === "updated") &&
        (!currentKeys || currentKeys.has(location.sessionKey))
      ) {
        const change: SessionRowChange = {
          ...location,
          scope: "session-entry",
          facts: result.projectionChanged
            ? { kind: "participants", projection: result.participants }
            : {
                kind: "participants",
                projectionChanged: false,
                records: result.records,
                actorVersion: result.actorVersion,
              },
        };
        // The committed count-only receipt keeps the actor's exact aggregate current.
        publishSessionCollaborationChanges([change], database);
        if (result.projectionChanged) {
          emitSessionLifecycleEvent({
            agentId: location.agentId,
            sessionKey: location.sessionKey,
            reason: "participants",
            scope: "session-entry",
          });
        }
      }
      return result.value;
    },
  );
}

/**
 * The refusal a capture gives a memory-owned (incognito) session, decided by the same owner capture
 * and without capturing: an election whose recipients bind later still needs a requester that has a
 * recipient-authority owner.
 */
export function assertSessionRecipientAuthorityOwner(scope: SessionAccessScope): void {
  if (captureSessionActorStorageOwner(scope, { assertCurrent() {}, authorize() {} })) {
    throw new Error(MEMORY_RECIPIENT_AUTHORITY_REFUSAL);
  }
}

/** Insert-if-absent recipient authority through the canonical agent database writer. */
export async function captureSessionRecipientAuthority(
  scope: SessionAccessScope,
): Promise<SessionRecipientAuthority> {
  return await runSessionCollaborationWrite(
    scope,
    { type: "authority.capture", input: { scope } },
    (authority) => authority,
  );
}
