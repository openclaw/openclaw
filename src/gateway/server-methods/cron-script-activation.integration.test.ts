import path from "node:path";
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

it("runs a script copy only with its activating Control UI requester's tool authority", async () => {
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
    const enabler = ui(activator);
    const clonerId = cloner.authenticatedUserProfile.profileId;
    const enablerId = enabler.authenticatedUserProfile.profileId;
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
      const copy = await rpc<{ id: string }>(cloner, "cron.add", {
        name: "Script copy",
        enabled: false,
        activationPending: true,
        agentId: "main",
        sessionTarget: "isolated",
        schedule: { kind: "every", everyMs: 3_600_000 },
        delivery: { mode: "none" },
        payload,
      });
      expect(copy).toMatchObject({
        payload,
        enabled: false,
        activationPending: true,
        ownerProfileId: clonerId,
      });
      const { id } = copy;
      const pending = await cron.readJob(id);
      expect(pending?.createdActor).toMatchObject({
        type: "human",
        source: "profile",
        id: clonerId,
      });
      for (const key of [
        "operatorSource",
        "scheduledToolPolicy",
        "runtimeAuthority",
        "owner",
        "toolsAllowProvenance",
        "inferenceBinding",
      ] as const) {
        expect(pending?.[key], key).toBeUndefined();
      }
      await expect(rpc(cloner, "cron.run", { id, mode: "force" })).resolves.toMatchObject({
        ran: false,
        reason: "disabled",
      });
      const enable = { id, patch: { enabled: true } };
      const unprofiled = {
        ...enabler,
        authenticatedUserId: undefined,
        authenticatedUserProfile: undefined,
      };
      await expect(rpc(unprofiled, "cron.update", enable)).rejects.toThrow(/Automations page/);
      expect(effect).not.toHaveBeenCalled();
      await expect(rpc(enabler, "cron.update", enable)).resolves.toMatchObject({
        id,
        enabled: true,
        ownerProfileId: clonerId,
      });
      await expect(
        rpc(cloner, "cron.update", { id, patch: { state: { triggerState: { target: "other" } } } }),
      ).rejects.toThrow(/script manages its own state/);
      expect((await cron.readJob(id))?.state.triggerState).toBeUndefined();
      async function run() {
        await expect(cron.run(id, "force")).resolves.toMatchObject({ ran: true });
        const state = (await cron.readJob(id))?.state;
        expect(state?.lastRunStatus, state?.lastError).toBe("ok");
      }
      await run();
      expect(effect.mock.calls).toEqual([[enablerId, enablerId, undefined]]);
      await rpc(enabler, "cron.update", { id, patch: { enabled: false } });
      await rpc(ui(editor, "operator.write"), "cron.update", enable);
      await run();
      expect(effect.mock.calls).toEqual([
        [enablerId, enablerId, undefined],
        [clonerId, clonerId, false],
      ]);
    } finally {
      profiles.release();
      cron.stop();
      await scheduler.stop();
    }
  });
});
