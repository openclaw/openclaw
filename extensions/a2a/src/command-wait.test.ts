import { createPluginRuntimeMock } from "openclaw/plugin-sdk/channel-test-helpers";
import { waitForCommandResumeV1 } from "openclaw/plugin-sdk/gateway-config-runtime";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveA2aChannelAccount } from "./accounts.js";
import { dispatchA2aInbound } from "./inbound.js";
import { sendA2aChannelText } from "./outbound.js";
import { setA2aChannelRuntime } from "./runtime.js";
import { A2aTaskStore } from "./task-store.js";
import { createTerminalStoreFixture } from "./task-store.test-support.js";

vi.mock("openclaw/plugin-sdk/gateway-config-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/gateway-config-runtime")>()),
  waitForCommandResumeV1: vi.fn(),
}));

type InboundParams = Parameters<typeof dispatchA2aInbound>[0];
type Resume = Awaited<ReturnType<typeof waitForCommandResumeV1>>;
type RunWait = Awaited<
  ReturnType<ReturnType<typeof createPluginRuntimeMock>["subagent"]["waitForRun"]>
>;

const cfg = { channels: { a2a: { peers: { hermes: { token: "test-token" } } } } };
const urlCfg = {
  channels: { a2a: { peers: { hermes: { token: "test-token", url: "https://hermes.test/a2a" } } } },
};
const stores: A2aTaskStore[] = [];
let runtime: ReturnType<typeof createPluginRuntimeMock>;
let resume: PromiseWithResolvers<Resume>;
let runWait: PromiseWithResolvers<RunWait>;

beforeEach(() => {
  runtime = createPluginRuntimeMock();
  setA2aChannelRuntime(runtime);
  resume = Promise.withResolvers();
  runWait = Promise.withResolvers();
  vi.mocked(waitForCommandResumeV1).mockReturnValue(resume.promise);
  vi.mocked(runtime.subagent.waitForRun).mockReturnValue(runWait.promise);
});
afterEach(async () => {
  vi.useRealTimers();
  for (const store of stores.splice(0)) {
    await store.stop();
  }
});

async function startTask(config: typeof cfg | typeof urlCfg = cfg, messageId = "m1") {
  const store = stores[0] ?? new A2aTaskStore(createTerminalStoreFixture());
  if (!stores.length) {
    stores.push(store);
  }
  const task = store.create("ctx", "hermes", messageId);
  store.start(task.id);
  let sessionKey = "";
  const params: InboundParams = {
    account: resolveA2aChannelAccount({ cfg: config }),
    config: {},
    channelRuntime: runtime.channel,
    store,
    taskId: task.id,
    contextId: "ctx",
    messageId,
    peerName: "hermes",
    text: "run it and answer",
  };
  vi.mocked(runtime.channel.inbound.dispatch).mockImplementation(async (turn) => {
    sessionKey = turn.route.sessionKey;
    turn.replyOptions?.onPreparedAgentRunStart?.({
      runId: `run-${messageId}`,
      transcriptStart: null,
    });
    await turn.delivery.deliver({ text: "waiting" }, { kind: "final" });
    turn.replyOptions?.onAgentRunTerminalOutcome?.("completed");
    return {
      admission: { kind: "dispatch" as const },
      dispatched: true,
      ctxPayload: turn.ctxPayload,
      routeSessionKey: turn.route.sessionKey,
      dispatchResult: { queuedFinal: true, counts: { tool: 0, block: 0, final: 1 } },
    };
  });
  await dispatchA2aInbound(params);
  await vi.waitFor(() => expect(waitForCommandResumeV1).toHaveBeenCalled());
  const send = (text: string) =>
    sendA2aChannelText({ cfg: config, to: "a2a:hermes", text, sessionKey });
  return { task, send, sessionKey };
}

const flush = () =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });

