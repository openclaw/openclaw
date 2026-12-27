import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import {
  ErrorCodes,
  errorShape,
  type ErrorShape,
} from "../../../../packages/gateway-protocol/src/index.js";
import { setVerbose } from "../../../global-state.js";
import {
  onInternalDiagnosticEvent,
  resetDiagnosticEventsForTest,
  waitForDiagnosticEventsDrained,
  type DiagnosticEventPayload,
} from "../../../infra/diagnostic-events.js";
import { resetLogger, setLoggerOverride } from "../../../logging/logger.js";
import { loggingState } from "../../../logging/state.js";
import type { GatewayRequestHandler } from "../../server-methods/types.js";
import {
  createDispatchTestHarness,
  createOperatorWsClient,
  requestFrame,
} from "./authenticated-request-dispatch.test-support.js";

beforeEach(() => {
  resetDiagnosticEventsForTest();
  setVerbose(false);
  setLoggerOverride({ level: "silent", consoleLevel: "info" });
});
afterEach(() => {
  resetDiagnosticEventsForTest();
  setLoggerOverride(null);
  loggingState.rawConsole = null;
  resetLogger();
});

async function dispatchFailure(
  method: string,
  handler?: GatewayRequestHandler,
  client = createOperatorWsClient(),
) {
  const events: DiagnosticEventPayload[] = [];
  onTestFinished(
    onInternalDiagnosticEvent((event) => events.push(event), { include: ["gateway.rpc"] }),
  );
  const sinks = { log: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  loggingState.rawConsole = sinks;
  const harness = createDispatchTestHarness({
    extraHandlers: handler ? { [method]: handler } : {},
  });
  harness.send.mockReturnValue({ kind: "sent", bytes: 64 });
  await harness.dispatcher.dispatch(requestFrame("req-1", method), client);
  await waitForDiagnosticEventsDrained();
  const responses = events.filter(
    (event) => event.type === "gateway.rpc" && event.phase === "response",
  );
  const responseLine = (fn: ReturnType<typeof vi.fn>) =>
    fn.mock.calls.map(([line]) => String(line)).filter((line) => line.includes("res"));
  return {
    responses,
    warnLines: responseLine(sinks.warn),
    infoLines: responseLine(sinks.log),
    handlerErrors: harness.logGateway.error.mock.calls.length,
    handlerDebugs: harness.logGateway.debug.mock.calls.length,
  };
}

const respondWith =
  (error: ErrorShape): GatewayRequestHandler =>
  ({ respond }) =>
    respond(false, undefined, error);

it.each([
  [ErrorCodes.UNAVAILABLE, "warnLines", "infoLines"],
  [ErrorCodes.INVALID_REQUEST, "infoLines", "warnLines"],
] as const)(
  "labels a registered method's %s response and logs it to %s",
  async (code, loggedTo, absentFrom) => {
    const result = await dispatchFailure(
      "sessions.create",
      respondWith(errorShape(code, "synthetic failure")),
    );
    expect(result.responses).toMatchObject([
      { method: "sessions.create", outcome: "error", errorCode: code },
    ]);
    expect(result[loggedTo]).toEqual([expect.stringContaining("sessions.create")]);
    expect(result[absentFrom]).toEqual([]);
  },
);

it("bounds unknown method names and non-protocol error codes", async () => {
  const unknown = await dispatchFailure("private.unregistered.method");
  expect(unknown.responses).toMatchObject([
    { method: "other", outcome: "error", errorCode: "INVALID_REQUEST" },
  ]);
  expect(JSON.stringify(unknown.responses)).not.toContain("private.unregistered");
  const custom = await dispatchFailure(
    "sessions.create",
    respondWith({ code: "PLUGIN_SPECIFIC_CODE", message: "custom" }),
  );
  expect(custom.responses).toMatchObject([{ method: "sessions.create", errorCode: "other" }]);
});

it.each([
  ["while the connection is open", false],
  ["after the connection closed", true],
] as const)(
  "does not raise a thrown handler failure %s to a warning",
  async (_state, disconnect) => {
    const client = createOperatorWsClient();
    const connection = new AbortController();
    client.connectionSignal = connection.signal;
    const result = await dispatchFailure(
      "sessions.create",
      () => {
        if (disconnect) {
          connection.abort();
        }
        throw new Error("Gateway requester profile changed");
      },
      client,
    );
    expect([result.handlerErrors, result.handlerDebugs]).toEqual(disconnect ? [0, 1] : [1, 0]);
    expect(result.responses).toMatchObject([
      { method: "sessions.create", outcome: "error", errorCode: "UNAVAILABLE" },
    ]);
    expect(result.warnLines).toEqual([]);
    expect(result.infoLines).toEqual([expect.stringContaining("sessions.create")]);
  },
);
