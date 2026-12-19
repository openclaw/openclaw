import { expect, test } from "vitest";
import {
  type UpdateRunResult,
  type UpdateRunsListResult,
  validateUpdateRunResult,
} from "../../packages/gateway-protocol/src/index.js";
import { runQaGatewayFixture } from "../../test/helpers/qa-gateway-cleanup.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { disconnectGatewayClient, startGatewayWithClient } from "./test-helpers.e2e.js";
import { KERNEL_TEST_ENV } from "./test-helpers.env.js";

test("validates a real Gateway refusal without creating an update run", async () => {
  await withOpenClawTestState(
    {
      label: "update-run-response",
      env: {
        ...KERNEL_TEST_ENV,
        OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1",
        // Do not inherit an external update manager or launcher from the test host.
        OCM_SELF: undefined,
        OPENCLAW_LAUNCHER_IPC: undefined,
        // Keep any unexpected admission fallthrough from starting an update.
        OPENCLAW_NO_RESPAWN: "1",
      },
    },
    async (state) => {
      const token = "synthetic-update-refusal-token";
      let gateway: Awaited<ReturnType<typeof startGatewayWithClient>> | undefined;
      await runQaGatewayFixture(
        async () => {
          gateway = await startGatewayWithClient({
            configPath: state.configPath,
            token,
            scopes: ["operator.admin"],
            cfg: {
              agents: { defaults: { workspace: state.workspaceDir } },
              gateway: { auth: { mode: "token", token } },
              discovery: { mdns: { mode: "off" } },
              update: { checkOnStart: false, auto: { enabled: false } },
            },
          });
          const before = await gateway.client.request<UpdateRunsListResult>("update.runs.list", {});
          expect(before.runs).toEqual([]);

          const response = await gateway.client.request<UpdateRunResult>("update.run", {
            // This identity cannot match the running source/package installation.
            checkout: { packageRoot: state.path("different-installation") },
          });
          expect(response).toMatchObject({
            runId: null,
            ok: false,
            code: "installation-mismatch",
            result: { status: "skipped", reason: "installation-mismatch" },
          });
          const valid = validateUpdateRunResult(response);
          expect(valid, JSON.stringify(validateUpdateRunResult.errors)).toBe(true);
          const after = await gateway.client.request<UpdateRunsListResult>("update.runs.list", {});
          expect(after).toEqual(before);
          console.info("Gateway update refusal proof:", {
            code: response.code,
            runId: response.runId,
            ok: response.ok,
            schemaValid: valid,
            runsBefore: before.runs.length,
            runsAfter: after.runs.length,
          });
        },
        () => gateway && disconnectGatewayClient(gateway.client),
        () => gateway?.server.close(),
      );
    },
  );
});
