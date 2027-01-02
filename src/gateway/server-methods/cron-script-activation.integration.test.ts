import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { jsonResult } from "../../agents/tools/common.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { admitScheduledOccurrence } from "../../cron/execution-context-admission.js";
import { CronService } from "../../cron/service.js";
import { createNoopLogger } from "../../cron/service.test-harness.js";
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

it("runs a script with its owner’s rights across another administrator’s changes", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async ({ stateDir }) => {
    const editor = "cloner@example.test";
    const activator = "enabler@example.test";
    const config: OpenClawConfig = {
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
              effect(authority?.senderIsOwner);
              return jsonResult({ recorded: true });
            },
          },
        ],
      }),
    });
    const scheduler = createTestGatewayScheduler();
    const cron = new CronService({
      storePath: path.join(stateDir, "cron", "jobs.json"),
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
      const { id } = await rpc<{ id: string }>(cloner, "cron.add", definition);
      const read = async () => {
        const job = await cron.readJob(id);
        if (!job) {
          throw new Error("The saved script disappeared");
        }
        return job;
      };
      const toggle = (enabled: boolean) => rpc(manager, "cron.update", { id, patch: { enabled } });
      const switchOnAndOff = async (client: Parameters<typeof rpc>[0]) => {
        for (const enabled of [true, true, false, false]) {
          await rpc(client, "cron.update", { id, patch: { enabled } });
        }
      };
      const run = async () => {
        await toggle(true);
        await expect(cron.run(id, "force")).resolves.toMatchObject({ ran: true });
        const { state } = await read();
        expect(state.lastRunStatus, state.lastError).toBe("ok");
        await toggle(false);
        return effect.mock.lastCall?.[0];
      };
      const saved = await read();
      expect(saved).toMatchObject({
        ownerProfileId: clonerId,
        createdActor: { type: "human", source: "profile", id: clonerId },
      });
      expect(saved.scopeLimit).toBeUndefined();
      expect(await run()).not.toBe(false);
      const edited = { kind: "script", script: `${payload.script} // edited` };
      await rpc(ui(editor, "operator.write"), "cron.update", { id, patch: { payload: edited } });
      expect((await read()).scopeLimit).toEqual(["operator.write"]);
      await switchOnAndOff(cloner);
      expect((await read()).scopeLimit).toEqual(["operator.write"]);
      expect(await run()).toBe(false);
      await rpc(manager, "cron.update", {
        id,
        patch: { name: "Renamed", schedule: { kind: "every", everyMs: 90_000 } },
      });
      expect(await read()).toMatchObject({
        ownerProfileId: clonerId,
        scopeLimit: ["operator.write"],
      });
      expect(await run()).toBe(false);
      await rpc(cloner, "cron.update", { id, patch: { description: "Saved with full rights" } });
      expect((await read()).scopeLimit).toEqual(["operator.write"]);
      expect(await run()).toBe(false);
      const approved = { kind: "script", script: `${payload.script} // approved` };
      await rpc(cloner, "cron.update", { id, patch: { payload: approved } });
      expect((await read()).scopeLimit).toBeUndefined();
      const limited = ui(editor, "operator.write");
      await rpc(limited, "cron.update", { id, patch: { description: "Saved with less" } });
      await switchOnAndOff(limited);
      expect((await read()).scopeLimit).toBeUndefined();
      expect(await run()).not.toBe(false);
      const newOwner = manager.authenticatedUserProfile.profileId;
      const beforeRewrite = await read();
      const rewritten = { kind: "script", script: `${payload.script} // by an administrator` };
      const state = { triggerState: { target: "other" } };
      for (const change of [{ payload: rewritten }, { state }]) {
        await expect(
          rpc(manager, "cron.update", { id, patch: { ...change, enabled: true } }),
        ).rejects.toThrow("Save this change first, then turn the automation on.");
      }
      expect(await read()).toEqual(beforeRewrite);
      await rpc(manager, "cron.update", { id, patch: { state } });
      expect(await read()).toMatchObject({ ownerProfileId: newOwner, enabled: false });
      await rpc(manager, "cron.update", { id, patch: { payload: rewritten } });
      expect(await read()).toMatchObject({
        ownerProfileId: newOwner,
        enabled: false,
        payload: { script: rewritten.script },
      });
      expect(await run()).not.toBe(false);
      expect(effect).toHaveBeenCalledTimes(6);
    } finally {
      profiles.release();
      cron.stop();
      await scheduler.stop();
    }
  });
});
