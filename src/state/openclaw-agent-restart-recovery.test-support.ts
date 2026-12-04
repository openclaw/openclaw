import path from "node:path";
import { assert, expect, it, vi } from "vitest";
import { awaitGateBeforeSettlement, withinTest } from "../../test/helpers/promise.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { replaceSessionEntrySync } from "../config/sessions/session-accessor.sqlite-entry.js";
import { readSessionEntryReadOnlyInWorker } from "../config/sessions/session-entry-read-runtime.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { captureAgentTurnPrincipal } from "../gateway/agent-turn/principal.js";
import { captureGatewayAuthPolicy } from "../gateway/auth-policy.js";
import { operatorRefusalText } from "../gateway/operator-refusal.js";
import { prepareGatewayOperatorRunAuthority } from "../gateway/operator-run-authority.js";
import { captureQueuedOperatorRecoverySource } from "../gateway/operator-run-recovery-source.js";
import { restoreGatewayQueuedOperatorRecovery } from "../gateway/operator-run-recovery.js";
import { activateGatewayAgentDatabaseStartup } from "../gateway/server-agent-database-startup.js";
import {
  createContext,
  createOperatorClient,
} from "../gateway/server-plugin-in-process-dispatch.test-support.js";
import {
  persistRunningSessionsForRestart,
  resumeMarkedSessions,
} from "../gateway/session-restart-resume.js";
import { claimAgentRunContext, releaseAgentRunContext } from "../infra/agent-run-registry.js";
import { openNodeSqliteDatabase } from "../infra/node-sqlite.js";
import { revokeSqliteDatabaseAdmissionsForPath } from "../infra/sqlite-database-admission.js";
import { createEmptyPluginRegistry } from "../plugins/registry-empty.js";
import { withSessionTurn } from "../sessions/session-controller.admission.js";
import { createDeferredCore } from "../shared/deferred.js";
import {
  readAgentDatabaseAdmissionRefusal,
  readAgentDatabaseReadAdmissionRefusal,
} from "./agent-database-admission.js";
import { withAgentDatabaseStartupAdmission } from "./agent-database-startup.js";
import { invalidateOpenClawAgentDatabaseValidation as invalidateValidation } from "./openclaw-agent-db-validation-cache.js";
import {
  closeOpenClawAgentDatabasesAsync,
  closeOpenClawAgentDatabasesForTest,
  openOpenClawAgentDatabase as openAgent,
} from "./openclaw-agent-db.js";
import { assertOpenClawDatabasesReady } from "./openclaw-database-preflight.js";
import { withOpenClawStateDatabaseReadSnapshot } from "./openclaw-state-db-readonly.js";
import { setUserProfileRole } from "./user-profile-writes.worker.js";
import { ensureProfileForEmail } from "./user-profiles.js";

type NativeIntegrityFixture = {
  makeEnv: (prefix: string) => { OPENCLAW_STATE_DIR: string };
};

