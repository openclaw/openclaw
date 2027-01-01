import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { RuntimeEnv } from "../runtime.js";
import { agentCliCommand } from "./agent-via-gateway.js";
import { createGatewayNormalCloseError } from "./agent-via-gateway.test-support.js";

const callGateway = vi.hoisted(() => vi.fn());
const config = vi.hoisted(() => ({
  agents: { defaults: { timeoutSeconds: 600 } },
  session: { mainKey: "main" },
}));

// mock-isolation: the CLI must dispatch with this fixture config, not the operator's.
vi.mock("../config/gateway-dispatch-config.js", () => ({
  readGatewayDispatchConfig: () => config,
  readGatewayDispatchConfigWithShellEnvFallback: async () => config,
}));
// mock-isolation: Gateway dispatch fixtures control runtime config without loading operator state.
vi.mock("../config/io.js", () => ({
  getRuntimeConfig: () => config,
  captureRuntimeConfigAsyncReader: () => async () => config,
  loadConfig: () => config,
}));
// mock-isolation: the fixture plays the Gateway's agent connection.
vi.mock("../gateway/call.js", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  callGateway,
}));

const runtime: RuntimeEnv = { log: vi.fn(), error: vi.fn(), exit: vi.fn() };
const jsonRuntime = { ...runtime, writeJson: vi.fn(), writeStdout: vi.fn() };
const runTo = () => agentCliCommand({ message: "hi", sessionKey: "agent:main:main" }, runtime);
let originalExitCode: NodeJS.Process["exitCode"];

beforeEach(() => {
  originalExitCode = process.exitCode;
  process.exitCode = undefined;
  vi.clearAllMocks();
  vi.stubEnv("OPENCLAW_GATEWAY_URL", "");
});

afterEach(() => {
  vi.unstubAllEnvs();
  process.exitCode = originalExitCode;
});

const yieldedTurn = {
  runId: "turn-1",
  status: "ok",
  result: {
    payloads: [],
    meta: { yielded: true, yieldAcknowledgment: "Checking with a helper." },
    acceptedSessionSpawns: [
      {
        runId: "child-1",
        childSessionKey: "agent:main:subagent:c1",
        expectsCompletionMessage: true,
      },
    ],
  },
};

function lifecycle(runId: string, sessionKey: string, phase: string) {
  return { event: "agent", payload: { runId, sessionKey, stream: "lifecycle", data: { phase } } };
}

function chatFinal(runId: string, sessionKey: string, text: string) {
  return {
    event: "chat",
    payload: {
      runId,
      sessionKey,
      state: "final",
      message: { role: "assistant", content: [{ type: "text", text }] },
    },
  };
}

type RunOutcomes = Record<string, Record<string, unknown>>;

function mockYieldedGatewayTurn(
  events: unknown[],
  runs: RunOutcomes,
  later: unknown[] = [],
  armed = () => expect(runtime.log).toHaveBeenCalledWith("Checking with a helper."),
) {
  const request = vi.fn(async (method: string, params: { runId: string }) => {
    expect(method).toBe("agent.wait");
    return (
      runs[params.runId] ??
      (params.runId === "turn-1"
        ? { runId: "turn-1", status: "ok", yielded: true }
        : { runId: params.runId, status: "timeout" })
    );
  });
  callGateway.mockImplementationOnce(async (value: unknown) => {
    const call = value as {
      onAccepted?: (payload: unknown) => void;
      onEvent?: (event: unknown) => void;
      onResponse?: (request: unknown, signal: AbortSignal, result: unknown) => Promise<void>;
    };
    call.onAccepted?.({ status: "accepted", runId: "turn-1", sessionKey: "agent:main:main" });
    for (const event of events) {
      call.onEvent?.(event);
    }
    let settled = false;
    const waiting = Promise.resolve(
      call.onResponse?.(request, new AbortController().signal, yieldedTurn),
    ).finally(() => {
      settled = true;
    });
    if (later.length) {
      await vi.waitFor(armed);
      await new Promise((resolve) => {
        setTimeout(resolve, 0);
      });
      expect(settled).toBe(false);
    }
    for (const event of later) {
      call.onEvent?.(event);
    }
    await waiting;
    return yieldedTurn;
  });
  return request;
}

