import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { GatewayContextResolver } from "../../../gateway/server-methods/types.js";
import {
  registerAgentRunContext,
  resetAgentRunRegistryForTest,
} from "../../../infra/agent-run-registry.js";
import { bindGatewayContextResolver } from "../../../plugins/runtime/gateway-context-binding.js";
import { createSubagentRunRecord } from "../../subagent-test-fixtures.test-helpers.js";
import { subagentRuns } from "./subagent-registry-memory.js";
import { noticeStalledSubagentRuns } from "./subagent-registry-stall-notice.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";

const mocks = vi.hoisted(() => ({
  waitingForCapacity: new Set<string>(),
  updatedAt: new Map<string, number>(),
  deliver: vi.fn(async (_params: { text: string; noticeId: string }) => ({
    delivered: true,
    path: "direct" as const,
  })),
}));

vi.mock("../../../infra/agent-run-capacity-wait.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../infra/agent-run-capacity-wait.js")>()),
  isAgentRunWaitingForCapacity: (runId: string) => mocks.waitingForCapacity.has(runId),
}));
vi.mock("./subagent-run-liveness.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./subagent-run-liveness.js")>()),
  isSubagentRunLive: () => true,
}));
vi.mock("./subagent-session-reconciliation.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./subagent-session-reconciliation.js")>()),
  loadSubagentSessionEntry: async (entry: { childSessionKey: string }) => ({
    updatedAt: mocks.updatedAt.get(entry.childSessionKey),
  }),
}));
vi.mock("./subagent-registry-deps.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./subagent-registry-deps.js")>()),
  loadSubagentAnnounceModule: async () => ({ deliverSubagentStallNotice: mocks.deliver }),
}));

const gatewayContext: GatewayContextResolver = () => undefined;

const MINUTE = 60_000;
const now = 100 * MINUTE;

function run(
  runId: string,
  overrides: Omit<Parameters<typeof createSubagentRunRecord>[0], "runId"> = {},
): SubagentRunRecord {
  const entry = createSubagentRunRecord({
    runId,
    label: runId,
    childSessionKey: `agent:main:subagent:${runId}`,
    createdAt: now - 30 * MINUTE,
    startedAt: now - 30 * MINUTE,
    ...overrides,
  });
  bindGatewayContextResolver(entry, gatewayContext);
  return entry;
}

async function tick(runs: SubagentRunRecord[]) {
  const detached: Promise<unknown>[] = [];
  const warn = vi.fn();
  await noticeStalledSubagentRuns({
    runs,
    now,
    runDetached: (_runId, _label, work) => detached.push(work()),
    warn,
  });
  await Promise.all(detached);
  return warn;
}

let authority: { requesterOrigin?: undefined; runWithRequester: () => never } | undefined;

beforeEach(() => {
  mocks.waitingForCapacity.clear();
  mocks.updatedAt.clear();
  mocks.deliver.mockClear();
  authority = { runWithRequester: () => expect.fail("no requester origin") };
  vi.spyOn(subagentRuns, "runWithCompletionBatchAuthority").mockImplementation((_batch, work) =>
    work(authority as never),
  );
});

describe("noticeStalledSubagentRuns", () => {
  it("sends one notice per requester listing queued and quiet children, once per run", async () => {
    mocks.waitingForCapacity.add("queued-long").add("queued-short");
    const runs = [
      run("queued-long", { createdAt: now - 5 * MINUTE }),
      run("queued-short", { createdAt: now - 4 * MINUTE }),
      run("quiet", { startedAt: now - 22 * MINUTE }),
      run("active", { startedAt: now - 40 * MINUTE }),
      run("collector", { collect: true }),
    ];
    mocks.updatedAt.set("agent:main:subagent:quiet", now - 16 * MINUTE);
    mocks.updatedAt.set("agent:main:subagent:active", now - 2 * MINUTE);

    expect((await tick(runs)).mock.calls).toEqual([]);

    expect(mocks.deliver).toHaveBeenCalledTimes(1);
    expect(mocks.deliver.mock.calls[0]?.[0]).toMatchObject({
      requesterSessionKey: "agent:main:main",
      noticeId: "subagent-stall:queued-long",
      text: [
        "2 subagent runs may be stalled. Nothing was stopped.",
        "- queued-long (run queued-long): queued and not started for 5m.",
        "- quiet (run quiet): no session activity for 16m, running 22m.",
        "Inspect: subagents list. Stop: subagents cancel <runId>. This notice is sent once per run.",
      ].join("\n"),
    });

    await tick(runs);
    expect(mocks.deliver).toHaveBeenCalledTimes(1);

    // A child that becomes quiet later still gets its own single notice.
    mocks.updatedAt.set("agent:main:subagent:active", now - 15 * MINUTE);
    await tick(runs);
    expect(mocks.deliver).toHaveBeenCalledTimes(2);
    expect(mocks.deliver.mock.calls[1]?.[0].text).toContain(
      "A subagent run may be stalled. Nothing was stopped.\n- active (run active): no session activity for 15m",
    );
  });

  it("treats a started child that waits for capacity again by its session activity", async () => {
    mocks.waitingForCapacity.add("requeued");
    registerAgentRunContext("requeued", { lifecycleStartedAt: now - 30 * MINUTE });
    onTestFinished(() => resetAgentRunRegistryForTest());
    mocks.updatedAt.set("agent:main:subagent:requeued", now - MINUTE);
    const runs = [run("requeued")];

    await tick(runs);
    expect(mocks.deliver).not.toHaveBeenCalled();

    mocks.updatedAt.set("agent:main:subagent:requeued", now - 15 * MINUTE);
    await tick(runs);
    expect(mocks.deliver.mock.calls[0]?.[0].text).toContain(
      "- requeued (run requeued): no session activity for 15m, running 30m.",
    );
  });

  it("sends nothing without the custody captured at spawn", async () => {
    authority = undefined;
    const runs = [run("restored", { startedAt: now - 20 * MINUTE })];

    await tick(runs);
    authority = { runWithRequester: () => expect.fail("no requester origin") };
    await tick(runs);

    expect(mocks.deliver).not.toHaveBeenCalled();
  });

  it("drops a label character instead of splitting an astral character at the limit", async () => {
    const runs = [
      run("long", { label: `${"x".repeat(138)}\u{1F9EA}tail`, startedAt: now - 20 * MINUTE }),
    ];
    mocks.updatedAt.set("agent:main:subagent:long", now - 15 * MINUTE);

    await tick(runs);
    expect(mocks.deliver.mock.calls[0]?.[0].text).toContain(
      `- ${"x".repeat(138)}… (run long): no session activity for 15m, running 20m.`,
    );
  });

  it("shows a label that ends flush with the limit in full, without the marker", async () => {
    const runs = [
      run("flush", { label: `${"x".repeat(138)}\u{1F9EA}`, startedAt: now - 20 * MINUTE }),
    ];
    mocks.updatedAt.set("agent:main:subagent:flush", now - 15 * MINUTE);

    await tick(runs);
    expect(mocks.deliver.mock.calls[0]?.[0].text).toContain(
      `- ${"x".repeat(138)}\u{1F9EA} (run flush): no session activity for 15m, running 20m.`,
    );
  });
});
