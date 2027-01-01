import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { observeHostDataSql } from "../../../test/helpers/sqlite-statement-execution-counter.js";
import { buildAgentRunTerminalOutcome } from "../../agents/agent-run-terminal-outcome.js";
import { createGatewayRequestContext } from "../../gateway/server-request-context.js";
import { makeContextParams } from "../../gateway/server-request-context.test-support.js";
import { resolveSessionMutationAuthorizationAsync as authorizeMutation } from "../../gateway/session-sharing-authorization-async.js";
import {
  roleClient,
  rolePolicyConfig,
  sharingPolicyClient,
} from "../../gateway/session-sharing.test-utils.js";
import { readGatewayLockProcessNamespace } from "../../infra/gateway-lock-payload.js";
import { acquireGatewayStateOwner } from "../../infra/gateway-state-owner.js";
import { withSessionTranscriptWriteLock as withTranscriptLock } from "../../plugin-sdk/session-transcript-runtime.js";
import { controllerSource } from "../../sessions/controller-core.test-support.js";
import {
  captureSessionControllerSettlement,
  captureSessionTarget,
} from "../../sessions/session-controller.lifecycle.js";
import { retireSessionControllerInput } from "../../sessions/session-controller.mailbox.js";
import type { PersistedUserTurnMessage } from "../../sessions/user-turn-input.types.js";
import { settleUserTurnPendingInput } from "../../sessions/user-turn-transcript-processing.js";
import { createUserTurnTranscriptRecorder } from "../../sessions/user-turn-transcript.js";
import type { StoreWriterTiming } from "../../shared/store-writer-queue.js";
import { refreshOpenClawAgentDatabaseSchema } from "../../state/openclaw-agent-db-schema-refresh.js";
import {
  getOpenClawAgentDatabaseValidationForTransfer,
  hasRevokedOpenClawAgentDatabaseValidation,
  invalidateOpenClawAgentDatabaseValidation,
} from "../../state/openclaw-agent-db-validation-cache.js";
import {
  closeOpenClawAgentDatabasesAsync,
  closeOpenClawAgentDatabasesForTest,
  openOpenClawAgentDatabase,
} from "../../state/openclaw-agent-db.js";
import { runOpenClawAgentWorkerWrite } from "../../state/openclaw-agent-write-admission.js";
import { resolveOpenClawStateSqlitePath } from "../../state/openclaw-state-db.paths.js";
import { prepareUserProfileCatalog } from "../../state/user-profile-list.js";
import { setUserProfileRole } from "../../state/user-profile-writes.worker.js";
import { ensureProfileForEmail } from "../../state/user-profiles.js";
import { observeMainThreadFs } from "../../test-utils/main-thread-fs-spies.test-support.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../runtime-snapshot.js";
import {
  appendTranscriptMessage as appendMessage,
  appendTranscriptMessageSync as appendSync,
  loadTranscriptEvents as readTranscript,
  readSessionSubmittedInput,
  upsertSessionEntryCore as upsertEntry,
} from "./session-accessor.js";
import {
  bindSessionPendingInputSources as bindInputs,
  prepareForeignLiveSessionPendingInputEntries,
  listSessionPendingInputs as listInputs,
  stageSessionPendingInput as stageInput,
  type SessionPendingInputReceipt,
} from "./session-accessor.pending-inputs.js";
import { withSqliteSessionPageReclamation } from "./session-accessor.sqlite-page-reclamation.js";
import {
  captureSessionPendingInputWorkerCustody as captureCustody,
  runWithSessionPendingInputWorkerCustody as runWithCustody,
} from "./session-accessor.sqlite-pending-inputs.js";
import { resolveSqliteScope, toDatabaseOptions } from "./session-accessor.sqlite-scope.js";
import { appendExpectedSessionTranscriptTurn as appendTurn } from "./session-accessor.sqlite-transcript-turn.js";
import { captureCommandWorker } from "./session-native-binding.execution.test-support.js";
import { readSessionPendingInputReceiptsInWorker } from "./session-pending-input-receipts.js";
import { addSessionMember, removeSessionMember } from "./session-sharing-store.js";
import { useTempSessionsFixture } from "./test-helpers.js";

