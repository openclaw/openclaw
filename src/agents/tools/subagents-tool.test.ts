import { beforeEach, describe, expect, it, vi } from "vitest";
import { createWorkerGatewayToolProxies } from "../../worker/worker-gateway-tools.js";
import { getAgentToolExecutionLocation } from "../agent-tool-metadata.js";
import { prepareCoreToolPolicy } from "../prepared-tool-surface.js";
import { createSubagentRunRecord } from "../subagent-test-fixtures.test-helpers.js";
import type { SubagentRunRecord } from "../subagents/registry/subagent-registry.types.js";
import { createToolSurfacePresentationForTest } from "../tool-surface-plan.test-support.js";
import { createSubagentsTool } from "./subagents-tool.js";

type GatewayClient = Parameters<typeof createWorkerGatewayToolProxies>[1];
const owner = vi.hoisted(() => ({
  runs: [] as SubagentRunRecord[],
  listeners: new Set<() => void>(),
  cancel: vi.fn(),
}));
vi.mock("../subagents/registry/subagent-control.js", () => ({
  DEFAULT_RECENT_MINUTES: 30,
  MAX_RECENT_MINUTES: 1440,
  resolveSubagentController: () => ({
    controllerSessionKey: "agent:main:main",
    controllerAgentId: "main",
    callerSessionKey: "agent:main:main",
    callerIsSubagent: false,
    controlScope: "children",
  }),
  buildControlledSubagentRunsReadContext: async () => ({ list: {} }),
  killSubagentRunAdmin: owner.cancel,
}));
vi.mock("../subagents/registry/subagent-control-scope.js", async (importOriginal) => {
  const { resolveSubagentController, resolveSubagentControllerIdentity } =
    await importOriginal<typeof import("../subagents/registry/subagent-control-scope.js")>();
  return {
    resolveSubagentController,
    resolveSubagentControllerIdentity,
    ensureSubagentControllerOwnsRun: () => undefined,
    listControlledSubagentRunFacts: (key: string) =>
      owner.runs.filter((entry) => entry.requesterSessionKey === key),
  };
});
vi.mock("../subagents/registry/subagent-registry-state.js", () => ({
  getSubagentSessionListReadSnapshotIdentity: () => "ready",
  prepareSubagentSessionListReadCache: async () => {},
  prepareSubagentRunsSnapshotForRunIds: async () => ({
    consume: (read: (snapshot: ReadonlyMap<string, SubagentRunRecord>) => unknown) => ({
      ready: true,
      value: read(new Map(owner.runs.map((entry) => [entry.runId, entry]))),
    }),
  }),
}));
vi.mock("../subagents/registry/subagent-registry-publication.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../subagents/registry/subagent-registry-publication.js")>();
  return {
    ...actual,
    subscribeSubagentRunChanges: ((phase, listener) => {
      if (phase === "projection") {
        return actual.subscribeSubagentRunChanges(phase, listener);
      }
      const wake = () => listener({ runIds: undefined, sessionKeys: undefined });
      owner.listeners.add(wake);
      return () => owner.listeners.delete(wake);
    }) satisfies typeof actual.subscribeSubagentRunChanges,
  };
});
vi.mock("../subagents/registry/subagent-list.js", () => ({
  readSubagentListSessionEntries: () => new Map(),
  buildSubagentList: () => ({
    total: owner.runs.length,
    active: [],
    recent: [],
    text: "native subagents",
  }),
}));
beforeEach(() => {
  owner.runs = [];
  owner.listeners.clear();
  owner.cancel.mockReset();
});
function run() {
  const entry = createSubagentRunRecord({
    runId: "native-one",
    childSessionKey: "agent:main:subagent:one",
    requesterSessionKey: "agent:main:main",
    requesterAgentId: "main",
    generation: 1,
  });
  owner.runs = [entry];
  return entry;
}
function tool() {
  return createSubagentsTool({ config: {}, agentId: "main", agentSessionKey: "agent:main:main" });
}
describe("subagents native run contract", () => {
  it("subscribes before reading and does not consume the completed result's delivery obligation", async () => {
    const entry = run();
    entry.delivery = { status: "pending" };
    const pending = tool().execute("wait", { action: "wait", runIds: [entry.runId] });
    expect(owner.listeners.size).toBe(1);
    entry.execution = { status: "terminal", endedAt: 100, outcome: { status: "ok" } };
    for (const emit of owner.listeners) {
      emit();
    }
    expect((await pending).details).toMatchObject({
      reason: "completed",
      completed: [entry.runId],
      runs: [{ runId: entry.runId, deliveryStatus: "pending" }],
    });
    expect(owner.listeners.size).toBe(0);
    expect(entry.delivery.status).toBe("pending");
  });
  it("rechecks wait ownership without disclosing revoked results and reports suspended delivery", async () => {
    const entry = run();
    const pending = tool().execute("wait", { action: "wait", runIds: [entry.runId] });
    entry.requesterSessionKey = "agent:other:main";
    entry.execution = {
      status: "terminal",
      endedAt: 100,
      outcome: { status: "error", error: "FORMER_CHILD_PRIVATE_RESULT" },
    };
    for (const emit of owner.listeners) {
      emit();
    }
    const revoked = await pending;
    expect(revoked.details).toMatchObject({
      reason: "unavailable",
      unavailable: [entry.runId],
      runs: [],
    });
    expect(JSON.stringify(revoked.details)).not.toContain("FORMER_CHILD_PRIVATE_RESULT");
    entry.requesterSessionKey = "agent:main:main";
    entry.delivery = { status: "suspended" };
    expect(
      (
        await tool().execute("attention", {
          action: "wait",
          runIds: [entry.runId],
          timeoutSeconds: 0,
        })
      ).details,
    ).toMatchObject({ reason: "attention", attention: [entry.runId] });
    expect(owner.cancel).not.toHaveBeenCalled();
  });
  it("zero-timeout and abort do not cancel execution", async () => {
    const entry = run();
    expect(
      (await tool().execute("wait", { action: "wait", runIds: [entry.runId], timeoutSeconds: 0 }))
        .details,
    ).toMatchObject({ reason: "timeout" });
    expect(tool().parameters).toMatchObject({
      properties: {
        timeoutSeconds: {
          description: expect.stringMatching(/integer.*0–60.*default: 30.*0.*snapshot/),
        },
      },
    });
    const controller = new AbortController();
    const pending = tool().execute(
      "wait",
      { action: "wait", runIds: [entry.runId] },
      controller.signal,
    );
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(owner.cancel).not.toHaveBeenCalled();
    expect(owner.listeners.size).toBe(0);
  });
  it("gives a worker's Gateway call enough time to outlive every wait it accepts", async () => {
    const nativeTool = tool();
    const location = getAgentToolExecutionLocation(nativeTool);
    const invokeGatewayTool = vi.fn<GatewayClient["invokeGatewayTool"]>(async () => ({
      type: "res",
      id: "response-1",
      ok: true,
      payload: { content: [] },
    }));
    const [proxy] = createWorkerGatewayToolProxies(
      {
        generation: "generation-1",
        presentation: createToolSurfacePresentationForTest(),
        policy: prepareCoreToolPolicy({}),
        tools: [
          {
            id: "tool-1",
            execution: "gateway",
            ...(location.kind === "gateway" && location.timeout
              ? { timeout: location.timeout }
              : {}),
            definition: {
              name: nativeTool.name,
              label: nativeTool.label,
              description: nativeTool.description,
              parameters: {},
            },
          },
        ],
      },
      { invokeGatewayTool, cancelGatewayTool: vi.fn<GatewayClient["cancelGatewayTool"]>() },
    );
    for (const timeoutSeconds of [undefined, 60]) {
      await proxy!.execute("wait", { action: "wait", runIds: ["run-1"], timeoutSeconds });
    }
    // Worker requests otherwise use a 30 s default, which a default wait races and longer waits lose.
    const [byDefault, atMaximum] = invokeGatewayTool.mock.calls.map((call) => call[1]?.timeoutMs);
    expect(byDefault).toBeGreaterThan(30_000);
    expect(atMaximum).toBeGreaterThan(60_000);
  });
  it("never lets a revoked controller selection cancel after an await", async () => {
    const entry = run();
    owner.cancel.mockImplementation(
      async (_params: unknown, control: { assertCurrent: () => void }) => {
        control.assertCurrent();
        owner.runs = [];
        await Promise.resolve();
        control.assertCurrent();
      },
    );
    await expect(
      tool().execute("cancel", { action: "cancel", runId: entry.runId }),
    ).rejects.toThrow("cancellation owner changed");
  });
});
