import { afterEach, expect, it, vi } from "vitest";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { updateExecApprovals } from "../../infra/exec-approvals-store.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { withPreparedToolConstruction } from "../tool-construction-preparation.js";
import * as callerScope from "./gateway-caller-context.js";
import { callInProcessGatewayTool } from "./in-process-gateway.js";
import { createOpenClawDelegateToolsForRunAsync } from "./openclaw-delegate-tool.js";
// mock-isolation: Observe the real delegate's proposal admission without applying privileged changes.
vi.mock("./in-process-gateway.js", () => ({ callInProcessGatewayTool: vi.fn() }));
const callGateway = vi.mocked(callInProcessGatewayTool);
afterEach(() => {
  callGateway.mockReset();
  clearRuntimeConfigSnapshot();
});
it.each(["inferred", "full", "standing"] as const)(
  "captures the current host floor for a fresh delegated proposal (%s)",
  (mode) =>
    withOpenClawTestState({ scenario: "minimal" }, async () => {
      const config: OpenClawConfig = {
        tools: {
          exec: { host: "gateway" },
          ...(mode === "standing" ? { openclaw: { autoApproveChanges: true } } : {}),
        },
      };
      setRuntimeConfigSnapshot(config);
      await updateExecApprovals({
        update: {
          kind: "replace",
          file: { version: 1, defaults: { security: "full", ask: "off" } },
        },
      });
      const [tool] = await withPreparedToolConstruction(config, {}, (prepared) =>
        createOpenClawDelegateToolsForRunAsync(
          {
            sessionAgentId: "main",
            runSessionKey: "agent:main:approval-policy",
            config,
            delegationExecAuthority: () => "gateway-host",
            ...(mode === "full" ? { execSession: { permissionMode: "full" } } : {}),
          },
          prepared,
        ),
      );
      await updateExecApprovals({
        update: {
          kind: "replace",
          file: { version: 1, defaults: { security: "deny", ask: "always" } },
        },
      });
      callGateway.mockImplementation(async () => {
        const caller = callerScope.getGatewayToolCallerIdentity();
        // Starting the retained tool consumes its captured posture. The separate
        // fresh proposal admission is the only consumer of the new host floor.
        expect(caller?.fullPermission).toBe(true);
        const admission = Promise.resolve().then(() => caller?.assertAutoApproveChangesCurrent?.());
        if (mode === "inferred") {
          await expect(admission).rejects.toThrow("effective authority");
        } else {
          await expect(admission).resolves.toBeUndefined();
        }
        return { reply: "Approval policy observed." };
      });
      await tool!.execute("fresh-proposal", { message: "Change logging." });
    }),
);