function message(runId: string, content: string): PersistedUserTurnMessage {
  return { role: "user", content, timestamp: 100, idempotencyKey: `${runId}:user` };
}
async function finish(receipt: SessionPendingInputReceipt | undefined) {
  receipt?.finish("interrupted", "failed");
  await receipt?.settled?.();
}
function authorizedInput(
  authorization: NonNullable<Awaited<ReturnType<typeof authorizeMutation>>["authorization"]>,
  runId: string,
  content: string,
  assertCurrent = authorization.assertCurrent,
) {
  return {
    runId,
    message: message(runId, content),
    assertCurrent,
    assertAdmittedCurrent: assertCurrent,
    assertFreshInputCurrent: authorization.assertCurrent,
    prepareMessageAfterIdempotencyCheck: (prepared: PersistedUserTurnMessage) => prepared,
    authority: authorization.admittedInputAuthority,
  };
}
async function authorize(
  requestParams: Parameters<typeof authorizeMutation>[0]["requestParams"],
  client: Parameters<typeof authorizeMutation>[0]["client"],
  cfg = rolePolicyConfig(),
) {
  const context = createGatewayRequestContext(makeContextParams());
  context.getRuntimeConfig = () => cfg;
  context.getCommittedRuntimeConfig = () => cfg;
  const result = await authorizeMutation({ client, method: "chat.send", requestParams, context });
  expect(result.error).toBeNull();
  return result.authorization!;
}

