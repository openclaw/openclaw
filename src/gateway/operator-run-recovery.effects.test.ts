import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { expect, it, vi } from "vitest";
import {
  createOperationalRunInstanceRef,
  prepareAgentRunAdmission,
} from "../agents/admitted-run-context.js";
import { createAgentHarnessHostCapabilities } from "../agents/harness/host-capability.js";
import { readPersistedFileStat } from "../agents/sessions/tools/file-write-verification.js";
import { createWriteTool } from "../agents/sessions/tools/write.js";
import { prepareSessionEventTargetForHost } from "../auto-reply/reply/session-event-target.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { makeCronJob } from "../cron/delivery.test-helpers.js";
import { CronService } from "../cron/service.js";
import { createNoopLogger } from "../cron/service.test-harness.js";
import { saveCronStore } from "../cron/store.js";
import type { CronStoredJob } from "../cron/types.js";
import { rotateDeviceToken } from "../infra/device-pairing-tokens.js";
import { isMissingPathError } from "../infra/errors.js";
import {
  bindGatewayContextResolver,
  withPluginRuntimeGatewayRequestScope,
} from "../plugins/runtime/gateway-request-scope.js";
import { createDeferredCore } from "../shared/deferred.js";
import { prepareUserProfileCatalog } from "../state/user-profile-list.js";
import { linkEmail } from "../state/user-profile-writes.worker.js";
import { ensureProfileForEmail } from "../state/user-profiles.js";
import { createTestGatewayScheduler } from "../test-utils/gateway-scheduler-clock.js";
import { captureCronJobTurnTarget } from "./cron-job-turn-target.js";
import { invalidateGatewayDeviceRevocation } from "./device-revocation.js";
import { OperatorRefusalError } from "./operator-refusal.js";
import { restoreGatewayOperatorSource } from "./operator-run-recovery.js";
import { withRecovery } from "./operator-run-recovery.test-support.js";
import {
  captureOperatorToolGatewayContinuationContext,
  withOperatorToolGatewayAuthority,
} from "./server-plugin-in-process-authority.js";
import { createSyntheticPluginRuntimeClient } from "./server-plugin-runtime-client.js";