it("prints only its accepted run's Gateway warnings on stderr without changing the JSON reply", async () => {
  const main = "agent:main:main";
  const notice = (runId: string, message: string) => ({
    event: "agent",
    payload: {
      runId,
      sessionKey: main,
      stream: "notice",
      data: { phase: "warning", message },
    },
  });
  const reply = { runId: "turn-1", status: "ok", result: { payloads: [{ text: "Finished." }] } };
  callGateway.mockImplementationOnce(async (request) => {
    request.onEvent(notice("turn-1", "Before acceptance."));
    request.onAccepted({ status: "accepted", runId: "turn-1", sessionKey: main });
    request.onEvent(notice("other-run", "Another turn's warning."));
    request.onEvent(notice("turn-1", "Check the sandbox.\u001b[2J"));
    expect(runtime.error).toHaveBeenCalledExactlyOnceWith("Check the sandbox.");
    return reply;
  });
  await agentCliCommand({ message: "hi", sessionKey: main, json: true }, jsonRuntime);
  expect(runtime.error).toHaveBeenCalledTimes(1);
  expect(jsonRuntime.writeJson).toHaveBeenCalledExactlyOnceWith(reply, 2);
});

it("prints a yielded turn's acknowledgment, then the reply its subagents settle", async () => {
  const main = "agent:main:main";
  const request = mockYieldedGatewayTurn(
    [
      lifecycle("other-run", main, "start"),
      chatFinal("other-run", main, "unrelated"),
      { event: "chat", payload: { runId: "other-run", sessionKey: main, state: "aborted" } },
      lifecycle("other-run", main, "end"),
      lifecycle("child-1", "agent:main:subagent:c1", "end"),
      lifecycle("settle-1", main, "start"),
      lifecycle("settle-1", main, "end"),
      lifecycle("settle-2", main, "start"),
      chatFinal("settle-2", main, "The helper says 17 × 19 = 323."),
      lifecycle("settle-2", main, "end"),
    ],
    {
      "turn-1": { runId: "turn-1", status: "ok", yielded: true },
      "other-run": { status: "error", stopReason: "rpc", endedAt: 2 },
      "settle-1": { runId: "settle-1", status: "ok", yielded: true },
      "settle-2": { runId: "settle-2", status: "ok", payloads: [{ text: "323" }] },
    },
  );

  await runTo();

  expect(request.mock.calls.map(([, params]) => params.runId)).toEqual([
    "turn-1",
    "turn-1",
    "settle-1",
    "settle-2",
  ]);
  expect(vi.mocked(runtime.log).mock.calls).toEqual([
    ["Checking with a helper."],
    ["The helper says 17 × 19 = 323."],
  ]);
  expect(runtime.error).not.toHaveBeenCalled();
  expect(process.exitCode).toBe(0);
});

const waitingOnCommand = {
  runId: "turn-1",
  status: "ok",
  result: {
    payloads: [],
    meta: { yielded: true, yieldAcknowledgment: "Waiting for the build." },
  },
};

function mockCommandYield(
  waits: unknown[],
  connection = new AbortController(),
  turn: object = waitingOnCommand,
) {
  const main = "agent:main:main";
  const request = vi.fn(async (method: string, _params: object) => {
    expect(method).toBe("agent.wait");
    const next = waits.shift();
    if (next instanceof Error) {
      throw next;
    }
    return next ?? new Promise(() => {});
  });
  callGateway.mockImplementationOnce(async (value: unknown) => {
    const call = value as {
      onAccepted?: (payload: unknown) => void;
      onEvent?: (event: unknown) => void;
      onResponse?: (request: unknown, signal: AbortSignal, result: unknown) => Promise<void>;
    };
    call.onAccepted?.({ status: "accepted", runId: "turn-1", sessionKey: main });
    for (const event of [
      lifecycle("turn-1", main, "start"),
      lifecycle("turn-1", main, "end"),
      lifecycle("heartbeat", main, "start"),
      chatFinal("heartbeat", main, "HEARTBEAT_OK"),
      lifecycle("heartbeat", main, "end"),
    ]) {
      call.onEvent?.(event);
    }
    await call.onResponse?.(request, connection.signal, turn);
    return turn;
  });
  return request;
}

const resumedRun = (runId: string, text: string) => ({
  runId,
  status: "ok",
  payloads: [{ text }],
  terminalReply: { disposition: "visible", text },
});