describe("accepted input worker custody", () => {
  afterAll(clearRuntimeConfigSnapshot);
  const fixture = useTempSessionsFixture("openclaw-pending-worker-custody-");
  let receipt: SessionPendingInputReceipt | undefined;

  afterEach(async () => {
    await finish(receipt);
    receipt = undefined;
    closeOpenClawAgentDatabasesForTest();
  });

  it("appends, consumes, and finishes worker custody across a state-directory alias", async () => {
    setRuntimeConfigSnapshot({});
    const fixtureRoot = path.resolve(fixture.sessionsDir(), "../../..");
    const gateway = acquireGatewayStateOwner({
      databasePath: resolveOpenClawStateSqlitePath({ OPENCLAW_STATE_DIR: fixtureRoot }),
      payload: {
        pid: process.pid,
        createdAt: new Date().toISOString(),
        configPath: path.join(fixtureRoot, "openclaw.json"),
        role: "gateway",
        processNamespace: readGatewayLockProcessNamespace(),
      },
    });
    try {
      const aliasRoot = path.join(fixtureRoot, "state-alias");
      fs.symlinkSync(fixtureRoot, aliasRoot, process.platform === "win32" ? "junction" : "dir");
      const scope = {
        agentId: "alias-agent",
        env: { OPENCLAW_STATE_DIR: aliasRoot },
        sessionId: "alias-session",
        sessionKey: "agent:alias-agent:pending-inputs",
      };
      await upsertEntry(scope, { sessionId: scope.sessionId, updatedAt: 1 });
      const input = message("worker-alias", "Continue through worker custody");
      receipt = await stageInput(scope, {
        runId: "worker-alias",
        message: input,
        assertCurrent: () => {},
      });
      assert(receipt, "Expected aliased pending input custody");

      const custody = receipt.run(() => captureCustody());
      assert(custody, "Expected captured worker custody");
      const database = openOpenClawAgentDatabase(toDatabaseOptions(resolveSqliteScope(scope)));
      expect(custody.facts.databasePath).toBe(fs.realpathSync(database.path));

      const workerScope = { ...scope, storePath: custody.facts.databasePath };
      let readAlias: Awaited<ReturnType<typeof prepareForeignLiveSessionPendingInputEntries>>;
      let readCanonical: typeof readAlias;
      const filesystem = observeMainThreadFs();
      try {
        const aliasRequest = { ...scope };
        const preparingAlias = prepareForeignLiveSessionPendingInputEntries(aliasRequest);
        aliasRequest.sessionId = "different-session-after-capture";
        readAlias = await preparingAlias;
        readCanonical = await prepareForeignLiveSessionPendingInputEntries(workerScope);
        expect(await readAlias()).toEqual(new Map([[receipt.inputId, input.idempotencyKey]]));
        expect(await readCanonical()).toEqual(await readAlias());
      } finally {
        filesystem[Symbol.dispose]();
      }
      await receipt.run(async () => {
        using ownFilesystem = observeMainThreadFs();
        const readOwn = await prepareForeignLiveSessionPendingInputEntries(scope);
        expect(await readOwn()).toEqual(new Map());
        expect(ownFilesystem.stacks()).toEqual([]);
      });
      expect(filesystem.stacks()).toEqual([]);
      const heldAlias = path.join(fixtureRoot, "held-state-alias");
      const replacementRoot = path.join(fixtureRoot, "replacement-state");
      await fs.promises.mkdir(replacementRoot);
      await fs.promises.rename(aliasRoot, heldAlias);
      try {
        await fs.promises.symlink(
          replacementRoot,
          aliasRoot,
          process.platform === "win32" ? "junction" : "dir",
        );
        expect(() => receipt!.run(() => {})).toThrow(
          "Session database target changed outside captured discovery custody",
        );
        expect(await readCanonical()).toEqual(new Map());
      } finally {
        await fs.promises.rm(aliasRoot, { force: true });
        await fs.promises.rename(heldAlias, aliasRoot);
      }
      expect(await readCanonical()).toEqual(new Map([[receipt.inputId, input.idempotencyKey]]));

      const result = runWithCustody(custody.facts, custody.relocation, custody.assertCurrent, () =>
        appendSync(workerScope, { message: receipt!.message }),
      );
      expect(result.value).toMatchObject({ ok: true, value: { appended: true } });
      custody.publish(result.receipt);
      expect(await readAlias()).toEqual(new Map([[receipt.inputId, input.idempotencyKey]]));

      const physicalPath = custody.facts.databasePath;
      const retainedPath = `${physicalPath}.retained`;
      const readerRoot = path.join(fixtureRoot, "replacement-reader");
      const originalIdentity = await fs.promises.stat(physicalPath, { bigint: true });
      await fs.promises.rename(physicalPath, retainedPath);
      try {
        await fs.promises.copyFile(retainedPath, physicalPath);
        expect((await fs.promises.stat(physicalPath, { bigint: true })).ino).not.toBe(
          originalIdentity.ino,
        );
        await fs.promises.symlink(
          fixtureRoot,
          readerRoot,
          process.platform === "win32" ? "junction" : "dir",
        );
        const readReplacement = await prepareForeignLiveSessionPendingInputEntries({
          ...workerScope,
          storePath: path.join(
            readerRoot,
            "agents",
            scope.agentId,
            "agent",
            "openclaw-agent.sqlite",
          ),
        });
        expect(() => receipt!.run(() => {})).toThrow(
          "SQLite database file identity changed before existing-only open",
        );
        expect(await readReplacement()).toEqual(new Map());
      } finally {
        await fs.promises.rm(readerRoot, { force: true });
        await fs.promises.rm(physicalPath, { force: true });
        await fs.promises.rename(retainedPath, physicalPath);
      }
      expect((await fs.promises.stat(physicalPath, { bigint: true })).ino).toBe(
        originalIdentity.ino,
      );

      receipt.finish("cancelled", "failed");
      expect(await readAlias()).toEqual(new Map());
      await receipt.settled?.();
      receipt = undefined;

      expect(await readTranscript(scope)).toContainEqual(
        expect.objectContaining({ message: expect.objectContaining({ content: input.content }) }),
      );
      expect(await listInputs(scope)).toMatchObject({ items: [], total: 0 });
    } finally {
      try {
        await finish(receipt);
        receipt = undefined;
      } finally {
        try {
          await closeOpenClawAgentDatabasesAsync();
        } finally {
          gateway.release();
        }
      }
    }
  });

  it("appends and finishes pending input through the memory session actor", async () => {
    await withOpenClawTestState(
      { scenario: "minimal", prepareProfileCatalog: true },
      async ({ env }) => {
        const scope = {
          agentId: "incognito-agent",
          env,
          sessionId: "incognito-session",
          sessionKey: "agent:incognito-agent:dashboard:incognito-pending-input",
        };
        await upsertEntry(scope, { incognito: true, sessionId: scope.sessionId, updatedAt: 1 });
        const cfg = { ...rolePolicyConfig(), agents: { entries: { "incognito-agent": {} } } };
        const client = roleClient("view", "incognito-custody");
        using _ = { [Symbol.dispose]: (await prepareUserProfileCatalog({ env })).release };
        client.connect.scopes = ["operator.admin"];
        const authorization = await authorize(scope, client, cfg);
        const input = authorizedInput(authorization, "incognito-memory", "Continue in memory");
        try {
          receipt = await stageInput(scope, input);
          const admitted = receipt;
          assert(admitted?.runAsync, "Expected incognito pending input custody");
          const readForeign = await prepareForeignLiveSessionPendingInputEntries(scope);
          expect(await readForeign()).toEqual(
            new Map([[admitted.inputId, input.message.idempotencyKey]]),
          );
          await upsertEntry(scope, { sessionId: scope.sessionId, updatedAt: 2 });
          let effects = 0;
          await expect(
            admitted.runAsync(() => {
              effects++;
              return appendMessage(scope, { message: admitted.message });
            }),
          ).resolves.toMatchObject({ appended: true });
          expect(await readForeign()).toEqual(
            new Map([[admitted.inputId, input.message.idempotencyKey]]),
          );
          client.connect.scopes = ["operator.read", "operator.write"];
          await expect(
            admitted.runAsync(() => {
              effects++;
            }),
          ).rejects.toThrow("was not found");
          expect(effects).toBe(1);
          expect(await readForeign()).toEqual(
            new Map([[admitted.inputId, input.message.idempotencyKey]]),
          );
          admitted.finish("cancelled", "failed");
          expect(await readForeign()).toEqual(new Map());
          await admitted.settled?.();
          receipt = undefined;

          expect(await readTranscript(scope)).toContainEqual(
            expect.objectContaining({
              message: expect.objectContaining({ content: input.message.content }),
            }),
          );
          expect(await listInputs(scope)).toMatchObject({ items: [], total: 0 });
        } finally {
          await finish(receipt);
          receipt = undefined;
        }
      },
    );
  });
});

