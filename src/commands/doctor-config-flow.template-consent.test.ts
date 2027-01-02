import path from "node:path";
import { expect, it } from "vitest";
import { writeOpenClawConfig } from "../config/test-helpers.js";
import {
  prepareDoctorContext,
  withDoctorConfigMaintenance,
} from "./doctor-config-flow.test-support.js";
import { withDoctorConfigPreflightHome } from "./doctor-config-preflight.test-support.js";

it("prepares ordinary agent tool authority before offline Doctor checks", async () => {
  await withDoctorConfigPreflightHome(async (home) => {
    const configPath = await writeOpenClawConfig(home, {
      gateway: { mode: "local" },
      plugins: { slots: { memory: "none" } },
      agents: {
        entries: {
          main: {
            workspace: path.join(home, "workspace"),
            model: { primary: "openai/gpt-4.1" },
            tools: { profile: "full", allow: ["read", "session_status"] },
          },
        },
      },
    });
    await withDoctorConfigMaintenance(async () => {
      await using ctx = await prepareDoctorContext(configPath);
      const { resolveEffectiveToolPolicy } = await import("../agents/agent-tools.policy.js");
      expect(resolveEffectiveToolPolicy({ config: ctx.cfg, agentId: "main" }).agentPolicy).toEqual({
        allow: ["read", "session_status"],
      });
    });
  });
});
