import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { resetGatewayRestartStateForInProcessRestart } from "../../infra/restart.js";
import {
  isGatewayAutonomousWorkHeld,
  tryBeginGatewayRootWorkAdmission,
} from "../../process/gateway-work-admission.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { createTrialPending, resolvePrefix, writeTrial } from "../../update/store.js";
import { resetGatewayTestState } from "../gateway.test-support.js";
import { disconnectGatewayClient, startGatewayWithClient } from "../test-helpers.e2e.js";
import { createAuthorityGatewayTestEnv } from "../test-helpers.env.js";

afterEach(() => {
  resetGatewayRestartStateForInProcessRestart();
  resetGatewayTestState();
});

it(
  "keeps ordinary restarts metadata-independent and verifies prepared update activation through RPC",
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
          await client.request("gateway.restart.request", { reason: "update.run" });
          expect(isGatewayAutonomousWorkHeld()).toBe(false);
          resetGatewayRestartStateForInProcessRestart();
          const trial = await createTrialPending({
            runId: "prepared-rpc-trial",
            target: state.path("candidate"),
            previous: state.path("previous"),
            version: "2026.12.14",
            buildId: "synthetic-candidate",
          });
          await fs.writeFile(path.join(resolvePrefix(), "releases", ".trial"), "{not-json");
          try {
            await expect(
              client.request("gateway.restart.request", { reason: "operator restart" }),
            ).resolves.toMatchObject({ ok: true });
            expect(isGatewayAutonomousWorkHeld()).toBe(false);
            resetGatewayRestartStateForInProcessRestart();
            await expect(
              client.request("gateway.restart.request", { reason: "update.run" }),
            ).rejects.toThrow(/Cannot verify prepared update activation/);
            expect(isGatewayAutonomousWorkHeld()).toBe(false);
          } finally {
            await writeTrial(trial);
          }
          await client.request("gateway.restart.request", { reason: "operator restart" });
          expect(isGatewayAutonomousWorkHeld()).toBe(false);
          resetGatewayRestartStateForInProcessRestart();
          await client.request("gateway.restart.request", { reason: "update.run" });
          expect(isGatewayAutonomousWorkHeld()).toBe(true);
          await expect(client.request("sessions.list", {})).resolves.toBeDefined();
          await expect(client.request("gateway.restart.preflight", {})).resolves.toBeDefined();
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
