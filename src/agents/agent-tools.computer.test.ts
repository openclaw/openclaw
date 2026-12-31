import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../config/io.js";
import { computerCapabilities } from "../gateway/desktop/computer.test-support.js";
import { createAdmittedHostCapabilityTestFixture } from "./harness/host-capability.test-support.js";
import { withSessionPlacementComputer } from "./session-placement-computer.js";
import { createOpenClawOnlyToolConstructionPlan } from "./test-helpers/tool-construction-plan.js";
import { loadGatewayComputerStatus } from "./tools/computer-tool-gateway.js";
import { listNodes } from "./tools/nodes-utils.js";

vi.mock("./tools/nodes-utils.js", async (original) => ({
  ...(await original<typeof import("./tools/nodes-utils.js")>()),
  listNodes: vi.fn(),
}));
vi.mock("./tools/computer-tool-gateway.js", async (original) => ({
  ...(await original<typeof import("./tools/computer-tool-gateway.js")>()),
  loadGatewayComputerStatus: vi.fn(),
}));

const directories = useAutoCleanupTempDirTracker(afterEach);

afterEach(() => {
  clearRuntimeConfigSnapshot();
  vi.unstubAllEnvs();
  vi.mocked(listNodes).mockReset();
  vi.mocked(loadGatewayComputerStatus).mockReset();
});

it.each([true, false])(
  "preserves a session-owned desktop's availability before serialization: %s",
  async (available) => {
    const config = { tools: { allow: ["computer"], codeMode: false, toolSearch: false } };
    const workspaceDir = directories.make("computer-assembly-");
    vi.stubEnv("OPENCLAW_STATE_DIR", workspaceDir);
    setRuntimeConfigSnapshot(config);
    const scope = {
      runId: "computer-run",
      agentId: "main",
      sessionKey: "agent:main:computer-session",
      sessionId: "computer-session",
      workspaceDir,
      config,
    };
    const host = await createAdmittedHostCapabilityTestFixture({ ...scope, cwd: workspaceDir });
    try {
      const tools = await withSessionPlacementComputer(
        {
          ...scope,
          isActive: () => true,
          bind: () =>
            available
              ? {
                  computerUse: computerCapabilities(
                    { id: "session", label: "Session", generation: "1" },
                    ["screenshot"],
                  ),
                  resolveNode: async () => ({ nodeId: "session-desktop" }),
                  invoke: async () => undefined,
                }
              : null,
        },
        () =>
          host.hostCapabilities.createToolSurfaceAsync!({
            ...scope,
            modelHasVision: true,
            toolConstructionPlan: createOpenClawOnlyToolConstructionPlan(),
          }),
      );
      const computer = tools.find((tool) => tool.name === "computer");
      if (available) {
        expect(computer?.parameters).toMatchObject({
          properties: { action: { enum: ["screenshot", "wait", "take_control"] } },
        });
        expect(computer?.parameters).not.toHaveProperty("properties.target");
      } else {
        expect(computer).toBeUndefined();
      }
      expect(listNodes).not.toHaveBeenCalled();
      expect(loadGatewayComputerStatus).not.toHaveBeenCalled();
    } finally {
      host.closeHost();
      host.closeAdmission();
    }
  },
);
