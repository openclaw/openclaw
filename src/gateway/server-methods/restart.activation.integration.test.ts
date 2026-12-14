import { afterEach, expect, it } from "vitest";
import {
  resetGatewayRestartStateForInProcessRestart,
  setPreRestartDeferralCheck,
} from "../../infra/restart.js";
import {
  isGatewayAutonomousWorkHeld,
  tryBeginGatewayRootWorkAdmission,
} from "../../process/gateway-work-admission.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { createTrialPending } from "../../update/store.js";
import { resetGatewayTestState } from "../gateway.test-support.js";
import { disconnectGatewayClient, startGatewayWithClient } from "../test-helpers.e2e.js";
import { createAuthorityGatewayTestEnv } from "../test-helpers.env.js";

afterEach(() => {
  resetGatewayRestartStateForInProcessRestart();
  resetGatewayTestState();
});

it(
  "holds autonomous work for a pending trial through authenticated restart RPC without pausing controls",
  { timeout: 60_000 },
  async () => {
    await withOpenClawTestState(
      { label: "activation-admission-rpc", env: createAuthorityGatewayTestEnv() },
      async (state) => {
        const token = "synthetic-activation-token";
        const { client, server } = await startGatewayWithClient({
          configPath: state.configPath,
          token,
          scopes: ["operator.admin"],
          cfg: {
            gateway: { mode: "local", auth: { mode: "token", token } },
            agents: {
              entries: { main: {} },
              defaults: { workspace: state.workspaceDir, skipBootstrap: true },
            },
            plugins: { enabled: false, slots: { memory: "none" } },
            cron: { enabled: false },
            update: { checkOnStart: false },
          },
        });
        const admitted = tryBeginGatewayRootWorkAdmission("existing-interactive-work");
        try {
          await server.startupSettled;
          setPreRestartDeferralCheck(() => 1);
          await client.request("gateway.restart.request", { reason: "update.run" });
          expect(isGatewayAutonomousWorkHeld()).toBe(false);
          resetGatewayRestartStateForInProcessRestart();
          await createTrialPending({
            runId: "prepared-rpc-trial",
            target: state.path("candidate"),
            previous: state.path("previous"),
            version: "2026.12.14",
            buildId: "synthetic-candidate",
          });
          await client.request("gateway.restart.request", { reason: "operator restart" });
          expect(isGatewayAutonomousWorkHeld()).toBe(true);
          await expect(client.request("sessions.list", {})).resolves.toBeDefined();
          await expect(client.request("gateway.restart.preflight", {})).resolves.toBeDefined();
          const chat = tryBeginGatewayRootWorkAdmission("ws:chat.send");
          expect(chat).not.toBeNull();
          chat?.release();
          resetGatewayRestartStateForInProcessRestart();
          expect(isGatewayAutonomousWorkHeld()).toBe(false);
        } finally {
          resetGatewayRestartStateForInProcessRestart();
          admitted?.release();
          await disconnectGatewayClient(client);
          await server.close({ reason: "activation admission proof finished" });
        }
      },
    );
  },
);
