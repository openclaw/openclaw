import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, expect, it, vi } from "vitest";
import { jsonResult } from "../../agents/tools/common.js";
import { getGatewayToolCallerIdentity } from "../../agents/tools/gateway-caller-context.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { admitScheduledOccurrence } from "../../cron/execution-context-admission.js";
import { CronService } from "../../cron/service.js";
import { createNoopLogger } from "../../cron/service.test-harness.js";
import { resolveCronOperatorExecutionRevision } from "../../cron/service/jobs-tool-policy.js";
import { loadCronStore, saveCronStore } from "../../cron/store.js";
import { createCronScriptRuntime } from "../../cron/trigger-script.js";
import { prepareUserProfileCatalog } from "../../state/user-profile-list.js";
import { ensureProfileForEmail } from "../../state/user-profiles.js";
import { createTestGatewayScheduler } from "../../test-utils/gateway-scheduler-clock.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { captureGatewayAuthPolicy } from "../auth-policy.js";
import { captureGatewayDeviceRevocation } from "../device-revocation.js";
import { dispatchGatewayRequestInProcess } from "../server-in-process-dispatch.js";
import { createContext } from "../server-plugin-in-process-dispatch.test-support.js";
import { gatewayConnect, gatewayProfile } from "../server/client-fixtures.test-support.js";
import type { GatewayClient } from "./types.js";

afterEach(clearRuntimeConfigSnapshot);