it("prints the reply of the run the Gateway names as resuming a command yield", async () => {
  const request = mockCommandYield([
    { runId: "turn-1", status: "timeout" },
    { runId: "wake-1", status: "ok", yielded: true },
    resumedRun("wake-2", "RESULT=42"),
  ]);

  await runTo();

  expect(request.mock.calls.map(([, params]) => params)).toEqual([
    { runId: "turn-1", resumed: true, timeoutMs: 0 },
    { runId: "turn-1", resumed: true, timeoutMs: 600_000 },
    { runId: "wake-1", resumed: true, timeoutMs: 600_000 },
  ]);
  expect(vi.mocked(runtime.log).mock.calls).toEqual([["Waiting for the build."], ["RESULT=42"]]);
  expect(runtime.error).not.toHaveBeenCalled();
  expect(process.exitCode).toBe(0);
});

it("keeps waiting on the named run when it outlasts one wait, then stops if it yields elsewhere", async () => {
  const request = mockCommandYield([
    { runId: "turn-1", status: "timeout" },
    { runId: "wake-1", status: "timeout" },
    { runId: "wake-1", status: "ok", yielded: true },
  ]);

  await runTo();

  expect(request.mock.calls.map(([, params]) => params)).toEqual([
    { runId: "turn-1", resumed: true, timeoutMs: 0 },
    { runId: "turn-1", resumed: true, timeoutMs: 600_000 },
    { runId: "wake-1", resumed: true, timeoutMs: 600_000 },
  ]);
  expect(runtime.error).toHaveBeenCalledExactlyOnceWith(
    "No reply came back to this command. If the agent answered, the reply is in session agent:main:main.",
  );
  expect(process.exitCode).toBe(0);
});

it("--json adds the resuming run's reply to the yielded turn's response", async () => {
  mockCommandYield([{ runId: "turn-1", status: "timeout" }, resumedRun("wake-1", "RESULT=42")]);

  await agentCliCommand({ message: "hi", sessionKey: "agent:main:main", json: true }, jsonRuntime);

  expect(jsonRuntime.writeJson).toHaveBeenCalledExactlyOnceWith(
    { ...waitingOnCommand, followUpPayloads: [{ text: "RESULT=42" }] },
    2,
  );
  expect(jsonRuntime.error).not.toHaveBeenCalled();
  expect(process.exitCode).toBe(0);
});

it.each([
  {
    label: "names no run that will resume it",
    wait: { runId: "turn-1", status: "ok", yielded: true },
  },
  {
    label: "does not support resumed waits",
    wait: new Error("invalid agent.wait params: at root: unexpected property 'resumed'"),
  },
])("returns after the acknowledgment when the Gateway $label", async ({ wait }) => {
  const request = mockCommandYield([wait]);

  await runTo();

  expect(request).toHaveBeenCalledTimes(1);
  expect(vi.mocked(runtime.log).mock.calls).toEqual([["Waiting for the build."]]);
  expect(runtime.error).not.toHaveBeenCalled();
  expect(process.exitCode).toBe(0);
});

it("reports a failed resumed wait instead of treating it as an older Gateway", async () => {
  mockCommandYield([new Error("agent run was not found")]);

  await runTo();

  expect(runtime.error).toHaveBeenCalledExactlyOnceWith(
    "The follow-up reply failed: the Gateway could not report it (agent run was not found). If the agent answers, the reply will be in session agent:main:main",
  );
  expect(process.exitCode).toBe(1);
});

it("follows the command's resumed run when the turn also started a subagent", async () => {
  const request = mockCommandYield(
    [{ runId: "turn-1", status: "timeout" }, resumedRun("wake-1", "RESULT=42")],
    undefined,
    {
      ...waitingOnCommand,
      result: {
        ...waitingOnCommand.result,
        acceptedSessionSpawns: yieldedTurn.result.acceptedSessionSpawns,
      },
    },
  );

  await runTo();

  expect(request).toHaveBeenCalledTimes(2);
  expect(vi.mocked(runtime.log).mock.calls).toEqual([["Waiting for the build."], ["RESULT=42"]]);
  expect(process.exitCode).toBe(0);
});

it("asks the named run again when its reply was not attached yet", async () => {
  const summary = { disposition: "visible", text: "RESULT=42 (shortened)" };
  const request = mockCommandYield([
    { runId: "wake-1", status: "ok", terminalReply: summary },
    resumedRun("wake-1", "RESULT=42 with the full report"),
  ]);

  await runTo();

  expect(request.mock.calls.map(([, params]) => params)).toEqual([
    { runId: "turn-1", resumed: true, timeoutMs: 0 },
    { runId: "wake-1", resumed: true, timeoutMs: 600_000 },
  ]);
  expect(vi.mocked(runtime.log).mock.calls).toEqual([
    ["Waiting for the build."],
    ["RESULT=42 with the full report"],
  ]);
  expect(process.exitCode).toBe(0);
});

