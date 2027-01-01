import fs from "node:fs";
import { describe, expect, it } from "vitest";
import { GatewayPendingRequests } from "../../packages/gateway-client/src/pending-request.js";
import {
  type RequestFrame,
  validateNodeInvokeProgressParams,
  validateNodeInvokeResultParams,
} from "../../packages/gateway-protocol/src/index.js";
import type fixtureData from "../../test/fixtures/node-invoke-lifecycle-contract.json";
import { buildNodeInvokeRequest, serializeNodeEvent } from "../gateway/node-invoke-request.js";
import { MAX_PAYLOAD_BYTES } from "../gateway/payload-limits.js";
import { createNodeInvokeResponder, type NodeHostClient } from "../node-host/client.js";
import {
  coerceNodeInvokeCancelPayload,
  coerceNodeInvokeInputPayload,
  coerceNodeInvokePayload,
} from "../node-host/invoke-payload.js";
import { createNodeInvokeProgressWriter } from "../node-host/node-invoke-progress.js";
import {
  createDiagnosticTraceContext,
  runWithDiagnosticTraceContext,
} from "./diagnostic-trace-context.js";
import { registerDiagnosticTracePropagationBridge } from "./diagnostic-trace-propagation.js";

const fixture: typeof fixtureData = JSON.parse(
  fs.readFileSync(
    new URL("../../test/fixtures/node-invoke-lifecycle-contract.json", import.meta.url),
    "utf8",
  ),
);

const traceparent = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";

function tracedInvocation(payload: unknown, maxBytes?: number) {
  const caller = createDiagnosticTraceContext();
  const detach = registerDiagnosticTracePropagationBridge({
    resolveTraceContext: (scope, purpose) =>
      scope.spanId === caller.spanId && purpose === "node"
        ? createDiagnosticTraceContext({ traceparent })
        : undefined,
  });
  try {
    return runWithDiagnosticTraceContext(caller, () =>
      serializeNodeEvent("node.invoke.request", payload, maxBytes),
    );
  } finally {
    detach();
  }
}