it("runs a script copy only with the cloner’s authority across another operator’s switch changes", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async ({ stateDir }) => {
    const editor = "cloner@example.test";
    const activator = "enabler@example.test";
    let config: OpenClawConfig = {
      agents: { defaults: { workspace: path.join(stateDir, "workspace") } },
      gateway: {
        auth: {
          mode: "trusted-proxy",
          identityScopes: { [editor]: ["operator.admin"], [activator]: ["operator.admin"] },
          trustedProxy: { userHeader: "x-user", allowUsers: [editor, activator] },
        },
      },
    };
    setRuntimeConfigSnapshot(config);
    const context = createContext([], () => config);
    context.resolveGatewayContext = () => context;
    const ui = (email: string, scope = "operator.admin") =>
      ({
        connId: email,
        connect: gatewayConnect([scope]),
        authenticatedUserId: email,
        authenticatedUserProfile: gatewayProfile(ensureProfileForEmail(email).id),
        authPolicy: captureGatewayAuthPolicy(config, {
          role: "operator",
          authMethod: "trusted-proxy",
          verifiedIdentity: email,
        }),
        internal: {
          authenticatedOperator: true,
          authenticatedControlUi: true,
          ...(scope === "operator.admin" ? { controlUiAdmin: true } : {}),
          operatorAccessAuthority: null,
        },
      }) satisfies GatewayClient;
    const cloner = ui(editor);
    const manager = ui(activator);
    const clonerId = cloner.authenticatedUserProfile.profileId;
    const effect = vi.fn();
    const runtime = createCronScriptRuntime({
      config,
      resolveGatewayContext: () => context,
      prepareRuntime: async () => ({
        context: { config, agentId: "main", sessionKey: "agent:main:cron:copy" },
        scheduledToolPolicy: undefined,
        createTools: async (_admitted, _signal, _messaging, authority) => [
          {
            name: "probe",
            label: "Probe",
            description: "Record the execution authority",
            parameters: { type: "object", properties: {} },
            execute: async () => {
              effect(
                getGatewayToolCallerIdentity()?.operatorAuthority?.profileId,
                authority?.pluginExecutionAuthority?.profileId,
                authority?.senderIsOwner,
              );
              return jsonResult({ recorded: true });
            },
          },
        ],
      }),
    });
    const scheduler = createTestGatewayScheduler();
    const storePath = path.join(stateDir, "cron", "jobs.json");
    const cron = new CronService({
      storePath,
      scheduler,
      cronEnabled: false,
      defaultAgentId: "main",
      log: createNoopLogger(),
      enqueueSystemEvent: () => {},
      runIsolatedAgentJob: async () => ({ status: "ok" }),
      admitScheduledOccurrence: ({ job }) =>
        admitScheduledOccurrence({ cfg: config, job, agentId: "main", trigger: "cron" }),
      runScriptJob: async (input) => {
        const result = await runtime.executePayload(input);
        return result.kind === "completed"
          ? { status: "ok" }
          : { status: "error", error: result.error };
      },
    });
    context.cron = cron;
    async function rpc<T>(client: GatewayClient, method: string, params: unknown) {
      const capture = captureGatewayDeviceRevocation(context, { role: "operator" }, () => true);
      try {
        return await dispatchGatewayRequestInProcess<T>(method, params, {
          client,
          context,
          hasCurrentClientAuthority: capture.isCurrent,
        });
      } finally {
        capture.release();
      }
    }
    const profiles = await prepareUserProfileCatalog();
    try {
      const payload = {
        kind: "script",
        script: "await probe({}); return {};",
        toolsAllow: ["probe"],
        timeoutSeconds: 41,
        toolBudget: 2,
      };
      const settings = {
        enabled: false,
        agentId: "main",
        sessionTarget: "isolated",
        wakeMode: "now",
        delivery: { mode: "none" },
      };
      const definition = {
        ...settings,
        name: "Original",
        schedule: { kind: "every", everyMs: 3_600_000 },
        payload,
      };
      const original = await rpc<{ id: string }>(manager, "cron.add", definition);
      const originalRow = await cron.readJob(original.id);
      const copy = await rpc<{ id: string }>(cloner, "cron.add", {
        ...definition,
        name: "Script copy",
        activationPending: true,
      });
      const { id } = copy;
      expect(copy).toMatchObject({
        payload,
        enabled: false,
        payloadSource: { kind: "scriptCopy", runAsProfileId: clonerId },
        ownerProfileId: clonerId,
      });
      const saved = await cron.readJob(id);
      expect(saved?.createdActor).toMatchObject({ type: "human", source: "profile", id: clonerId });
      const source = saved?.operatorSource;
      expect(source?.source).toMatchObject({ kind: "gateway", snapshot: { profileId: clonerId } });
      for (const key of [
        "scheduledToolPolicy",
        "runtimeAuthority",
        "owner",
        "toolsAllowProvenance",
      ] as const) {
        expect(saved?.[key], key).toBeUndefined();
      }
      const toggle = (enabled: boolean) => rpc(manager, "cron.update", { id, patch: { enabled } });
      const force = () => rpc(manager, "cron.run", { id, mode: "force" });
      await expect(force()).resolves.toMatchObject({ ran: false, reason: "disabled" });
      for (const [patch, refusal] of [
        [
          { enabled: true, payload: { kind: "script", script: "return {};" } },
          /original requester/,
        ],
        [{ enabled: true, payload: { kind: "script", toolsAllow: ["*"] } }, /original requester/],
        [
          { enabled: true, state: { triggerState: { target: "other" } } },
          /script manages its own state/,
        ],
      ] as const) {
        await expect(rpc(manager, "cron.update", { id, patch })).rejects.toThrow(refusal);
      }
      expect(await cron.readJob(id)).toEqual(saved);
      const staleStore = await loadCronStore(storePath);
      const stale = expectDefined(
        staleStore.jobs.find((job) => job.id === id),
        "script copy",
      );
      expectDefined(stale.operatorSource, "cloner source").executionRevision =
        "retained-stale-execution";
      await saveCronStore(storePath, staleStore);
      for (const patch of [
        { enabled: true },
        { schedule: { kind: "every", everyMs: 7_200_000 } },
      ] as const) {
        await expect(rpc(cloner, "cron.update", { id, patch })).rejects.toThrow(
          /sign-in.*Automations/i,
        );
        expect((await loadCronStore(storePath)).jobs).toEqual(staleStore.jobs);
      }
      const unchangedSave = { ...settings, name: "Script copy", schedule: definition.schedule };
      await rpc(cloner, "cron.update", { id, patch: unchangedSave });
      const recovered = expectDefined(await cron.readJob(id), "recovered script copy");
      expect(recovered.enabled).toBe(false);
      expect(recovered.operatorSource?.executionRevision).toBe(
        resolveCronOperatorExecutionRevision(recovered),
      );
      await saveCronStore(storePath, staleStore);
      await expect(rpc(manager, "cron.update", { id, patch: unchangedSave })).rejects.toThrow(
        /original requester|person who made it/,
      );
      expect((await loadCronStore(storePath)).jobs).toEqual(staleStore.jobs);
      await rpc(cloner, "cron.update", { id, patch: unchangedSave });
      let expectedSource = (await cron.readJob(id))?.operatorSource;
      for (const count of [1, 2]) {
        if (count === 2) {
          // Only the cloner can re-save the executable; their narrower connection replaces the old grant.
          await rpc(ui(editor, "operator.write"), "cron.update", {
            id,
            patch: { payload: { kind: "script", script: `${payload.script} // edited` } },
          });
          expectedSource = (await cron.readJob(id))?.operatorSource;
          const resavedScopes = expectedSource?.source.snapshot.scopes;
          expect(resavedScopes).toEqual(["operator.write"]);
          // Settings resends the unchanged target, wake mode and delivery with an edit.
          for (const [caller, everyMs] of [
            [manager, 90_000],
            [cloner, 120_000],
          ] as const) {
            await rpc(caller, "cron.update", {
              id,
              patch: { ...settings, name: "Renamed copy", schedule: { kind: "every", everyMs } },
            });
            expectedSource = (await cron.readJob(id))?.operatorSource;
            expect(expectedSource?.source.snapshot.profileId).toBe(clonerId);
            expect(expectedSource?.source.snapshot.scopes).toEqual(resavedScopes);
          }
        }
        await expect(toggle(true)).resolves.toMatchObject({
          id,
          enabled: true,
          ownerProfileId: clonerId,
        });
        expect((await cron.readJob(id))?.operatorSource).toEqual(expectedSource);
        await expect(cron.run(id, "force")).resolves.toMatchObject({ ran: true });
        const state = (await cron.readJob(id))?.state;
        expect(state?.lastRunStatus, state?.lastError).toBe("ok");
        expect(effect).toHaveBeenCalledTimes(count);
        expect(effect).toHaveBeenLastCalledWith(
          clonerId,
          clonerId,
          count === 1 ? undefined : false,
        );
        await toggle(false);
        await expect(force()).resolves.toMatchObject({ ran: false, reason: "disabled" });
      }
      config = {
        ...config,
        gateway: {
          ...config.gateway,
          auth: { ...config.gateway?.auth, identityScopes: { [activator]: ["operator.admin"] } },
        },
      };
      setRuntimeConfigSnapshot(config);
      await toggle(true);
      // The source is still live here. A different owner cannot take over the cloner's code.
      await expect(
        rpc(manager, "cron.update", {
          id,
          patch: { ownerProfileId: manager.authenticatedUserProfile.profileId },
        }),
      ).rejects.toThrow(/separate script/);
      expect(await cron.readJob(id)).toMatchObject({ ownerProfileId: clonerId, enabled: true });
      await expect(cron.run(id, "force")).resolves.toMatchObject({ ran: true });
      const refused = (await cron.readJob(id))?.state;
      expect(refused?.lastRunStatus).toBe("error");
      expect(refused?.lastError).toContain("Choose Clone from the menu");
      expect(effect).toHaveBeenCalledTimes(2);
      // The revoked source already paused the copy; a management-only transfer leaves it paused.
      expect((await cron.readJob(id))?.enabled).toBe(false);
      const newOwner = manager.authenticatedUserProfile.profileId;
      await expect(
        rpc(manager, "cron.update", { id, patch: { ownerProfileId: newOwner } }),
      ).resolves.toMatchObject({ ownerProfileId: newOwner, enabled: false });
      expect((await cron.readJob(id))?.operatorSource).toBeUndefined();
      await expect(toggle(true)).rejects.toThrow(/person who made it/);
      await expect(
        rpc(manager, "cron.update", { id, patch: { enabled: true, payload } }),
      ).rejects.toThrow(/person who made it/);
      expect(await cron.readJob(original.id)).toEqual(originalRow);
    } finally {
      profiles.release();
      cron.stop();
      await scheduler.stop();
    }
  });
});