it("refreshes every collected source after a non-revoking profile change", async () => {
  await withOpenClawTestState({ scenario: "minimal", prepareProfileCatalog: true }, async () => {
    const cfg = rolePolicyConfig();
    setRuntimeConfigSnapshot(cfg);
    const scope = {
      agentId: "main",
      sessionKey: "agent:main:collected-custody",
      sessionId: "collected-session",
    };
    const first = ensureProfileForEmail("collected-first@example.test");
    const second = ensureProfileForEmail("collected-second@example.test");
    await upsertEntry(scope, {
      sessionId: scope.sessionId,
      updatedAt: 1,
      visibility: "read-only",
      createdActor: { type: "human", source: "profile", id: "another-profile" },
    });
    const receipts: SessionPendingInputReceipt[] = [];
    try {
      for (const [index, profile] of [first, second].entries()) {
        setUserProfileRole(profile.id, "view");
        await addSessionMember(scope, { identityId: profile.id, addedBy: "another-profile" });
        const authorization = await authorize(
          scope,
          sharingPolicyClient({ user: profile.id }),
          cfg,
        );
        const receipt = await stageInput(
          scope,
          authorizedInput(authorization, `collected-${index}`, `Source ${index}`),
        );
        assert(receipt, "Expected accepted collected source");
        receipts.push(receipt);
      }
      setUserProfileRole(second.id, "write");
      const collected = bindInputs(receipts, message("collected", "Collected sources"));
      assert(collected?.runAsync, "Expected collected input authority");
      let executed = 0;
      await collected.runAsync(() => executed++);
      expect(executed).toBe(1);
      setUserProfileRole(second.id, "view");
      await removeSessionMember(scope, second.id);
      await expect(
        collected.runAsync(() => {
          executed++;
        }),
      ).rejects.toThrow("session is read-only");
      expect(executed).toBe(1);
    } finally {
      for (const receipt of receipts) {
        receipt.finish("interrupted", "failed");
      }
      await Promise.all(
        receipts.flatMap((receipt) => (receipt.settled ? [receipt.settled()] : [])),
      );
    }
  });
});

