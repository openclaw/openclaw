import { expect, it } from "vitest";
import type { CliDeps } from "../../cli/deps.types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { withLocalGatewayRequestScope } from "../local-request-context.js";
import { dispatchGatewayMethodInProcessRaw } from "../server-plugins.js";

it("rejects an agentId that only selects a configured agent after rewriting", async () => {
  const cfg: OpenClawConfig = {
    agents: { entries: { main: {}, work: { name: "Worker" } } },
  };
  await withOpenClawTestState({ scenario: "minimal" }, () =>
    withLocalGatewayRequestScope({ deps: {} as CliDeps, getRuntimeConfig: () => cfg }, async () => {
      const identity = (agentId: string) =>
        dispatchGatewayMethodInProcessRaw("agent.identity.get", { agentId });

      for (const agentId of ["work 中文", "   "]) {
        await expect(identity(agentId)).resolves.toMatchObject({
          ok: false,
          error: { code: "INVALID_REQUEST", message: `Unknown agent id "${agentId}"` },
        });
      }
      await expect(identity("WORK")).resolves.toMatchObject({
        ok: true,
        payload: { agentId: "work", name: "Worker" },
      });
    }),
  );
});
