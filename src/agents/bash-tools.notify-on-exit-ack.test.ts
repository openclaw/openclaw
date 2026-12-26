import { afterEach, beforeEach, expect, it, vi, type MockInstance } from "vitest";
import { acknowledgeInternalToolResult } from "../../packages/agent-core/src/internal-hooks.js";
import { enqueueSessionEventForHost as enqueueSessionEvent } from "../auto-reply/reply/session-event-handoff.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../config/runtime-snapshot.js";
import { writeSessionEntry } from "../config/sessions/session-accessor.sqlite-entry-store.js";
import { listSessionPendingInputs } from "../config/sessions/session-pending-input-history.js";
import {
  consumeSelectedSystemEventEntries,
  enqueueSystemEventEntry,
  peekSystemEventEntries,
  resetSystemEventsForTest,
} from "../infra/system-events.js";
import * as gatewayWork from "../process/gateway-work-admission.js";
import { openOpenClawAgentDatabase } from "../state/openclaw-agent-db.js";
import { openOpenClawStateDatabase } from "../state/openclaw-state-db.js";
import {
  createOpenClawTestState,
  type OpenClawTestState,
} from "../test-utils/openclaw-test-state.js";
import { processSessionInstanceId } from "./bash-process-registry.js";
import { resetProcessRegistryForTests } from "./bash-process-registry.test-support.js";
import { startDeferredNotifyRun } from "./bash-tools.notify-on-exit-ack.test-support.js";
import { createProcessTool } from "./bash-tools.process.js";

const supervisorSpawnMock = vi.hoisted(() => vi.fn());
vi.mock("../auto-reply/reply/session-event-handoff.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../auto-reply/reply/session-event-handoff.js")>();
  return {
    ...actual,
    enqueueSessionEventForHost: vi.fn(actual.enqueueSessionEventForHost),
  };
});
// mock-isolation: Force deferred dispatch to test occurrence acknowledgment without model turns.
vi.mock("../auto-reply/dispatch.js", async () => {
  const { createDeferredExecDispatchMock } =
    await import("./bash-tools.exec-runtime.test-support.js");
  return createDeferredExecDispatchMock();
});
vi.mock("../infra/secure-random.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/secure-random.js")>()),
  generateSecureInt: vi.fn(() => 0),
}));
vi.mock("../process/supervisor/index.js", () => ({
  getProcessSupervisor: () => ({ spawn: supervisorSpawnMock }),
}));

const QUEUE_KEY = "agent:main:notify-ack";
const startNotifyRun = async (
  options: Partial<Parameters<typeof startDeferredNotifyRun>[0]> & { behindAnother?: true } = {},
) => {
  const { behindAnother, ...runOptions } = options;
  const turns = vi.mocked(enqueueSessionEvent).mock.results;
  const turnsBefore = turns.length;
  const process = await startDeferredNotifyRun({
    spawn: supervisorSpawnMock,
    sessionKey: QUEUE_KEY,
    agentId: "main",
    notifyDeliveryContext: { channel: "telegram", to: "-100123", threadId: 42 },
    ...runOptions,
  });
  await process.finish();
  const run = {
    id: process.run.session.id,
    context: `exec:${processSessionInstanceId(process.run.session)}`,
  };
  if (behindAnother) {
    return { ...run, receipt: undefined };
  }
  await vi.waitFor(() => expect(turns.length).toBeGreaterThan(turnsBefore), { timeout: 10_000 });
  const result = turns.at(-1);
  if (result?.type !== "return") {
    throw new Error("Expected an exec completion receipt");
  }
  await expect(result.value.accepted).resolves.toEqual({ ok: true });
  return { ...run, receipt: result.value };
};
const processTool = createProcessTool({
  agentId: "main",
  scopeKey: QUEUE_KEY,
  sessionKey: QUEUE_KEY,
});
const execute = (action: "poll" | "log" | "clear", sessionId: string) =>
  processTool.execute(`${action}-${sessionId}`, { action, sessionId });
const owedStates = async () =>
  (
    await listSessionPendingInputs({
      agentId: "main",
      sessionKey: QUEUE_KEY,
      sessionId: "main-origin",
    })
  ).items.map((row) => row.state);
const contexts = () => peekSystemEventEntries(QUEUE_KEY).map((event) => event.contextKey);

async function pollAndAcknowledge(sessionId: string, queued = peekSystemEventEntries(QUEUE_KEY)) {
  const result = await execute("poll", sessionId);
  expect(peekSystemEventEntries(QUEUE_KEY)).toEqual(queued);
  acknowledgeInternalToolResult(result);
}