it.each(["turn", "locked"] as const)(
  "keeps staged input and %s persistence under fresh authority without caller session SQL",
  async (writer) => {
    await withOpenClawTestState({ scenario: "minimal", prepareProfileCatalog: true }, async () => {
      const cfg = rolePolicyConfig();
      setRuntimeConfigSnapshot(cfg);
      const client = roleClient("view", "custody-member");
      const profileId = client.authenticatedUserProfile!.profileId;
      const scope = {
        agentId: "main",
        sessionKey: "agent:main:prepared-custody",
        sessionId: "custody-session",
      };
      await upsertEntry(scope, {
        sessionId: scope.sessionId,
        updatedAt: 1,
        visibility: "read-only",
        createdActor: { type: "human", source: "profile", id: "another-profile" },
      });
      await addSessionMember(scope, { identityId: profileId, addedBy: "another-profile" });
      const authorization = await authorize(scope, client, cfg);
      const queries: string[] = [];
      const assertCurrent = () => {
        const host = observeHostDataSql();
        try {
          authorization.assertCurrent();
        } finally {
          queries.push(...host.queries);
          host.restore();
        }
      };
      let admitted: SessionPendingInputReceipt | undefined;
      let unsettled: SessionPendingInputReceipt | undefined;
      try {
        using authorityReads = vi.spyOn(authorization.admittedInputAuthority!, "withCurrent");
        setUserProfileRole(profileId, "suggest");
        admitted = await stageInput(
          scope,
          authorizedInput(authorization, "prepared-custody", "Continue", assertCurrent),
        );
        expect(admitted?.state).toBe("queued");
        expect(authorityReads).toHaveBeenCalledTimes(1);
        setUserProfileRole(profileId, "view");
        unsettled = await stageInput(scope, {
          runId: "pending-settlement",
          message: { ...admitted!.message, idempotencyKey: "pending-settlement:user" },
          assertCurrent,
          assertAdmittedCurrent: assertCurrent,
          authority: authorization.admittedInputAuthority,
        });
        assert(unsettled, "Expected accepted settlement custody");
        const run = <T>(operation: () => T) =>
          admitted!.runAsync ? admitted!.runAsync(operation) : admitted!.run(operation);
        const timing: StoreWriterTiming = {};
        await run(() => runOpenClawAgentWorkerWrite(scope, async () => {}, timing));
        expect(timing.reentrant).toBe(false);
        expect(
          await run(() =>
            writer === "turn"
              ? appendTurn(scope, {
                  expectedSessionId: scope.sessionId,
                  sessionFile: "synthetic-custody-session.jsonl",
                  messages: [{ message: admitted!.message }],
                })
              : withTranscriptLock(scope, (locked) =>
                  locked.appendMessage({
                    message: {
                      ...admitted!.message,
                      custom: {
                        toJSON() {
                          throw new Error("Accepted custody must not serialize supplied input");
                        },
                      },
                    },
                  }),
                ).then((result) => ({ appendedMessages: [result] })),
          ),
        ).toMatchObject({ appendedMessages: [{ appended: true, message: admitted!.message }] });
        expect(
          writer === "turn"
            ? queries
            : queries.filter((query) => /\b(?:session_nodes|session_members)\b/.test(query)),
        ).toEqual([]);
        await removeSessionMember(scope, profileId);
        let dispatched = false;
        await expect(
          Promise.resolve().then(() =>
            run(() => {
              dispatched = true;
            }),
          ),
        ).rejects.toThrow();
        expect(dispatched).toBe(false);
        const database = openOpenClawAgentDatabase(scope);
        const original = database.db
          .prepare("SELECT entry_json, entry_valid FROM session_nodes WHERE session_key = ?")
          .get(scope.sessionKey);
        assert(
          typeof original?.entry_json === "string" && typeof original.entry_valid === "number",
          "Expected the synthetic canonical session row",
        );
        const update = database.db.prepare(
          "UPDATE session_nodes SET entry_json = ?, entry_valid = ? WHERE session_key = ?",
        );
        try {
          update.run("{", 1, scope.sessionKey);
          unsettled.finish("interrupted", "failed");
          await unsettled.settled?.();
          expect(
            database.db
              .prepare("SELECT state FROM session_pending_inputs WHERE input_id = ?")
              .get(unsettled.inputId)?.state,
          ).toBe("interrupted");
        } finally {
          update.run(original.entry_json, original.entry_valid, scope.sessionKey);
        }
      } finally {
        await finish(unsettled);
        await finish(admitted);
      }
    });
  },
);

