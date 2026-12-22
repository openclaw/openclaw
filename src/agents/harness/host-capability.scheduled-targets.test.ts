import { afterEach, expect, it, vi } from "vitest";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../../config/config.js";
import { resetAgentRunRegistryForTest } from "../../infra/agent-run-registry.js";
import { createOpenClawOnlyToolConstructionPlan } from "../test-helpers/tool-construction-plan.js";
import { createAdmittedHostCapabilityTestFixture } from "./host-capability.test-support.js";

const mocks = vi.hoisted(() => ({
  gatewayCalls: vi.fn<(method: string, params: Record<string, unknown>) => Promise<unknown>>(),
  targets: new WeakMap<
    object,
    { boardSessionKey: string; assertCurrent: () => void; sessionReadAgentOnly?: true }
  >(),
}));

vi.mock("../tools/in-process-gateway.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../tools/in-process-gateway.js")>()),
  callInProcessGatewayTool: (method: string, params: Record<string, unknown>) =>
    mocks.gatewayCalls(method, params),
}));
vi.mock("../../cron/execution-context-registry.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../cron/execution-context-registry.js")>()),
  readScheduledToolTargets: (owner?: { operationalRunInstance?: object }) =>
    owner?.operationalRunInstance ? mocks.targets.get(owner.operationalRunInstance) : undefined,
}));

const RUN_KEY = "agent:main:cron:job-1:run:run-session";
const PARENT_KEY = "agent:main:dashboard:parent";
const hosts: Array<Awaited<ReturnType<typeof createAdmittedHostCapabilityTestFixture>>> = [];

afterEach(() => {
  for (const host of hosts.splice(0)) {
    host.closeHost();
    host.closeAdmission();
  }
  resetAgentRunRegistryForTest();
  clearRuntimeConfigSnapshot();
});

async function readBoardThroughHost(targets?: {
  boardSessionKey: string;
  assertCurrent: () => void;
}) {
  setRuntimeConfigSnapshot({});
  mocks.gatewayCalls.mockReset();
  mocks.gatewayCalls.mockResolvedValue({ session: null, tabs: [], widgets: [] });
  const host = await createAdmittedHostCapabilityTestFixture({
    runId: `run-${targets ? "child" : "plain"}`,
    agentId: "main",
    sessionId: "run-session",
    sessionKey: RUN_KEY,
    cwd: "/attempt/worktree",
    workspaceDir: "/workspace",
  });
  hosts.push(host);
  if (targets) {
    mocks.targets.set(host.admittedRunContext.operationalRunInstance, targets);
  }
  const tools =
    (await host.hostCapabilities.createToolSurfaceAsync?.({
      sessionKey: RUN_KEY,
      runSessionKey: RUN_KEY,
      runtimeToolAllowlist: ["dashboard"],
      toolConstructionPlan: createOpenClawOnlyToolConstructionPlan(),
    })) ?? [];
  const dashboard = tools.find((tool) => tool.name === "dashboard");
  expect(dashboard).toBeDefined();
  await dashboard?.execute("read-board", { action: "read" });
  return mocks.gatewayCalls.mock.calls.find(([method]) => method === "board.get")?.[1];
}

it("points a Codex scheduled child's dashboard at its parent's board", async () => {
  const params = await readBoardThroughHost({
    boardSessionKey: PARENT_KEY,
    assertCurrent: () => {},
  });
  expect(params).toMatchObject({ sessionKey: PARENT_KEY });
});

it("keeps the run session's board for Codex runs without a scheduled context", async () => {
  expect(await readBoardThroughHost()).toMatchObject({ sessionKey: RUN_KEY });
});

it("does not offer history search recovery when the scheduled read policy forbids search", async () => {
  const host = await createAdmittedHostCapabilityTestFixture({
    runId: "run-scoped-history",
    agentId: "main",
    sessionId: "run-session",
    sessionKey: RUN_KEY,
    cwd: "/attempt/worktree",
    workspaceDir: "/workspace",
  });
  hosts.push(host);
  expect(host.hostCapabilities.canSearchCurrentSessionHistory?.(RUN_KEY)).toBe(true);
  expect(host.hostCapabilities.canSearchCurrentSessionHistory?.(PARENT_KEY)).toBe(false);
  expect(host.hostCapabilities.canSearchCurrentSessionHistory?.(undefined)).toBe(false);
  mocks.targets.set(host.admittedRunContext.operationalRunInstance, {
    boardSessionKey: PARENT_KEY,
    assertCurrent: () => {},
    sessionReadAgentOnly: true,
  });
  expect(host.hostCapabilities.canSearchCurrentSessionHistory?.(RUN_KEY)).toBe(false);
});