describe("node invocation lifecycle contract", () => {
  it.each([
    { bytes: 1024 * 1024 - 32, maxBytes: undefined, traced: false },
    { bytes: 1024 * 1024 - 72, maxBytes: 1024 * 1024, traced: true },
    { bytes: 1024 * 1024 - 32, maxBytes: 1024 * 1024, traced: false },
    { bytes: 16 * 1024 * 1024 - 32, maxBytes: undefined, traced: false },
    { bytes: MAX_PAYLOAD_BYTES, maxBytes: MAX_PAYLOAD_BYTES, traced: false },
  ])(
    "preserves a $bytes byte invocation with receive budget $maxBytes (traced=$traced)",
    ({ bytes, maxBytes, traced }) => {
      const event = "node.invoke.request";
      const payload = { ...fixture.request.canonical, paramsJSON: JSON.stringify("é") };
      const padding = bytes - Buffer.byteLength(JSON.stringify({ type: "event", event, payload }));
      payload.paramsJSON = JSON.stringify("é" + "x".repeat(padding));
      const serialized = tracedInvocation(payload, maxBytes);
      expect(Buffer.byteLength(serialized)).toBe(traced ? maxBytes : bytes);
      expect(JSON.parse(serialized).payload).toEqual(
        traced ? { ...payload, traceparent } : payload,
      );
    },
  );

  it("returns the caller on progress and result frames without a node-side exporter", async () => {
    const request = buildNodeInvokeRequest(fixture.request.canonical);
    const frame = coerceNodeInvokePayload(
      JSON.parse(tracedInvocation(request, MAX_PAYLOAD_BYTES)).payload,
    )!;
    const frames: RequestFrame[] = [];
    const pending = new GatewayPendingRequests({ createRequestId: () => "reply" });
    const sender = {
      send(raw: string) {
        const sent: RequestFrame = JSON.parse(raw);
        frames.push(sent);
        pending.handleResponse({ type: "res", id: sent.id, ok: true });
      },
    };
    const client: NodeHostClient = {
      request: (method, params, opts) => pending.request(sender, method, params, opts),
    };
    const writer = createNodeInvokeProgressWriter({
      client,
      frame,
      idleTimeoutMs: 1000,
      onError: (error) => {
        throw error;
      },
    });
    await writer.write("chunk");
    const untraced = coerceNodeInvokePayload({
      ...request,
      id: "second",
      traceparent: "malformed",
    })!;
    await createNodeInvokeResponder(client, untraced).error("INVALID_REQUEST", "bad request");
    await createNodeInvokeResponder(client, frame).json({});
    expect(frames.map((sent) => [sent.method, sent.traceparent])).toEqual([
      ["node.invoke.progress", traceparent],
      ["node.invoke.result", undefined],
      ["node.invoke.result", traceparent],
    ]);
    expect(validateNodeInvokeProgressParams(frames[0]?.params)).toBe(true);
    expect(validateNodeInvokeResultParams(frames[2]?.params)).toBe(true);
    const result = {
      id: frame.id,
      nodeId: frame.nodeId,
      ok: true,
      payloadJSON: JSON.stringify("é"),
    };
    const reply = { type: "req", id: "4:reply", method: "node.invoke.result", params: result };
    pending.maxPayloadBytes = Buffer.byteLength(JSON.stringify(reply));
    await createNodeInvokeResponder(client, frame).json("é");
    expect(frames[3]).toEqual(reply);
  });

  it("matches the Gateway request producer and node-host consumer", () => {
    expect(fixture.version).toBe(3);
    const request = fixture.request.canonical;
    expect(buildNodeInvokeRequest(request)).toEqual(request);
    expect(coerceNodeInvokePayload(request)).toEqual(request);
    expect(coerceNodeInvokePayload(fixture.request.withExtensions)).toEqual(request);
    expect(coerceNodeInvokePayload(fixture.request.legacyParams)).toEqual({
      id: "invoke-legacy",
      nodeId: "node-1",
      command: "example.status",
      paramsJSON: '{"verbose":true}',
      timeoutMs: null,
      idempotencyKey: null,
    });
    expect(coerceNodeInvokePayload(fixture.request.ambiguousParams)).toEqual({
      id: "invoke-ambiguous",
      nodeId: "node-1",
      command: "example.status",
      paramsJSON: '{"current":true}',
      timeoutMs: null,
      idempotencyKey: null,
    });
    expect(coerceNodeInvokePayload(fixture.request.invalid)).toBeNull();
  });

  it("matches input and cancellation payload handling", () => {
    for (const input of fixture.input.canonical) {
      expect(coerceNodeInvokeInputPayload(input)).toEqual({
        invokeId: input.id,
        nodeId: input.nodeId,
        seq: input.seq,
        payloadJSON: input.payloadJSON,
      });
    }
    expect(coerceNodeInvokeInputPayload(fixture.input.invalid)).toBeNull();
    expect(coerceNodeInvokeCancelPayload(fixture.cancel.canonical)).toEqual(
      fixture.cancel.canonical,
    );
    expect(coerceNodeInvokeCancelPayload(fixture.cancel.invalid)).toBeNull();
  });

  it("matches progress and result validation", () => {
    expect(validateNodeInvokeProgressParams(fixture.progress.canonical)).toBe(true);
    expect(fixture.progress.invalid).toBeDefined();
    expect(validateNodeInvokeProgressParams(fixture.progress.invalid)).toBe(false);
    expect(validateNodeInvokeResultParams(fixture.results.success)).toBe(true);
    expect(validateNodeInvokeResultParams(fixture.results.failure)).toBe(true);
    expect(fixture.results.invalid).toBeDefined();
    expect(validateNodeInvokeResultParams(fixture.results.invalid)).toBe(false);
  });
});