describe("queued inputs across maintenance on the same database", () => {
  const scope = {
    agentId: "main",
    sessionKey: "agent:main:queued-validation",
    sessionId: "queued-validation",
  };
  async function withQueuedInput(
    run: (input: SessionPendingInputReceipt, renew: () => void) => Promise<void>,
  ) {
    await withOpenClawTestState({ scenario: "minimal" }, async () => {
      setRuntimeConfigSnapshot({});
      await upsertEntry(scope, { sessionId: scope.sessionId, updatedAt: 1 });
      const database = openOpenClawAgentDatabase(toDatabaseOptions(resolveSqliteScope(scope)));
      const receipt = await stageInput(scope, {
        runId: "waiting",
        message: message("waiting", "Queued"),
        assertCurrent() {},
      });
      assert(receipt);
      try {
        await run(receipt, () => {
          invalidateOpenClawAgentDatabaseValidation(database.path, "a maintenance write");
          refreshOpenClawAgentDatabaseSchema(database, () => {});
        });
      } finally {
        receipt.relinquish();
        await receipt.settled?.();
      }
    });
  }

  afterEach(() => vi.restoreAllMocks());

  async function loseWorker() {
    const database = openOpenClawAgentDatabase(toDatabaseOptions(resolveSqliteScope(scope)));
    const initial = getOpenClawAgentDatabaseValidationForTransfer(database);
    assert(initial);
    const terminate = captureCommandWorker("session.archivePruning.reclaimPages");
    await withSqliteSessionPageReclamation(
      { agentId: scope.agentId, path: database.path },
      async (reclaim) => {
        await reclaim(8);
      },
    );
    expect(hasRevokedOpenClawAgentDatabaseValidation(database.path, initial)).toBe(false);
    await terminate();
    expect(hasRevokedOpenClawAgentDatabaseValidation(database.path, initial)).toBe(true);
    expect(getOpenClawAgentDatabaseValidationForTransfer(database)).toBeUndefined();
  }

  it.each([
    { reason: "completed", exit: false },
    { reason: "cancelled", exit: false },
    { reason: "completed", exit: true },
    { reason: "cancelled", exit: true },
  ] as const)(
    "keeps a $reason helper request terminal on same-ID retry (worker exit: $exit)",
    async ({ reason, exit }) => {
      await withOpenClawTestState({ scenario: "minimal" }, async () => {
        setRuntimeConfigSnapshot({});
        await upsertEntry(scope, { sessionId: scope.sessionId, updatedAt: 1 });
        const database = openOpenClawAgentDatabase(toDatabaseOptions(resolveSqliteScope(scope)));
        const runId = "announce:queued-child";
        const request = {
          runId,
          trackCompletion: true,
          retryCancelled: true,
          assertCurrent() {},
          message: {
            ...message(runId, "Helper finished"),
            display: false as const,
            provenance: {
              kind: "inter_session" as const,
              sourceTool: "subagent_announce",
              sourceSessionKey: "agent:main:subagent:queued",
            },
          },
        };
        const receipt = await stageInput(scope, request);
        assert(receipt?.runAsync && receipt.completeAsync);
        try {
          await receipt.runAsync(() => appendMessage(scope, { message: receipt.message }));
          expect(receipt.state).toBe("consumed");
          if (exit) {
            await loseWorker();
          } else {
            invalidateOpenClawAgentDatabaseValidation(database.path, "a maintenance write");
            refreshOpenClawAgentDatabaseSchema(database, () => {});
          }
          const outcome = buildAgentRunTerminalOutcome(
            reason === "cancelled" ? { status: "error", stopReason: "rpc" } : { status: "ok" },
          );
          expect(await receipt.completeAsync(outcome)).toEqual(outcome);
        } finally {
          receipt.release();
          await receipt.settled?.();
        }
        const replay = await stageInput(scope, request);
        expect(replay?.completion?.reason).toBe(reason);
        expect((await listInputs(scope)).items).toEqual([]);
      });
    },
  );

  it.each([false, true])(
    "checks shared steering completion after worker exit (revoked: %s)",
    async (revoked) => {
      await withOpenClawTestState(
        { scenario: "minimal", prepareProfileCatalog: true },
        async () => {
          const cfg = rolePolicyConfig();
          setRuntimeConfigSnapshot(cfg);
          const client = roleClient("view", "steer-member");
          const profileId = client.authenticatedUserProfile!.profileId;
          await upsertEntry(scope, {
            sessionId: scope.sessionId,
            updatedAt: 1,
            visibility: "read-only",
            createdActor: { type: "human", source: "profile", id: "another-profile" },
          });
          await addSessionMember(scope, { identityId: profileId, addedBy: "another-profile" });
          const authorization = await authorize(scope, client, cfg);
          const request = {
            ...authorizedInput(authorization, "steer-input", "Continue"),
            trackCompletion: true,
          };
          const receipt = await stageInput(scope, request);
          assert(receipt?.runAsync && receipt.completeAsync);
          const outcome = {
            status: "ok",
            reason: "completed",
            activeSteer: { runId: "active-run", status: "accepted" },
          } as const;
          try {
            await receipt.runAsync(() => appendMessage(scope, { message: receipt.message }));
            expect(receipt.state).toBe("consumed");
            if (revoked) {
              await removeSessionMember(scope, profileId);
            }
            await loseWorker();
            if (revoked) {
              await expect(receipt.completeAsync(outcome)).rejects.toThrow("session is read-only");
            } else {
              expect(await receipt.completeAsync(outcome)).toEqual(outcome);
            }
          } finally {
            receipt.release();
            try {
              if (revoked) {
                await expect(receipt.settled?.()).rejects.toThrow("session is read-only");
              } else {
                await receipt.settled?.();
              }
            } finally {
              authorization.release?.();
            }
          }
          const stored = await readSessionSubmittedInput(scope, "steer-input:user", {
            includeSource: true,
            includeCompletion: true,
          });
          expect(stored?.message.content).toBe("Continue");
          expect(stored?.completion?.activeSteer).toEqual(
            revoked ? undefined : outcome.activeSteer,
          );
        },
      );
    },
  );

  it("keeps a queued Stop terminal after the database worker exits between requests", () =>
    withQueuedInput(async (receipt) => {
      await loseWorker();
      receipt.finish("cancelled", "user-stop");
      await receipt.settled?.();
      expect((await listInputs(scope)).items).toMatchObject([
        { runId: "waiting", state: "cancelled", endCause: "user-stop" },
      ]);
    }));

  it.each(["maintenance", "worker exit"] as const)(
    "consumes a waiting message once after %s",
    (transition) =>
      withQueuedInput(async (receipt, renew) => {
        assert(receipt.runAsync);
        expect(receipt.state).toBe("queued");
        if (transition === "worker exit") {
          await loseWorker();
        } else {
          renew();
        }
        await receipt.runAsync(() => appendMessage(scope, { message: receipt.message }));
        expect(receipt.state).toBe("consumed");
        expect(
          (await readTranscript(scope)).filter(
            (event) => isRecord(event) && event.type === "message",
          ),
        ).toHaveLength(1);
        expect((await listInputs(scope)).items).toEqual([]);
      }),
  );

  it.each(["overflow", "policy-refused", "failed"] as const)(
    "settles a queued %s cancellation",
    (cause) =>
      withQueuedInput(async (receipt, renew) => {
        renew();
        receipt.finish("cancelled", cause);
        await receipt.settled?.();
        expect((await listInputs(scope)).items).toMatchObject([
          { runId: "waiting", state: "cancelled", endCause: cause },
        ]);
      }),
  );

  it("refuses nested renewal but lets Stop settle the unconsumed input", () =>
    withQueuedInput(async (receipt, renew) => {
      const run = receipt.runAsync;
      assert(run);
      const consume = vi.fn();
      await run(async () => {
        renew();
        await expect(run(consume)).rejects.toThrow(
          "Session reader validation is no longer current",
        );
        receipt.finish("cancelled", "user-stop");
        await receipt.settled?.();
        await expect(run(consume)).rejects.toThrow();
      });
      expect(consume).not.toHaveBeenCalled();
      expect((await listInputs(scope)).items).toMatchObject([
        { runId: "waiting", state: "cancelled", endCause: "user-stop" },
      ]);
      expect(
        (await readTranscript(scope)).filter(
          (event) => isRecord(event) && event.type === "message",
        ),
      ).toHaveLength(0);
    }));
});