it("--json gives the resumed run's full reply and media, not the shortened summary", async () => {
  const report = `${"line of the build report\n".repeat(250)}RESULT=42`;
  const payloads = [{ text: report, mediaUrls: ["file:///tmp/build-chart.png"] }];
  mockCommandYield([
    { runId: "turn-1", status: "timeout" },
    {
      runId: "wake-1",
      status: "ok",
      payloads,
      terminalReply: { disposition: "visible", text: `${report.slice(0, 4_095)}…` },
    },
  ]);

  await agentCliCommand({ message: "hi", sessionKey: "agent:main:main", json: true }, jsonRuntime);

  expect(jsonRuntime.writeJson).toHaveBeenCalledExactlyOnceWith(
    { ...waitingOnCommand, followUpPayloads: payloads },
    2,
  );
  expect(process.exitCode).toBe(0);
});

it("says where the reply is when the command ends without the Gateway naming a resumed run", async () => {
  mockCommandYield([
    { runId: "turn-1", status: "timeout" },
    { runId: "turn-1", status: "ok", yielded: true },
  ]);

  await runTo();

  expect(vi.mocked(runtime.log).mock.calls).toEqual([["Waiting for the build."]]);
  expect(runtime.error).toHaveBeenCalledExactlyOnceWith(
    "No reply came back to this command. If the agent answered, the reply is in session agent:main:main.",
  );
  expect(process.exitCode).toBe(0);
});

it("says the resumed reply still reaches the session when the connection drops", async () => {
  const connection = new AbortController();
  const request = mockCommandYield([{ runId: "turn-1", status: "timeout" }], connection);
  const running = runTo();
  await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(2));
  connection.abort();
  await running;

  expect(runtime.error).toHaveBeenCalledWith(
    "Stopped waiting. The agent's reply will still be added to session agent:main:main when it resumes.",
  );
  expect(process.exitCode).toBe(75);
});

it.each([
  { label: "--timeout 0 disables the turn's timeout", timeout: "0" },
  { label: "--timeout is omitted", timeout: undefined },
])("waits without a deadline when $label", async ({ timeout }) => {
  const main = "agent:main:main";
  mockYieldedGatewayTurn(
    [lifecycle("child-1", "agent:main:subagent:c1", "end")],
    { "settle-1": { runId: "settle-1", status: "ok" } },
    [
      lifecycle("settle-1", main, "start"),
      chatFinal("settle-1", main, "Done: 323."),
      lifecycle("settle-1", main, "end"),
    ],
  );
  const deadline = vi.spyOn(AbortSignal, "timeout");
  try {
    await agentCliCommand({ message: "hi", sessionKey: main, timeout }, runtime);
    expect(deadline).not.toHaveBeenCalled();
  } finally {
    deadline.mockRestore();
  }

  expect(runtime.log).toHaveBeenLastCalledWith("Done: 323.");
  expect(runtime.error).not.toHaveBeenCalled();
  expect(process.exitCode).toBe(0);
});

it("says where a yielded turn's result goes when the connection drops during the wait", async () => {
  const connection = new AbortController();
  callGateway.mockImplementationOnce(async (value: unknown) => {
    const request = value as {
      onAccepted?: (payload: unknown) => void;
      onResponse?: (request: unknown, signal: AbortSignal, result: unknown) => Promise<void>;
    };
    request.onAccepted?.({ status: "accepted", runId: "turn-1", sessionKey: "agent:main:main" });
    const waiting = request.onResponse?.(vi.fn(), connection.signal, yieldedTurn);
    connection.abort();
    await waiting;
    throw createGatewayNormalCloseError();
  });

  await runTo();

  expect(runtime.log).toHaveBeenCalledWith("Checking with a helper.");
  expect(runtime.error).toHaveBeenCalledWith(
    "Stopped waiting for the subagents. Their result will still be added to session agent:main:main.",
  );
  expect(process.exitCode).toBe(75);
});

const followUpFailure = (message: string) => ({
  ok: false,
  runId: "turn-1",
  origin: "gateway",
  error: { type: "cli_error", message },
});

