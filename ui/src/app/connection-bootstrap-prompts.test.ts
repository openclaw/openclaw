import { expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import { makeChatHost } from "../pages/chat/chat-host.test-support.ts";
import { requestChatSend } from "../pages/chat/chat-send-request.ts";
import {
  createConnectionBootstrapCoordinator,
  pendingReconnectDispatch,
} from "./connection-bootstrap.ts";
import {
  approval,
  client,
  createGatewayHarness,
  flushMicrotasks,
  type RequestFn,
} from "./overlays-access.test-support.ts";
import { createApplicationOverlays } from "./overlays.ts";
import { createQuestionHarness, requestedPayload } from "./question-prompt.test-support.ts";
import { refreshPendingQuestionsWithRetry } from "./question-prompt.ts";

const { createConnectedState } = createQuestionHarness();

it("recovers prompts missed offline after foreground dispatch but before ACK or reply", async () => {
  const bootstrap = createConnectionBootstrapCoordinator();
  const harness = createGatewayHarness(null, false);
  const ack = createDeferred<unknown>();
  const request = vi.fn<RequestFn>(async (method, _params, options) => {
    if (method === "chat.send") {
      options?.onSent?.("send");
      return ack.promise;
    }
    if (method === "exec.approval.list") {
      return [approval("missed", 1)];
    }
    if (method === "question.list") {
      return { questions: [requestedPayload()] };
    }
    return [];
  });
  const connection = client(request);
  const host = makeChatHost({ client: connection, sessionKey: "agent:main:main" });
  const overlays = createApplicationOverlays(harness.gateway, { connectionBootstrap: bootstrap });
  onTestFinished(() => {
    overlays.dispose();
    bootstrap.reset();
  });
  bootstrap.setForegroundRoute(host.sessionKey);
  bootstrap.setForegroundPane(host, {
    sessionKey: host.sessionKey,
    client: connection,
    ready: true,
    replyRunId: () => "new-input",
    unattemptedSend: () => true,
  });
  bootstrap.prioritizeReconnect(connection);
  bootstrap.synchronize({ client: connection, connected: true });
  harness.update({ client: connection, phase: "connected" });
  const { state } = createConnectedState(connection, null);
  refreshPendingQuestionsWithRetry(state, connection);
  await flushMicrotasks();
  const requests = () =>
    request.mock.calls
      .map(([m]) => m)
      .filter((method) => method === "chat.send" || method.endsWith(".list"));
  expect(requests()).toEqual([]);
  const send = requestChatSend(host, {
    message: "Follow up",
    runId: "new-input",
    requireIdle: true,
  });
  try {
    await vi.waitFor(() => {
      expect(requests()[0]).toBe("chat.send");
      expect(overlays.snapshot.approvalQueue.map((row) => row.id)).toEqual(["missed"]);
      expect(state.prompts.get("question-1")?.status).toBe("pending");
    });
    expect(bootstrap.foregroundReady).toBe(false);
  } finally {
    ack.resolve({ status: "started", runId: "new-input" });
    await send;
  }
});

it("keeps prompt recovery behind the successor when an unattempted head is discarded", async () => {
  const bootstrap = createConnectionBootstrapCoordinator();
  const harness = createGatewayHarness(null, false);
  const ack = createDeferred<unknown>();
  const request = vi.fn<RequestFn>(async (method, _params, options) => {
    if (method === "chat.send") {
      options?.onSent?.("send");
      return ack.promise;
    }
    if (method === "exec.approval.list") {
      return [approval("missed", 1)];
    }
    if (method === "question.list") {
      return { questions: [requestedPayload()] };
    }
    return [];
  });
  const connection = client(request);
  const host = makeChatHost({ client: connection, sessionKey: "agent:main:main" });
  const overlays = createApplicationOverlays(harness.gateway, { connectionBootstrap: bootstrap });
  onTestFinished(() => {
    overlays.dispose();
    bootstrap.reset();
  });
  let runId = "discarded-input";
  bootstrap.setForegroundRoute(host.sessionKey);
  bootstrap.setForegroundPane(host, {
    sessionKey: host.sessionKey,
    client: connection,
    ready: true,
    replyHost: host,
    replyRunId: () => runId,
    replyScope: () => ({ ownerKey: "account", sessionId: "physical" }),
    unattemptedSend: () => true,
  });
  bootstrap.prioritizeReconnect(connection);
  bootstrap.synchronize({ client: connection, connected: true });
  const firstDispatch = pendingReconnectDispatch(connection);
  expect(firstDispatch?.runId).toBe("discarded-input");
  let firstDispatchResult: boolean | undefined;
  void firstDispatch?.ready.then((result) => {
    firstDispatchResult = result;
  });
  harness.update({ client: connection, phase: "connected" });
  const { state } = createConnectedState(connection, null);
  refreshPendingQuestionsWithRetry(state, connection);
  await flushMicrotasks();
  runId = "successor-input";
  bootstrap.reconcileReply(host);
  await flushMicrotasks();
  expect(pendingReconnectDispatch(connection)?.runId).toBe("successor-input");
  expect(firstDispatchResult).toBeUndefined();
  expect(request.mock.calls.map(([method]) => method)).toEqual([]);

  const send = requestChatSend(host, {
    message: "Follow up",
    runId,
    requireIdle: true,
  });
  try {
    await vi.waitFor(() => {
      const methods = request.mock.calls.map(([method]) => method);
      expect(methods[0]).toBe("chat.send");
      expect(methods.filter((method) => method === "chat.send")).toHaveLength(1);
      expect(overlays.snapshot.approvalQueue.map((row) => row.id)).toEqual(["missed"]);
      expect(state.prompts.get("question-1")?.status).toBe("pending");
      expect(firstDispatchResult).toBe(true);
    });
    expect(bootstrap.foregroundReady).toBe(false);
  } finally {
    ack.resolve({ status: "started", runId });
    await send;
  }
});
