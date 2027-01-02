import { expect, it, onTestFinished } from "vitest";
import { registerAgentRunContext } from "../infra/agent-run-registry.js";
import { readChatRunProgressEvents } from "./server-chat-progress-snapshot.js";
import { createAgentEventTestHarness } from "./server-chat.agent-events.test-harness.js";

it("projects request-correlated model waits and clears across model calls", async () => {
  const h = createAgentEventTestHarness();
  onTestFinished(async () => {
    await h.handler.dispose();
    h.chatRunState.clear();
  });
  h.registerNamed("wait");
  await h.emit(
    "run-wait",
    "run_status",
    { phase: "waiting_for_model", reason: "slot" },
    { seq: 1 },
  );
  await h.emit("run-wait", "assistant", { text: "First", delta: "First" }, { seq: 2 });
  await h.emit(
    "run-wait",
    "run_status",
    { phase: "waiting_for_model", reason: "response" },
    { seq: 3 },
  );
  await h.emit("run-wait", "run_status", { phase: "starting_model" }, { seq: 4 });
  const offline = { phase: "retrying", message: "Waiting for network", reason: "offline" };
  const silent = { phase: "retrying", message: "Waiting for the AI service", reason: "silent" };
  await h.emit("run-wait", "run_status", silent, { seq: 5 });
  await h.emit("run-wait", "run_status", offline, { seq: 6 });
  expect(
    h
      .chat()
      .map(([, payload]) => payload)
      .filter((payload) => payload.state === "status"),
  ).toMatchObject([
    { runId: "client-wait", phase: "waiting_for_model", waitReason: "slot", seq: 1 },
    { runId: "client-wait", phase: "waiting_for_model", waitReason: "response", seq: 3 },
    { runId: "client-wait", phase: "starting_model", seq: 4 },
  ]);
  expect(h.agent().at(-1)?.[1]).toMatchObject({ stream: "run_status", data: offline, seq: 6 });
});

it("keeps the published setup phase while a device reconnects", async () => {
  const h = createAgentEventTestHarness();
  onTestFinished(async () => {
    await h.handler.dispose();
    h.chatRunState.clear();
  });
  h.registerNamed("wait");
  await h.emit(
    "run-wait",
    "run_status",
    { phase: "provisioning_environment", reason: "device" },
    { seq: 1 },
  );
  const [status] = h.chat().map(([, payload]) => payload);
  expect(status).toMatchObject({ state: "status", phase: "provisioning_environment", seq: 1 });
  expect(status).not.toHaveProperty("waitReason");
  expect(
    readChatRunProgressEvents(h.chatRunState.runs.get("client-wait")?.progressSnapshot),
  ).toMatchObject([{ data: { phase: "provisioning_environment", reason: "device" } }]);
});

it("marks a background wake when its run starts and keeps the mark for a reload", async () => {
  const h = createAgentEventTestHarness();
  onTestFinished(async () => {
    await h.handler.dispose();
    h.chatRunState.clear();
  });
  const starts = (name: string) =>
    [
      ...h.agent().map(([, payload]) => payload),
      ...(h.inFlight(`client-${name}`).events ?? []),
    ].filter(({ runId, stream }) => runId === `client-${name}` && stream === "lifecycle");
  for (const name of ["wake", "prompt"]) {
    h.registerNamed(name);
    registerAgentRunContext(`run-${name}`, {
      sessionKey: `session-${name}`,
      ...(name === "wake" ? { wakeSource: "exec" } : {}),
    });
    await h.emit(`run-${name}`, "lifecycle", { phase: "start", startedAt: 1 }, { seq: 1 });
    await h.emit(`run-${name}`, "assistant", { text: "Woken up.", delta: "Woken up." }, { seq: 2 });
  }
  expect(starts("wake").map(({ data }) => data)).toEqual([
    { phase: "start", startedAt: 1, continuation: { source: "exec" } },
    { phase: "start", startedAt: 1, continuation: { source: "exec" } },
  ]);
  expect(starts("prompt").map(({ data }) => data)).toEqual([{ phase: "start", startedAt: 1 }]);
});