it.each(["device revocation", "email reassignment", "email restoration"] as const)(
  "lets a recovered child finish after %s while refusing the next restoration",
  (change) =>
    withRecovery(async (fixture, stateDir, profile) => {
      linkEmail("retained@example.test", profile.id);
      const restored = expectDefined(await fixture.restore(), "recovered requester authority");
      const authority = restored.authority;
      const client = createSyntheticPluginRuntimeClient({
        authenticatedUserProfile: fixture.client.authenticatedUserProfile,
        operatorRoleActor: { kind: "operator", profileId: authority.profileId },
        operatorRunAuthority: authority,
        scopes: ["operator.write"],
      });
      const child = expectDefined(
        await withPluginRuntimeGatewayRequestScope(
          { client, context: fixture.context, isWebchatConnect: () => false },
          () =>
            withOperatorToolGatewayAuthority(
              { operatorRunAuthority: authority, scopes: ["operator.write"] },
              async () => await captureOperatorToolGatewayContinuationContext(),
            ),
        ),
        "accepted child authority",
      );
      const beforeWrite = createDeferredCore();
      const releaseWrite = createDeferredCore();
      let pauseWrite = false;
      let writes = 0;
      let pendingWrite: Promise<unknown> | undefined;
      let admission: ReturnType<typeof prepareAgentRunAdmission> | undefined;
      let host: ReturnType<typeof createAgentHarnessHostCapabilities> | undefined;
      try {
        const runId = "recovered-child-effect";
        const { agentId, sessionKey, sessionId } = fixture.target;
        const prepared = prepareAgentRunAdmission({
          cfg: {},
          facts: {
            runId,
            agentId,
            ingress: { kind: "system", boundary: "recovered-child-test", state: "present" },
          },
          operationalRunInstance: createOperationalRunInstanceRef(runId),
          operatorAuthority: child.operatorAuthority,
        });
        admission = prepared;
        const admittedRunContext = await child.run(() =>
          prepared.admit("plugin-harness", `harness-${runId}`),
        );
        bindGatewayContextResolver(admittedRunContext, () => fixture.context);
        host = child.run(() =>
          createAgentHarnessHostCapabilities({
            attempt: { runId, agentId, sessionKey, sessionId, admittedRunContext },
            pluginId: "codex",
          }),
        );
        const tool = expectDefined(
          host.capabilities.bindToolSurface([
            createWriteTool(stateDir, {
              operations: {
                mkdir: async (dir) => {
                  await mkdir(dir, { recursive: true });
                  if (pauseWrite) {
                    beforeWrite.resolve();
                    await releaseWrite.promise;
                  }
                },
                readFile: (file, signal?: AbortSignal) => readFile(file, { signal }),
                statFile: (file) => readPersistedFileStat(file, isMissingPathError),
                writeFile: async (file, content) => {
                  writes += 1;
                  await writeFile(file, content, "utf8");
                },
              },
            }),
          ])[0],
          "child write capability",
        );
        const file = "recovered-child-effect.txt";
        fixture.retire();
        restored.release();
        expect(child.operatorAuthority?.scopes).toEqual(["operator.write"]);
        await child.run(() => tool.execute("allowed", { path: file, content: "allowed\n" }));
        expect(await readFile(path.join(stateDir, file), "utf8")).toBe("allowed\n");

        pauseWrite = true;
        pendingWrite = child.run(() =>
          tool.execute("admitted", { path: file, content: "finished\n" }),
        );
        void pendingWrite.catch(beforeWrite.reject);
        await beforeWrite.promise;
        if (change === "device revocation") {
          await rotateDeviceToken({ deviceId: "recovery-device", role: "operator" });
          invalidateGatewayDeviceRevocation(fixture.context, "recovery-device", "operator");
        } else {
          const other = ensureProfileForEmail("other@example.test");
          linkEmail("recovery@example.test", other.id);
          if (change === "email restoration") {
            expect(linkEmail("recovery@example.test", profile.id).id).toBe(profile.id);
          }
        }
        releaseWrite.resolve();
        await expect(pendingWrite).resolves.toBeDefined();
        expect(writes).toBe(2);
        expect(await readFile(path.join(stateDir, file), "utf8")).toBe("finished\n");
        expect(child.signal.aborted).toBe(false);
        await expect(
          restoreGatewayOperatorSource({
            snapshot: fixture.snapshot,
            context: fixture.context,
            assertCurrent() {},
          }),
        ).rejects.toThrow(OperatorRefusalError);
      } finally {
        releaseWrite.resolve();
        await pendingWrite?.catch(() => undefined);
        host?.close();
        admission?.close();
        child.release();
        restored.release();
      }
    }, {}),
);

it("keeps a started cron turn running when its job is edited", () =>
  withRecovery(
    async (fixture, stateDir, profile) => {
      using _ = { [Symbol.dispose]: (await prepareUserProfileCatalog()).release };
      setRuntimeConfigSnapshot({});
      const job: CronStoredJob = {
        ...makeCronJob({ enabled: false }),
        ownerProfileId: profile.id,
      };
      const storePath = path.join(stateDir, "cron", "jobs.json");
      await saveCronStore(storePath, { version: 1, jobs: [job] });
      const cron = new CronService({
        scheduler: createTestGatewayScheduler(),
        nowMs: () => Date.now(),
        storePath,
        cronEnabled: false,
        defaultAgentId: "main",
        log: createNoopLogger(),
        enqueueSystemEvent: () => {},
        runIsolatedAgentJob: async () => ({ status: "ok" }),
      });
      fixture.context.cron = cron;
      await cron.list({ includeDisabled: true });
      const getJob = vi.spyOn(cron, "getJob");
      const target = await captureCronJobTurnTarget({
        job,
        agentId: fixture.target.agentId,
        sessionKey: fixture.target.sessionKey,
        context: fixture.context,
        purpose: "notice",
      });
      const restored = await prepareSessionEventTargetForHost(target);
      try {
        getJob.mockReturnValue({
          ...job,
          description: "Edited while running",
        });
        expect(() => restored.assertCurrent()).not.toThrow();
      } finally {
        restored.release();
        getJob.mockRestore();
      }
    },
    { clientInfo: { id: "openclaw-macos", mode: "ui" } },
  ));