let state: OpenClawTestState;
let continuation: MockInstance<typeof gatewayWork.runWithGatewayDetachedWorkContinuation>;
beforeEach(async () => {
  continuation = vi.spyOn(gatewayWork, "runWithGatewayDetachedWorkContinuation");
  state = await createOpenClawTestState({ layout: "state-only", prefix: "exec-occurrence-" });
  setRuntimeConfigSnapshot({ agents: { entries: { main: {}, research: {} } } });
  openOpenClawStateDatabase({ env: state.env });
  for (const [agentId, sessionKey] of [
    ["main", QUEUE_KEY],
    ["research", "global"],
  ] as const) {
    writeSessionEntry(openOpenClawAgentDatabase({ agentId, env: state.env }), sessionKey, {
      sessionId: `${agentId}-origin`,
      lifecycleRevision: "original-revision",
      updatedAt: Date.now(),
    });
  }
  vi.spyOn(Date, "now").mockReturnValue(Date.now());
});
afterEach(async () => {
  resetProcessRegistryForTests();
  resetSystemEventsForTest();
  await Promise.allSettled(
    continuation.mock.results.flatMap((result) => (result.type === "return" ? [result.value] : [])),
  );
  expect(gatewayWork.getActiveGatewayRootWorkCount()).toBe(0);
  vi.clearAllMocks();
  vi.restoreAllMocks();
  clearRuntimeConfigSnapshot();
  await state.cleanup();
});

it("keeps selected-agent global completions scoped to their owner", async () => {
  await startNotifyRun({
    sessionKey: "global",
    agentId: "research",
    notifyDeliveryContext: undefined,
  });

  expect(vi.mocked(enqueueSessionEvent).mock.lastCall?.[1]).toMatchObject({
    expectedTarget: { agentId: "research" },
  });
  expect(peekSystemEventEntries("agent:research:global")).toHaveLength(1);
  expect(peekSystemEventEntries("agent:main:global")).toEqual([]);
});

it("isolates identical completions across exact full-slug reuse", async () => {
  const first = await startNotifyRun();
  await execute("clear", first.id);
  enqueueSystemEventEntry("unrelated", { sessionKey: QUEUE_KEY, contextKey: "marker" });
  const second = await startNotifyRun({ behindAnother: true });

  expect(second.id).toBe(first.id);
  expect(second.context).not.toBe(first.context);
  // The second result waits for the turn that is reading the first.
  expect(contexts()).toEqual([first.context, "marker"]);
  expect(await owedStates()).toEqual(["queued", "queued"]);

  await pollAndAcknowledge(second.id);
  await vi.waitFor(async () => expect(await owedStates()).toEqual(["queued", "cancelled"]));
  expect(contexts()).toEqual([first.context, "marker"]);
  acknowledgeInternalToolResult(await execute("poll", second.id));
  expect(await owedStates()).toEqual(["queued", "cancelled"]);
  expect(contexts()).toEqual([first.context, "marker"]);
});

it("keeps an identical successor queued when an earlier consumer settles", async () => {
  const first = await startNotifyRun();
  const snapshot = peekSystemEventEntries(QUEUE_KEY);
  await pollAndAcknowledge(first.id, snapshot);
  await execute("clear", first.id);
  const successor = await startNotifyRun();
  expect(successor.id).toBe(first.id);
  await expect(first.receipt?.settled).resolves.toMatchObject({
    status: "cancelled",
    executionStarted: false,
  });
  expect(consumeSelectedSystemEventEntries(QUEUE_KEY, snapshot)).toEqual([]);
  const queued = peekSystemEventEntries(QUEUE_KEY);
  expect(queued).toHaveLength(1);
  expect(queued[0]?.id).not.toBe(snapshot[0]?.id);
  await pollAndAcknowledge(successor.id, queued);
  expect(peekSystemEventEntries(QUEUE_KEY)).toEqual([]);
});

it("keeps a finished completion through child reads until its own chat reads the log", async () => {
  const { id } = await startNotifyRun();
  const queued = peekSystemEventEntries(QUEUE_KEY);
  expect(queued).toHaveLength(1);

  const sessionKey = "agent:main:subagent:reader";
  writeSessionEntry(openOpenClawAgentDatabase({ agentId: "main", env: state.env }), sessionKey, {
    sessionId: "child-reader",
    updatedAt: Date.now(),
    parentSessionKey: QUEUE_KEY,
  });
  for (const [action, scopeKey] of [
    ["log", sessionKey],
    ["poll", QUEUE_KEY],
  ] as const) {
    const child = createProcessTool({ agentId: "main", scopeKey, sessionKey });
    const result = await child.execute(action, { action, sessionId: id });
    expect(result.details).toMatchObject({ status: "completed", exitCode: 0 });
    acknowledgeInternalToolResult(result);
    expect(peekSystemEventEntries(QUEUE_KEY)).toEqual(queued);
  }

  const log = await execute("log", id);
  expect(peekSystemEventEntries(QUEUE_KEY)).toEqual(queued);
  acknowledgeInternalToolResult(log);
  expect(peekSystemEventEntries(QUEUE_KEY)).toEqual([]);
  expect(log.content).toEqual([
    {
      type: "text",
      text: expect.stringMatching(/producer output\n\nProcess exited with code 0\.$/),
    },
  ]);
});