export function registerRestartRecoveryAdmissionTests({ makeEnv }: NativeIntegrityFixture): void {
  it.for(["ready", "read-pending", "shared", "refused", "aborted"] as const)(
    "recovers retained inputs without holding unrelated ready stores (%s)",
    async (outcome, { signal }) => {
      const env = makeEnv("restart-admission-");
      vi.stubEnv("OPENCLAW_STATE_DIR", env.OPENCLAW_STATE_DIR);
      const sharedStore =
        outcome === "shared" ? path.join(env.OPENCLAW_STATE_DIR, "shared.sqlite") : undefined;
      const requesterEmail = "restart-admission@example.test";
      const config: OpenClawConfig = {
        agents: { ownership: "explicit", entries: { main: {}, ready: {} } },
        ...(outcome === "ready" ? { session: { mainKey: "restart-admission" } } : {}),
        ...(sharedStore ? { session: { store: sharedStore } } : {}),
        gateway: {
          auth: {
            mode: "trusted-proxy",
            identityScopes: { [requesterEmail]: ["operator.write"] },
            trustedProxy: { userHeader: "x-fixture-user", allowUsers: [requesterEmail] },
          },
          roles: {
            default: "writer",
            definitions: {
              writer: { scopes: ["operator.write"], agents: "*", sessions: { others: "none" } },
              reader: { scopes: ["operator.read"], agents: "*", sessions: { others: "none" } },
            },
          },
        },
      };
      setRuntimeConfigSnapshot(config);
      const profile = ensureProfileForEmail(requesterEmail);
      const sourceContext = createContext([], () => config);
      const client = createOperatorClient({ profileId: profile.id, scopes: ["operator.write"] });
      client.internal = { authenticatedOperator: true };
      client.authPolicy = captureGatewayAuthPolicy(config, {
        role: "operator",
        authMethod: "trusted-proxy",
        verifiedIdentity: requesterEmail,
      });
      const requester = await prepareGatewayOperatorRunAuthority({
        client: captureAgentTurnPrincipal(client),
        context: sourceContext,
        sourceAuthority: null,
      });
      assert(requester, "Restart fixture requester was not admitted");
      const operatorSource = captureQueuedOperatorRecoverySource(requester.authority);
      assert(operatorSource?.kind === "gateway", "Restart fixture source was not recorded");
      expect(operatorSource.snapshot).toMatchObject({
        profileId: profile.id,
        scopes: ["operator.write"],
      });
      const scope = {
        agentId: "main",
        env,
        ...(sharedStore ? { storePath: sharedStore } : {}),
        sessionKey: "agent:main:restart-admission",
        sessionId: "main-restart-admission",
      };
      const readyScope = {
        ...scope,
        agentId: "ready",
        sessionKey: "agent:ready:restart-admission",
        sessionId: "ready-restart-admission",
      };
      const targets = [scope, readyScope];
      const marker = { operatorSource };
      const claims: Array<[string, string | undefined]> = [];
      try {
        for (const target of targets) {
          replaceSessionEntrySync(target, {
            sessionId: target.sessionId,
            updatedAt: 1,
            createdActor: { type: "human", source: "profile", id: profile.id },
          });
          const runId = `${target.agentId}-restart-work`;
          claims.push([
            runId,
            claimAgentRunContext(runId, target, { trackOwner: true, ownsContext: true }),
          ]);
        }
        await withSessionTurn(scope, async (mainOperation) =>
          withSessionTurn(readyScope, async (readyOperation) => {
            for (const [target, operation] of [
              [scope, mainOperation],
              [readyScope, readyOperation],
            ] as const) {
              assert(operation, "Restart fixture operation was not admitted");
              operation.attachBackend({
                kind: "embedded",
                runId: `${target.agentId}-restart-work`,
                cancel() {},
              });
              await operation.bindToolAuthoritySnapshotAsync({
                personalToolOwner: { operatorAuthority: requester.authority },
                fingerprint: () => "restart-admission-policy",
                fingerprintAsync: async () => "restart-admission-policy",
                project: () => "restart-admission-policy",
                projectAsync: async () => "restart-admission-policy",
              });
            }
            await persistRunningSessionsForRestart({ cfg: config });
          }),
        );
      } finally {
        for (const [runId, claim] of claims) {
          releaseAgentRunContext(runId, claim);
        }
        requester.release();
      }
      for (const target of targets) {
        expect((await readSessionEntryReadOnlyInWorker(target))?.resumeAfterRestart).toEqual(
          marker,
        );
      }
      const restored = await restoreGatewayQueuedOperatorRecovery({
        source: operatorSource,
        agentId: scope.agentId,
        context: sourceContext,
        assertCurrent() {},
      });
      restored.release();
      const legacyScope =
        outcome === "ready"
          ? {
              ...scope,
              sessionKey: "agent:main:legacy-restart-admission",
              sessionId: "legacy-restart-admission",
            }
          : undefined;
      const database = openAgent({ ...scope, ...(sharedStore ? { path: sharedStore } : {}) });
      if (legacyScope) {
        // Persisted upgrade input from the retired producer; admission and recovery remain real.
        const legacy = {
          sessionId: legacyScope.sessionId,
          updatedAt: Math.floor(performance.timeOrigin) - 1000,
          status: "interrupted",
          abortedLastRun: true,
          createdActor: { type: "human", source: "profile", id: profile.id },
          mainRestartRecovery: { cycleId: "legacy-restart-cycle", revision: 1, chargedAttempts: 0 },
        };
        database.db
          .prepare(
            "INSERT INTO session_nodes (session_key, current_session_id, entry_json, updated_at, entry_valid) VALUES (?, ?, ?, ?, 1)",
          )
          .run(
            legacyScope.sessionKey,
            legacyScope.sessionId,
            JSON.stringify(legacy),
            legacy.updatedAt,
          );
      }
      setUserProfileRole(profile.id, "reader");
      const pathname = database.path;
      await closeOpenClawAgentDatabasesAsync();
      closeOpenClawAgentDatabasesForTest();
      {
        using db = openNodeSqliteDatabase(pathname);
        db.exec("UPDATE session_key_contract SET canonical_ready=NULL");
      }
      invalidateValidation(pathname, "a maintenance write");
      revokeSqliteDatabaseAdmissionsForPath(pathname);

      await withAgentDatabaseStartupAdmission(async (admission) => {
        await withOpenClawStateDatabaseReadSnapshot(
          () => assertOpenClawDatabasesReady({ env, config, operation: "gateway-startup" }),
          { env },
        );
        const owner = admission.adopt();
        const openingEntered = createDeferredCore();
        const openingReady = createDeferredCore();
        const recovery = new AbortController();
        const recoverySignal = AbortSignal.any([signal, recovery.signal]);
        const readyRecovered = createDeferredCore();
        const warn = vi.fn((message: string) => {
          if (message.startsWith(`Skipped restart resume for ${readyScope.sessionKey}:`)) {
            readyRecovered.resolve();
          }
        });
        const context = createContext([], () => config);
        context.agentDatabaseStartup = admission.observation;
        const preparationReady = createDeferredCore();
        const inputRecoveryReady = createDeferredCore();
        const inputRecoveryEntered = createDeferredCore();
        if (outcome !== "read-pending") {
          preparationReady.resolve();
        }
        let resuming: Promise<void> | undefined;
        try {
          const activate = admission.activate.bind(admission);
          // Keep native opening and the production migration/recovery adapter. This fixture
          // reaches a revoked principal before inference; model publication is independent.
          vi.spyOn(admission, "activate").mockImplementation((activation) =>
            activate({
              ...activation,
              publishAgent: async () => {},
              openAgent: async (input) => {
                if (input.agentId === "main") {
                  openingEntered.resolve();
                  await openingReady.promise;
                }
                return activation.openAgent(input);
              },
              migrateAgent: async (input) => {
                if (input.agentId === "main" && outcome === "refused") {
                  throw new Error("fixture startup preparation failed");
                }
                const migrated = await activation.migrateAgent(input);
                const recoverInputs = migrated ? migrated.recoverInputs : undefined;
                return {
                  // Advisory transcript maintenance is not part of recovery admission.
                  recoverInputs: recoverInputs && {
                    ...recoverInputs,
                    run: async () => {
                      inputRecoveryEntered.resolve();
                      await inputRecoveryReady.promise;
                      await recoverInputs.run();
                    },
                  },
                };
              },
            }),
          );
          const registry = createEmptyPluginRegistry();
          const startup = {
            admission,
            context,
            preparationReady: preparationReady.promise,
            waitForPostReadyWork: async () => {},
            getConfig: () => config,
            getPluginRegistry: () => registry,
            getPluginMetadataSnapshot: () => undefined,
            isCurrent: () => !signal.aborted,
            log: { info() {}, warn },
          };
          activateGatewayAgentDatabaseStartup(startup);
          if (outcome === "read-pending") {
            expect(readAgentDatabaseReadAdmissionRefusal("main", { env })).toBeDefined();
          } else {
            await withinTest(openingEntered.promise, signal);
            expect(readAgentDatabaseReadAdmissionRefusal("main", { env })).toBeUndefined();
          }
          await admission.waitForAgentPreparation("ready", { signal });
          expect(readAgentDatabaseAdmissionRefusal("main", { env })).toMatchObject({
            code: "agent-database-inspection-pending",
          });
          expect(readAgentDatabaseAdmissionRefusal("ready", { env })).toBeUndefined();

          resuming = resumeMarkedSessions({ context, signal: recoverySignal, log: { warn } });
          void resuming.catch(() => {});
          // Initial discovery must finish even while another store is unreadable or write-pending.
          await withinTest(resuming, signal);
          if (!sharedStore) {
            await withinTest(readyRecovered.promise, signal);
            expect(
              (await readSessionEntryReadOnlyInWorker(readyScope))?.resumeAfterRestart,
            ).toBeUndefined();
          }
          if (outcome !== "read-pending") {
            expect((await readSessionEntryReadOnlyInWorker(scope))?.resumeAfterRestart).toEqual(
              marker,
            );
          }
          expect(warn).toHaveBeenCalledWith(
            "Agent main resume deferred: agent database unavailable (agent-database-inspection-pending)",
          );
          expect(warn).toHaveBeenCalledTimes(sharedStore ? 1 : 2);
          const pendingPreparation = admission.pendingPreparation;
          expect(pendingPreparation).toBeDefined();
          preparationReady.resolve();
          openingReady.resolve();
          if (outcome !== "refused") {
            await withinTest(
              awaitGateBeforeSettlement(
                inputRecoveryEntered.promise,
                pendingPreparation!,
                "Prepared marked store did not enter restart recovery",
              ),
              signal,
            );
            expect(readAgentDatabaseAdmissionRefusal("main", { env })).toBeUndefined();
            // Physical reads/writes are ready, but a fresh input cannot overtake retained work.
            const { waitForAgentInputAdmission } =
              await import("./agent-database-preparation-context.js");
            const input = waitForAgentInputAdmission(sharedStore ? "ready" : "main", {
              ...(sharedStore ? { storePath: sharedStore } : { cfg: config }),
              sessionKey:
                outcome === "read-pending"
                  ? undefined
                  : outcome === "ready"
                    ? "agent:MAIN:MAIN"
                    : sharedStore
                      ? readyScope.sessionKey
                      : scope.sessionKey,
              owner: admission.observation,
              signal,
            });
            expect(input).toBeDefined();
            await withinTest(
              awaitGateBeforeSettlement(
                Promise.resolve(
                  waitForAgentInputAdmission(sharedStore ? "ready" : "main", {
                    ...(sharedStore ? { storePath: sharedStore } : { cfg: config }),
                    sessionKey: "agent:main:uninterrupted",
                    owner: admission.observation,
                    signal,
                  }),
                ),
                input!,
                "Unrelated session did not pass the retained input barrier independently",
              ),
              signal,
            );
            if (outcome === "aborted") {
              const stopping = owner.stop();
              const cancelled = expect(input).rejects.toMatchObject({
                name: "AbortError",
                cause: admission.signal.reason,
              });
              inputRecoveryReady.resolve();
              await withinTest(Promise.all([cancelled, stopping]), signal);
            } else {
              inputRecoveryReady.resolve();
              await withinTest(input!, signal);
            }
          }
          await withinTest(Promise.all([resuming, pendingPreparation]), signal);
          if (outcome === "refused") {
            expect(readAgentDatabaseAdmissionRefusal("main", { env })).toMatchObject({
              code: "agent-database-inspection-failed",
            });
            expect(() => openAgent(scope)).toThrow("fixture startup preparation failed");
            expect(warn).toHaveBeenCalledTimes(2);
          } else if (outcome === "aborted") {
            expect(readAgentDatabaseAdmissionRefusal("main", { env })).toBeUndefined();
            expect((await readSessionEntryReadOnlyInWorker(scope))?.resumeAfterRestart).toEqual(
              marker,
            );
            expect(warn).toHaveBeenCalledTimes(2);
            return;
          } else {
            expect(readAgentDatabaseAdmissionRefusal("main", { env })).toBeUndefined();
            expect(
              (await readSessionEntryReadOnlyInWorker(scope))?.resumeAfterRestart,
            ).toBeUndefined();
            expect(warn).toHaveBeenCalledTimes(legacyScope ? 4 : 3);
            if (legacyScope) {
              expect(
                (await readSessionEntryReadOnlyInWorker(legacyScope))?.mainRestartRecovery,
              ).toBeUndefined();
              expect(warn).toHaveBeenCalledWith(
                expect.stringContaining(
                  `Skipped restart resume for ${legacyScope.sessionKey}: Error: Session principal has no current run authority.`,
                ),
              );
            }
            expect(warn).toHaveBeenCalledWith(
              expect.stringContaining(
                `Skipped restart resume for ${scope.sessionKey}: OperatorRefusalError: ${operatorRefusalText("role-denies", "run your queued request")}`,
              ),
            );
          }
          await withinTest(resumeMarkedSessions({ context, signal, log: { warn } }), signal);
          expect(warn).toHaveBeenCalledTimes(outcome === "refused" ? 3 : legacyScope ? 4 : 3);
        } finally {
          recovery.abort();
          preparationReady.resolve();
          inputRecoveryReady.resolve();
          openingReady.resolve();
          await owner.stop();
          await Promise.allSettled([resuming]);
        }
      });
    },
  );
}