it("keeps both source receipts when maintenance precedes collection", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    setRuntimeConfigSnapshot({});
    const target = {
      agentId: "main",
      sessionKey: "agent:main:collected-validation",
      sessionId: "collected-validation",
      sessionEntry: { sessionId: "collected-validation", updatedAt: 1 },
      storePath: path.join(state.agentDir(), "openclaw-agent.sqlite"),
    };
    await upsertEntry(target, { sessionId: target.sessionId, updatedAt: 1 });
    const database = openOpenClawAgentDatabase(toDatabaseOptions(resolveSqliteScope(target)));
    const runIds = ["first", "second"];
    const sources = runIds.map((runId) =>
      createUserTurnTranscriptRecorder({
        target,
        input: { text: runId, idempotencyKey: runId + ":user" },
      }),
    );
    const aggregate = createUserTurnTranscriptRecorder({
      target,
      input: { text: "first and second", idempotencyKey: "both:user" },
      pendingInputSources: sources,
    });
    try {
      for (const [index, source] of sources.entries()) {
        expect(await source.stageApproved?.({ runId: runIds[index]!, assertCurrent() {} })).toBe(
          true,
        );
      }
      invalidateOpenClawAgentDatabaseValidation(database.path, "a maintenance write");
      refreshOpenClawAgentDatabaseSchema(database, () => {});
      await aggregate.resolveMessage();
      const saved = await aggregate.persistApproved();
      expect(saved?.appended).toBe(true);
      const receipts = await readSessionPendingInputReceiptsInWorker(target, { runIds });
      expect(receipts).toHaveLength(2);
      assert(receipts[0]?.state === "consumed");
      const eventId = receipts[0].consumedByEventId;
      expect(eventId).toBeTruthy();
      expect(receipts).toEqual(
        runIds.map((runId) => ({ runId, state: "consumed", consumedByEventId: eventId })),
      );
      expect((await listInputs(target)).items).toEqual([]);
    } finally {
      await settleUserTurnPendingInput(aggregate);
    }
  });
});

