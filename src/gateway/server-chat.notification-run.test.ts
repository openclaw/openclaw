import { afterEach, expect, it, vi } from "vitest";
import { clearAgentRunContext, registerAgentRunContext } from "../infra/agent-run-registry.js";
import { resolveEventNotificationIntent } from "./notification-intent.js";
import { createAgentEventTestHarness } from "./server-chat.agent-events.test-harness.js";

// mock-isolation: the terminal path reads runtime config, which is not under test.
vi.mock("../config/io.js", () => ({ getRuntimeConfig: () => ({}) }));
// mock-isolation: the terminal path reads session rows from the store worker, not under test.
vi.mock("./session-utils-store-worker.js", () => ({ loadGatewaySessionRow: () => null }));

afterEach(() => {
  clearAgentRunContext("run-managed-media");
  clearAgentRunContext("run-committed-final");
});

it("marks a media-only reply as replied on its notification facts", async () => {
  registerAgentRunContext("run-managed-media", { sessionKey: "session-managed-media" });
  const h = createAgentEventTestHarness();
  h.registerNamed("managed-media");
  await h.emit(
    "run-managed-media",
    "assistant",
    {
      text: "MEDIA:./attachment-catalog-tiny/demo.jpg",
      managedMediaUrls: ["./attachment-catalog-tiny/demo.jpg"],
    },
    { seq: 1 },
  );
  await h.emit(
    "run-managed-media",
    "lifecycle",
    {
      phase: "end",
      stopReason: "stop",
      assistantTranscriptMessageId: "saved-media",
    },
    { seq: 2 },
  );
  const [, payload, opts] = h.chat().at(-1)!;
  expect(payload).toMatchObject({ state: "final", message: undefined });
  expect(opts?.notificationRun).toMatchObject({
    automation: false,
    replied: true,
    completionMessageId: "id:saved-media",
  });
  expect(
    resolveEventNotificationIntent("chat", payload, { ...opts, agentId: "main" })?.completion,
  ).toMatchObject({
    runId: "client-managed-media",
    messageId: "id:saved-media",
  });
});

it("publishes the committed final identity for completion notifications", async () => {
  const runId = "run-committed-final";
  registerAgentRunContext(runId, { sessionKey: "session-committed-final" });
  const h = createAgentEventTestHarness();
  h.registerNamed("committed-final");
  await h.emit(runId, "assistant", { text: "Final reply" }, { seq: 1 });
  await h.emit(
    runId,
    "lifecycle",
    { phase: "end", stopReason: "stop", assistantTranscriptMessageId: "saved-final" },
    { seq: 2 },
  );
  expect(h.chat().at(-1)?.[1]).toMatchObject({
    state: "final",
    message: { __openclaw: { id: "saved-final", runId: "client-committed-final" } },
  });
});
