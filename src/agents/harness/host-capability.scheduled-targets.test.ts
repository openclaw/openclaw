import { Type } from "typebox";
import { afterEach, expect, it, vi } from "vitest";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../../config/config.js";
import { resetAgentRunRegistryForTest } from "../../infra/agent-run-registry.js";
import { createOperationalRunInstanceRef } from "../operational-run-instance.js";
import { wrapToolWithSessionReadInvocationPolicy } from "../session-read-invocation-policy.js";
import { createOpenClawOnlyToolConstructionPlan } from "../test-helpers/tool-construction-plan.js";
import { withGatewayToolCallerIdentity } from "../tools/gateway-caller-context.js";
import { createAgentHarnessHostCapabilities } from "./host-capability.js";
import { createAdmittedHostCapabilityTestFixture } from "./host-capability.test-support.js";

const mocks = vi.hoisted(() => ({
  scheduledReadOnly: false,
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
    mocks.scheduledReadOnly
      ? { sessionReadAgentOnly: true }
      : owner?.operationalRunInstance
        ? mocks.targets.get(owner.operationalRunInstance)
        : undefined,
}));

const RUN_KEY = "agent:main:cron:job-1:run:run-session";
const PARENT_KEY = "agent:main:dashboard:parent";
const hosts: Array<Awaited<ReturnType<typeof createAdmittedHostCapabilityTestFixture>>> = [];

afterEach(() => {
  for (const host of hosts.splice(0)) {
    host.closeHost();
    host.closeAdmission();
  }
  mocks.scheduledReadOnly = false;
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

it("does not advertise a different scoped session as current", async () => {
  const host = await createAdmittedHostCapabilityTestFixture({
    runId: "run-other-history",
    agentId: "main",
    sessionId: "run-session",
    sessionKey: RUN_KEY,
    sessionReadScopeKey: PARENT_KEY,
    cwd: "/attempt/worktree",
    workspaceDir: "/workspace",
  });
  hosts.push(host);
  expect(host.hostCapabilities.canSearchCurrentSessionHistory?.(RUN_KEY)).toBe(false);
  expect(host.hostCapabilities.canSearchCurrentSessionHistory?.(PARENT_KEY)).toBe(false);
});

it.each([
  {
    sameOwner: true,
    localScope: undefined,
    inheritedScope: RUN_KEY,
    inheritedAgentOnly: false,
    allowed: true,
  },
  {
    sameOwner: true,
    localScope: undefined,
    inheritedScope: RUN_KEY,
    inheritedAgentOnly: true,
    allowed: false,
  },
  {
    sameOwner: true,
    localScope: PARENT_KEY,
    inheritedScope: RUN_KEY,
    inheritedAgentOnly: false,
    allowed: false,
  },
  {
    sameOwner: true,
    localScope: undefined,
    inheritedScope: PARENT_KEY,
    inheritedAgentOnly: false,
    allowed: false,
  },
  {
    sameOwner: false,
    localScope: undefined,
    inheritedScope: RUN_KEY,
    inheritedAgentOnly: false,
    allowed: false,
  },
])(
  "does not widen conflicting or foreign inherited scope: $sameOwner $localScope $inheritedScope",
  async ({ sameOwner, localScope, inheritedScope, inheritedAgentOnly, allowed }) => {
    const base = await createAdmittedHostCapabilityTestFixture({
      runId: "run-inherited-history",
      agentId: "main",
      sessionId: "run-session",
      sessionKey: RUN_KEY,
      sessionReadScopeKey: localScope,
      cwd: "/attempt/worktree",
      workspaceDir: "/workspace",
    });
    hosts.push(base);
    const owner = sameOwner
      ? base.admittedRunContext.operationalRunInstance
      : createOperationalRunInstanceRef("other-run");
    await withGatewayToolCallerIdentity(
      { agentId: "main", sessionKey: RUN_KEY, operationalRunInstance: owner },
      async () => {
        const tool = wrapToolWithSessionReadInvocationPolicy(
          {
            name: "history_scope_fixture",
            label: "History scope",
            description: "Test scope",
            parameters: Type.Object({}),
            execute: async () => {
              const host = createAgentHarnessHostCapabilities({
                attempt: base.attempt,
                pluginId: "codex",
              });
              try {
                expect(host.capabilities.canSearchCurrentSessionHistory?.(RUN_KEY)).toBe(allowed);
              } finally {
                host.close();
              }
              return { content: [], details: {} };
            },
          },
          { sessionReadScopeKey: inheritedScope, sessionReadAgentOnly: inheritedAgentOnly },
        );
        await tool.execute("scope", {});
      },
    );
  },
);

it.each([true, false])(
  "keeps the admitted history scope when scheduled targets change (restricted: %s)",
  async (restricted) => {
    mocks.scheduledReadOnly = restricted;
    const host = await createAdmittedHostCapabilityTestFixture({
      runId: "run-scoped-history",
      agentId: "main",
      sessionId: "run-session",
      sessionKey: RUN_KEY,
      cwd: "/attempt/worktree",
      workspaceDir: "/workspace",
    });
    hosts.push(host);
    const canSearch = host.hostCapabilities.canSearchCurrentSessionHistory;
    expect(canSearch?.(RUN_KEY)).toBe(!restricted);
    expect(canSearch?.(PARENT_KEY)).toBe(false);
    expect(canSearch?.(undefined)).toBe(false);
    mocks.scheduledReadOnly = !restricted;
    expect(canSearch?.(RUN_KEY)).toBe(!restricted);
  },
);