it("reports a matching follow-up refusal without a lifecycle start", async () => {
  const main = "agent:main:main";
  const failure = (runId: string, sessionKey: string, ids: string[]) => {
    const event = lifecycle(runId, sessionKey, "error");
    return {
      ...event,
      payload: { ...event.payload, data: { phase: "error", subagentCompletionRunIds: ids } },
    };
  };
  const request = mockYieldedGatewayTurn(
    [
      lifecycle("child-1", "agent:main:subagent:c1", "end"),
      lifecycle("unrelated", main, "error"),
      failure("another-session", "agent:main:other", ["child-1"]),
      failure("another-child", main, ["child-2"]),
      failure("refused", main, ["child-2", "child-1"]),
    ],
    { refused: { status: "error", error: "No session slot was available", endedAt: 2 } },
  );
  await agentCliCommand({ message: "hi", sessionKey: main, json: true, timeout: "1" }, jsonRuntime);
  expect(request.mock.calls.map(([, params]) => params.runId)).toEqual(["turn-1", "refused"]);
  const message = "The follow-up reply failed: No session slot was available";
  expect(jsonRuntime.writeJson).toHaveBeenCalledExactlyOnceWith(followUpFailure(message), 2);
  expect(jsonRuntime.error).toHaveBeenCalledExactlyOnceWith(message);
  expect(process.exitCode).toBe(1);
});

it("reports Stop of the yielding run even if it arrives before the yield response", async () => {
  const sessionKey = "agent:main:main";
  mockYieldedGatewayTurn(
    [{ event: "chat", payload: { runId: yieldedTurn.runId, sessionKey, state: "aborted" } }],
    { "turn-1": { status: "error", stopReason: "rpc", endedAt: 2 } },
  );
  await agentCliCommand({ message: "hi", sessionKey, json: true, timeout: "1" }, jsonRuntime);
  const message = "The run in session agent:main:main was stopped. No follow-up reply will arrive.";
  expect(jsonRuntime.writeJson).toHaveBeenCalledExactlyOnceWith(followUpFailure(message), 2);
  expect(jsonRuntime.error).toHaveBeenCalledExactlyOnceWith(message);
  expect(process.exitCode).toBe(1);
});

it.each([
  {
    label: "the turn's response with the follow-up's payloads",
    phase: "end",
    run: { status: "ok", payloads: [{ text: "Done: 323." }] },
    json: { ...yieldedTurn, followUpPayloads: [{ text: "Done: 323." }] },
    stderr: undefined,
    exitCode: 0,
  },
  {
    label: "the turn's response alone when the follow-up's payloads cannot be read",
    phase: "end",
    run: { status: "ok", terminalReply: { disposition: "visible", text: "Done: 323." } },
    json: yieldedTurn,
    stderr:
      "The follow-up finished, but its reply could not be read. It is in session agent:main:main.",
    exitCode: 0,
  },
  {
    label: "the failure envelope when the follow-up fails",
    phase: "error",
    run: { status: "error", error: "provider down", endedAt: 2 },
    json: followUpFailure("The follow-up reply failed: provider down"),
    stderr: "The follow-up reply failed: provider down",
    exitCode: 1,
  },
  {
    label: "the failure envelope when the follow-up is aborted",
    phase: "end",
    run: { status: "timeout", stopReason: "rpc", endedAt: 2 },
    json: followUpFailure("The follow-up reply failed: the follow-up was aborted or timed out"),
    stderr: "The follow-up reply failed: the follow-up was aborted or timed out",
    exitCode: 1,
  },
])("--json waits for a yielded turn's follow-up, then writes $label", async (expected) => {
  const main = "agent:main:main";
  mockYieldedGatewayTurn(
    [lifecycle("child-1", "agent:main:subagent:c1", "end")],
    { "settle-1": { runId: "settle-1", ...expected.run } },
    [lifecycle("settle-1", main, "start"), lifecycle("settle-1", main, expected.phase)],
    () => expect(jsonRuntime.writeJson).not.toHaveBeenCalled(),
  );

  await agentCliCommand({ message: "hi", sessionKey: main, json: true }, jsonRuntime);

  expect(jsonRuntime.writeJson).toHaveBeenCalledExactlyOnceWith(expected.json, 2);
  expect(jsonRuntime.log).not.toHaveBeenCalled();
  expect(vi.mocked(jsonRuntime.error).mock.calls).toEqual(
    expected.stderr ? [[expected.stderr]] : [],
  );
  expect(process.exitCode).toBe(expected.exitCode);
});
