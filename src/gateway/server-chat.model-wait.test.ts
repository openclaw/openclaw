import { expect, it, onTestFinished } from "vitest";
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
  await h.emit("run-wait", "run_status", offline, { seq: 5 });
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
  expect(h.agent().at(-1)?.[1]).toMatchObject({ stream: "run_status", data: offline, seq: 5 });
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
