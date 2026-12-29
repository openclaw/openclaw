import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { expect, onTestFinished, test, vi } from "vitest";
import { appendTranscriptMessage } from "../config/sessions/session-accessor.js";
import { waitForSessionTranscriptProjection } from "../config/sessions/session-transcript-reconcile.js";
import * as workerRuntime from "../config/sessions/session-transcript-worker-runtime.js";
import {
  onTrustedInternalDiagnosticEvent,
  waitForDiagnosticEventsDrained,
  type DiagnosticEventPayload,
} from "../infra/diagnostic-events.js";
import { markTrustedOtelDiagnosticListener } from "../infra/diagnostic-otel-listener-provenance.js";
import {
  createDiagnosticTraceContext,
  formatDiagnosticTraceparent,
} from "../infra/diagnostic-trace-context.js";
import { startGatewayServerHarness, type GatewayServerHarness } from "./server.e2e-ws-harness.js";
import { loadGatewaySessionEntryReadOnlyAsync } from "./session-utils-store.js";
import { installGatewayTestHooks, onceMessage, rpcReq } from "./test-helpers.js";

let harness: GatewayServerHarness;
installGatewayTestHooks({
  scope: "suite",
  setup: async () => {
    harness = await startGatewayServerHarness();
  },
  cleanup: async () => harness?.close(),
});

type PhaseEvent = Extract<DiagnosticEventPayload, { type: "diagnostic.phase.completed" }>;
type HandlerEvent = Extract<DiagnosticEventPayload, { type: "gateway.rpc"; phase: "handler" }>;

async function setup(name: string) {
  const { ws } = await harness.openClient();
  const sessionKey = `agent:main:${name}`;
  expect((await rpcReq(ws, "sessions.create", { key: sessionKey, agentId: "main" })).ok).toBe(true);
  const stored = await loadGatewaySessionEntryReadOnlyAsync(sessionKey, { agentId: "main" });
  assert(stored.entry?.sessionId);
  const scope = {
    agentId: "main",
    sessionKey,
    sessionId: stored.entry.sessionId,
    storePath: stored.storePath,
  };
  await appendTranscriptMessage(scope, {
    eventId: "reply",
    message: { role: "assistant", content: "Private reply text" },
  });
  await waitForSessionTranscriptProjection(scope);

  const phases: PhaseEvent[] = [];
  const handlers: HandlerEvent[] = [];
  onTestFinished(
    onTrustedInternalDiagnosticEvent(
      markTrustedOtelDiagnosticListener((event: DiagnosticEventPayload) => {
        if (
          event.type === "diagnostic.phase.completed" &&
          event.name.startsWith("session.history.")
        ) {
          phases.push(event);
        } else if (
          event.type === "gateway.rpc" &&
          event.phase === "handler" &&
          event.method === "chat.history"
        ) {
          handlers.push(event);
        }
      }),
      { include: ["diagnostic.phase.completed", "gateway.rpc"] },
    ),
  );
  const trace = createDiagnosticTraceContext();
  const readTraced = async (params: { limit?: number; cursor?: string } = {}) => {
    const id = randomUUID();
    const reply = onceMessage<{
      type: string;
      id: string;
      ok: boolean;
      payload?: { olderCursor?: string };
    }>(ws, (message) => message.type === "res" && message.id === id);
    ws.send(
      JSON.stringify({
        type: "req",
        id,
        method: "chat.history",
        params: { sessionKey, ...params },
        traceparent: formatDiagnosticTraceparent(trace),
      }),
    );
    const received = await reply;
    await waitForDiagnosticEventsDrained();
    return received;
  };
  return { ws, scope, sessionKey, trace, phases, handlers, readTraced };
}

function expectOrderedPhases(
  phases: PhaseEvent[],
  traceId: string,
  outcome: "ok" | "error",
  read = "rpc",
) {
  expect(phases.map(({ name, details }) => [name, details?.read, details?.outcome])).toEqual([
    ["session.history.wait_before", read, outcome],
    ["session.history.read", read, outcome],
    ["session.history.wait_after", read, outcome],
  ]);
  expect(phases.slice(1).map((phase) => phase.startedAt)).toEqual(
    phases.slice(0, -1).map((phase) => phase.endedAt),
  );
  for (const phase of phases) {
    expect(phase.trace?.traceId).toBe(traceId);
    // A worker clock with its own zero point would make one of the waits negative.
    expect(phase.durationMs).toBeGreaterThanOrEqual(0);
  }
  expect(JSON.stringify(phases)).not.toContain("Private");
}

test("splits a traced chat.history read into its waits and the worker read", async () => {
  const { trace, phases, handlers, readTraced } = await setup("spans-ok");
  expect(await readTraced()).toMatchObject({ ok: true });
  expectOrderedPhases(phases, trace.traceId, "ok");
  expect(handlers).toHaveLength(1);
  const [handler] = handlers;
  expect(handler?.reply).toEqual({ type: "page", bytes: expect.any(Number) });
  const split = phases.reduce((total, phase) => total + (phase.durationMs ?? 0), 0);
  expect(split).toBeLessThanOrEqual(handler!.durationMs + 1);
});

test("tells the ownership read of an older page apart from the page read", async () => {
  const { scope, trace, phases, readTraced } = await setup("spans-older-page");
  await appendTranscriptMessage(scope, {
    eventId: "latest",
    message: { role: "assistant", content: "Private latest text" },
  });
  await waitForSessionTranscriptProjection(scope);
  const cursor = (await readTraced({ limit: 1 })).payload?.olderCursor;
  assert(cursor);
  phases.length = 0;
  expect(await readTraced({ cursor })).toMatchObject({ ok: true });
  expect(phases).toHaveLength(6);
  for (const read of ["transcript-binding", "rpc"]) {
    const phasesOfRead = phases.filter((phase) => phase.details?.read === read);
    expectOrderedPhases(phasesOfRead, trace.traceId, "ok", read);
  }
});

test("closes the spans when the worker read fails", async () => {
  const { trace, phases, readTraced } = await setup("spans-error");
  const openReader = workerRuntime.withSessionHistoryWorkerDatabase;
  const broken = vi
    .spyOn(workerRuntime, "withSessionHistoryWorkerDatabase")
    .mockImplementation((target, operation, lane) =>
      openReader(
        target,
        (owner) =>
          operation({
            ...owner,
            run: (prepare, ...rest) =>
              owner.run(
                () => {
                  const input = prepare();
                  if (!input.timed) {
                    return input;
                  }
                  // The real worker receives the traced read without its parameters and fails on it.
                  const incomplete = structuredClone(input);
                  Reflect.set(incomplete.request, "params", null);
                  return incomplete;
                },
                ...rest,
              ),
          }),
        lane,
      ),
    );
  onTestFinished(() => broken.mockRestore());
  expect(await readTraced()).toMatchObject({ ok: false });
  expectOrderedPhases(phases, trace.traceId, "error");
});

test("traces the read of a request that brings no browser trace", async () => {
  const { ws, sessionKey, trace, phases, handlers } = await setup("spans-gateway-trace");
  expect(await rpcReq(ws, "chat.history", { sessionKey })).toMatchObject({ ok: true });
  await waitForDiagnosticEventsDrained();
  const request = handlers[0]?.trace;
  assert(request?.spanId);
  expect(request.parentSpanId).toBeUndefined();
  expect(phases[0]?.trace).toEqual(request);
  expect(request.traceId).not.toBe(trace.traceId);
  expectOrderedPhases(phases, request.traceId, "ok");
});