describe("A2A task that waits for a background command", () => {
  it("stores the resumed reply on the task of a peer without a url", async () => {
    const { task, send } = await startTask();
    await expect(send("early notice")).rejects.toThrow("no url configured");
    expect(task.status.state).toBe("TASK_STATE_WORKING");
    resume.resolve({ awaited: true, runId: "resumed" });
    await vi.waitFor(() => expect(runtime.subagent.waitForRun).toHaveBeenCalled());
    await expect(send("command answer")).resolves.toMatchObject({ to: "a2a:hermes" });
    expect(task).toMatchObject({
      status: { state: "TASK_STATE_COMPLETED" },
      artifacts: [{ parts: [{ text: "command answer" }] }],
    });
    await expect(send("second reply")).rejects.toThrow("no url configured");
  });

  it.each<[string, Resume]>([
    ["awaits no command", { awaited: false }],
    ["ends its commands without a resume", { awaited: true }],
  ])("keeps the waiting reply when the run %s", async (_label, result) => {
    const { task } = await startTask();
    resume.resolve(result);
    await vi.waitFor(() => expect(task.status.state).toBe("TASK_STATE_COMPLETED"));
    expect(task.artifacts).toMatchObject([{ parts: [{ text: "waiting" }] }]);
    expect(runtime.subagent.waitForRun).not.toHaveBeenCalled();
  });

  it.each<[string, RunWait, string]>([
    ["fails", { status: "error", error: "model failed", endedAt: 1 }, "model failed"],
    ["is stopped", { status: "timeout", stopReason: "aborted", endedAt: 1 }, "Agent run aborted"],
  ])("fails the task when the resumed run %s", async (_label, result, reason) => {
    const { task } = await startTask();
    resume.resolve({ awaited: true, runId: "resumed" });
    runWait.resolve(result);
    await vi.waitFor(() =>
      expect(task.status).toMatchObject({
        state: "TASK_STATE_FAILED",
        message: { parts: [{ text: reason }] },
      }),
    );
  });

  it("keeps the waiting reply when the resumed run sends nothing", async () => {
    const { task } = await startTask();
    vi.useFakeTimers({ toFake: ["setTimeout"], shouldAdvanceTime: true });
    resume.resolve({ awaited: true, runId: "resumed" });
    runWait.resolve({ status: "ok", endedAt: 1 });
    await vi.waitFor(() => expect(runtime.subagent.waitForRun).toHaveBeenCalled());
    await flush();
    expect(task.status.state).toBe("TASK_STATE_WORKING");
    await vi.advanceTimersByTimeAsync(15_000);
    await vi.waitFor(() => expect(task.status.state).toBe("TASK_STATE_COMPLETED"));
    expect(task.artifacts).toMatchObject([{ parts: [{ text: "waiting" }] }]);
  });

  it("gives a waiting task its waiting reply when another message arrives", async () => {
    const first = await startTask();
    resume.resolve({ awaited: true, runId: "resumed" });
    await vi.waitFor(() => expect(runtime.subagent.waitForRun).toHaveBeenCalled());
    resume = Promise.withResolvers();
    vi.mocked(waitForCommandResumeV1).mockReturnValue(resume.promise);
    await startTask(cfg, "m2");
    expect(first.task).toMatchObject({
      status: { state: "TASK_STATE_COMPLETED" },
      artifacts: [{ parts: [{ text: "waiting" }] }],
    });
    await expect(first.send("command answer")).rejects.toThrow("no url configured");
  });

  it("throws as without a wait when the task does not store the reply", async () => {
    const { task, send } = await startTask();
    resume.resolve({ awaited: true, runId: "resumed" });
    await vi.waitFor(() => expect(runtime.subagent.waitForRun).toHaveBeenCalled());
    await stores[0]!.fail(task.id, "stopped");
    await expect(send("command answer")).rejects.toThrow("no url configured");
  });

  it("does not hold the task of a peer with a url", async () => {
    vi.mocked(waitForCommandResumeV1).mockClear();
    const store = new A2aTaskStore(createTerminalStoreFixture());
    stores.push(store);
    const task = store.create("ctx", "hermes", "m1");
    store.start(task.id);
    vi.mocked(runtime.channel.inbound.dispatch).mockImplementation(async (turn) => {
      turn.replyOptions?.onPreparedAgentRunStart?.({ runId: "run", transcriptStart: null });
      await turn.delivery.deliver({ text: "waiting" }, { kind: "final" });
      expect(task.status.state).toBe("TASK_STATE_COMPLETED");
      return {
        admission: { kind: "dispatch" as const },
        dispatched: true,
        ctxPayload: turn.ctxPayload,
        routeSessionKey: turn.route.sessionKey,
        dispatchResult: { queuedFinal: true, counts: { tool: 0, block: 0, final: 1 } },
      };
    });
    await dispatchA2aInbound({
      account: resolveA2aChannelAccount({ cfg: urlCfg }),
      config: {},
      channelRuntime: runtime.channel,
      store,
      taskId: task.id,
      contextId: "ctx",
      messageId: "m1",
      peerName: "hermes",
      text: "run it and answer",
    });
    expect(task.artifacts).toMatchObject([{ parts: [{ text: "waiting" }] }]);
    expect(waitForCommandResumeV1).not.toHaveBeenCalled();
  });
});
