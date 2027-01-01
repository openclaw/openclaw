import { afterEach, beforeEach, expect, it, onTestFinished } from "vitest";
import {
  ErrorCodes,
  errorShape,
  type ErrorShape,
} from "../../../../packages/gateway-protocol/src/index.js";
import {
  onInternalDiagnosticEvent,
  resetDiagnosticEventsForTest,
  waitForDiagnosticEventsDrained,
  type DiagnosticEventPayload,
} from "../../../infra/diagnostic-events.js";
import type { GatewayRequestHandler } from "../../server-methods/types.js";
import {
  createDispatchTestHarness,
  createOperatorWsClient,
  requestFrame,
} from "./authenticated-request-dispatch.test-support.js";

beforeEach(() => resetDiagnosticEventsForTest());
afterEach(() => resetDiagnosticEventsForTest());

async function dispatchFailure(method: string, handler?: GatewayRequestHandler) {
  const events: DiagnosticEventPayload[] = [];
  onTestFinished(
    onInternalDiagnosticEvent((event) => events.push(event), { include: ["gateway.rpc"] }),
  );
  const harness = createDispatchTestHarness({
    extraHandlers: handler ? { [method]: handler } : {},
  });
  harness.send.mockReturnValue({ kind: "sent", bytes: 64 });
  await harness.dispatcher.dispatch(requestFrame("req-1", method), createOperatorWsClient());
  await waitForDiagnosticEventsDrained();
  return events.filter((event) => event.type === "gateway.rpc" && event.phase === "response");
}

const respondWith =
  (error: ErrorShape): GatewayRequestHandler =>
  ({ respond }) =>
    respond(false, undefined, error);

it.each([ErrorCodes.UNAVAILABLE, ErrorCodes.INVALID_REQUEST])(
  "labels a registered method's %s response with its error code",
  async (code) => {
    const responses = await dispatchFailure(
      "sessions.create",
      respondWith(errorShape(code, "synthetic failure")),
    );
    expect(responses).toMatchObject([
      { method: "sessions.create", outcome: "error", errorCode: code },
    ]);
  },
);

it("labels a thrown handler failure as UNAVAILABLE", async () => {
  const responses = await dispatchFailure("sessions.create", () => {
    throw new Error("synthetic handler failure");
  });
  expect(responses).toMatchObject([
    { method: "sessions.create", outcome: "error", errorCode: "UNAVAILABLE" },
  ]);
});

it("bounds unknown method names and non-protocol error codes", async () => {
  const unknown = await dispatchFailure("private.unregistered.method");
  expect(unknown).toMatchObject([
    { method: "other", outcome: "error", errorCode: "INVALID_REQUEST" },
  ]);
  expect(JSON.stringify(unknown)).not.toContain("private.unregistered");
  const custom = await dispatchFailure(
    "sessions.create",
    respondWith({ code: "PLUGIN_SPECIFIC_CODE", message: "custom" }),
  );
  expect(custom).toMatchObject([{ method: "sessions.create", errorCode: "other" }]);
});