it("refuses a stale shared reader without orphaning its source settlement capture", async () => {
  await withOpenClawTestState({ scenario: "minimal", prepareProfileCatalog: true }, async () => {
    const cfg = rolePolicyConfig();
    setRuntimeConfigSnapshot(cfg);
    const client = roleClient("view", "stale-reader-member");
    const scope = {
      agentId: "main",
      sessionKey: "agent:main:stale-reader",
      sessionId: "stale-reader",
    };
    await upsertEntry(scope, { sessionId: scope.sessionId, updatedAt: 1, visibility: "shared" });
    await addSessionMember(scope, {
      identityId: client.authenticatedUserProfile!.profileId,
      addedBy: "owner",
    });
    const authorization = await authorize(scope, client, cfg);
    const receipt = await stageInput(
      scope,
      authorizedInput(authorization, "stale-reader", "Continue"),
    );
    assert(receipt?.runAsync, "Expected shared input authority");
    const authority = authorization.admittedInputAuthority!;
    const prepared = authority.withPreparedCurrent;
    const database = openOpenClawAgentDatabase(toDatabaseOptions(resolveSqliteScope(scope))).path;
    using invalidation = vi
      .spyOn(authority, "withPreparedCurrent")
      .mockImplementation((facts, consume, assertCurrent) =>
        prepared(
          facts,
          () => {
            invalidateOpenClawAgentDatabaseValidation(database, "a maintenance write");
            return consume();
          },
          assertCurrent,
        ),
      );
    const consume = vi.fn();
    const source = controllerSource(
      captureSessionTarget({
        storeScope: database,
        sessionKey: scope.sessionKey,
        incarnation: scope.sessionId,
      }),
      {
        adapter: {
          onSettled: async () => {
            await receipt.runAsync!(consume);
          },
        },
      },
    );
    void captureSessionControllerSettlement({ target: source.target! });
    const unhandled: unknown[] = [];
    const listener = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", listener);
    try {
      retireSessionControllerInput(source);
      await expect(source.settlement.promise).rejects.toThrow(
        "Session reader validation is no longer current",
      );
      await nextTurn();
      expect(consume).not.toHaveBeenCalled();
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", listener);
      invalidation.mockRestore();
      await expect(finish(receipt)).rejects.toThrow(
        "Session reader validation is no longer current",
      );
      authorization.release?.();
    }
  });
});
