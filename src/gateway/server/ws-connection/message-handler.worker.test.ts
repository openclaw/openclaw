import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { WORKER_LIVE_EVENT_PROTOCOL_FEATURE } from "../../../../packages/gateway-protocol/src/index.js";
import { WORKER_TOOL_ATTEMPTS_PROTOCOL_FEATURE } from "../../../../packages/gateway-protocol/src/schema/worker-admission.js";
import { WORKER_GATEWAY_TOOL_METHODS } from "../../../../packages/gateway-protocol/src/schema/worker-gateway-tool.js";
import {
  WORKER_INFERENCE_PROTOCOL_FEATURE,
  WORKER_PROTOCOL_MAX_INFERENCE_PAYLOAD_BYTES,
} from "../../../../packages/gateway-protocol/src/schema/worker-inference.js";
import {
  WORKER_PROTOCOL_MAX_TOOL_ADMISSION_PAYLOAD_BYTES,
  WORKER_TOOL_ADMISSION_INTERACTIVE_PROTOCOL_FEATURE,
  WORKER_TOOL_ADMISSION_METHOD,
  WORKER_TOOL_ADMISSION_PROTOCOL_FEATURE,
} from "../../../../packages/gateway-protocol/src/schema/worker-tool-admission.js";
import {
  WORKER_TURN_ADMISSION_METHOD,
  WORKER_TURN_ADMISSION_PROTOCOL_FEATURE,
} from "../../../../packages/gateway-protocol/src/schema/worker-turn-admission.js";
import { validateWorkerAdmissionResponseFrame } from "../../../../packages/gateway-protocol/src/worker-response-validators.js";
import { createNoisyPngBuffer } from "../../../../test/helpers/image-fixtures.js";
import { prepareSystemAgentRunAdmission } from "../../../agents/admitted-run-context.js";
import { prepareCoreToolPolicy } from "../../../agents/prepared-tool-surface.js";
import type { SessionPlacementTurnParams } from "../../../agents/session-placement-admission.js";
import { collectToolAuditEvents } from "../../../agents/tool-attempt-events.test-support.js";
import { createToolSurfacePresentationForTest } from "../../../agents/tool-surface-plan.test-support.js";
import {
  beginGatewayRestartSignalAdmission,
  tryBeginGatewayRootWorkAdmission,
  tryBeginGatewaySuspendAdmission,
} from "../../../process/gateway-work-admission.js";
import { createDeferredCore } from "../../../shared/deferred.js";
import {
  closeOpenClawStateDatabaseAsync,
  closeOpenClawStateDatabaseForTest,
  openOpenClawStateDatabase,
} from "../../../state/openclaw-state-db.js";
import { placementTurnOwner } from "../../worker-environments/placement-record.js";
import { createWorkerSessionPlacementStore } from "../../worker-environments/placement-store.js";
import { advancePlacementFixtureToActive } from "../../worker-environments/placement-test-fixtures.js";
import { prepareWorkerAgentRuntimeIdentity } from "../../worker-environments/worker-turn-payload.js";
import {
  CREDENTIAL,
  HANDSHAKE,
  IDENTITY,
  TRANSCRIPT_COMMIT,
  LIVE_EVENT,
  ATTACHED_IDENTITY,
  INFERENCE_IDS,
  INFERENCE_START,
  INFERENCE_EVENT,
  waitForWorkerProtocol,
  createRateLimiter,
  attachHarness,
  admit,
  setupWorkerProtocolTestState,
} from "./message-handler.worker.test-support.js";
import { buildWorkerHello } from "./worker-connection-frames.js";

describe("dedicated worker websocket protocol", () => {
  setupWorkerProtocolTestState();

  const observationIdentity = {
    ...ATTACHED_IDENTITY,
    protocolFeatures: [...HANDSHAKE.protocolFeatures, "worker-model-observation-v1"],
  };

  it("reserves the full ordinary frame budget during observation bursts and rejects extra fields", async () => {
    const harness = attachHarness({ identity: observationIdentity });
    const report = vi.fn(async () => ({ ok: true, result: { recorded: true } }));
    Object.assign(harness.service, { observeModel: report });
    await admit(harness);
    expect(harness.responses[0]).not.toHaveProperty("payload.reportModelCalls");
    const observation = {
      runEpoch: 1,
      occurredAtMs: 1,
      modelCallId: "00112233-4455-4677-8899-aabbccddeeff",
      stage: "attempt",
      attempt: 1,
      httpStatus: 503,
    };
    for (let i = 0; i < 20; i++) {
      harness.sendRequest("worker.model.observe", observation, `obs-${i}`);
    }
    for (let i = 0; i < 16; i++) {
      harness.sendRequest("worker.heartbeat", { sentAtMs: 1, status: "busy" }, `hb-${i}`);
    }
    await waitForWorkerProtocol(() => expect(harness.responses).toHaveLength(25));
    expect(harness.close).not.toHaveBeenCalled();
    expect(harness.logGateway.warn).toHaveBeenCalledExactlyOnceWith(
      "worker model observation queue full",
    );
    for (const invalid of [
      { sessionId: "other-turn" },
      { body: "private" },
      { transportError: true },
      { attempt: 0 },
      { httpStatus: 700 },
      { stage: "succeeded" },
    ]) {
      harness.sendRequest("worker.model.observe", { ...observation, ...invalid });
    }
    await waitForWorkerProtocol(() => expect(harness.responses).toHaveLength(31));
    expect(report).toHaveBeenCalledTimes(8);
    expect(harness.responses.slice(-6)).toEqual(
      Array(6).fill(expect.objectContaining({ ok: false })),
    );
    expect(JSON.stringify(harness.responses)).not.toContain("private");
  });

  it("answers steering receipts only for negotiated workers and never closes on a late one", async () => {
    const receipt = { runEpoch: 1, runId: "run-1", steerIdentity: "input-1", state: "queued" };
    const negotiated = attachHarness({
      identity: {
        ...ATTACHED_IDENTITY,
        protocolFeatures: [...HANDSHAKE.protocolFeatures, "worker-turn-steer-receipt-v1"],
      },
    });
    const receive = vi.fn(async () => ({ ok: false, reason: "gateway-unavailable" }));
    Object.assign(negotiated.service, { receiveTurnSteerReceipt: receive });
    await admit(negotiated);
    const admitted = negotiated.responses.length;
    negotiated.sendRequest("worker.turn.steer.receipt", receipt, "late");
    negotiated.sendRequest("worker.turn.steer.receipt", { ...receipt, text: "private" }, "extra");
    await waitForWorkerProtocol(() => expect(negotiated.responses).toHaveLength(admitted + 2));
    expect(receive).toHaveBeenCalledOnce();
    expect(negotiated.responses.slice(admitted)).toEqual([
      expect.objectContaining({ id: "late", ok: false }),
      expect.objectContaining({ id: "extra", ok: false }),
    ]);
    expect(negotiated.close).not.toHaveBeenCalled();

    const older = attachHarness({ identity: ATTACHED_IDENTITY });
    Object.assign(older.service, { receiveTurnSteerReceipt: receive });
    await admit(older);
    older.sendRequest("worker.turn.steer.receipt", receipt);
    await waitForWorkerProtocol(() =>
      expect(older.close).toHaveBeenCalledWith(1008, "method-not-allowed"),
    );
    expect(receive).toHaveBeenCalledOnce();
  });

  it("rejects non-request observation spoofs and parses JSON null once", async () => {
    const harness = attachHarness({ identity: observationIdentity });
    await admit(harness);
    harness.sendFrame({ type: "event", method: "worker.model.observe" });
    await waitForWorkerProtocol(() =>
      expect(harness.close).toHaveBeenCalledWith(1008, "invalid-frame"),
    );
    const nullHarness = attachHarness({ identity: observationIdentity });
    await admit(nullHarness);
    using nullParseSpy = vi.spyOn(JSON, "parse");
    nullHarness.sendFrame(null);
    await waitForWorkerProtocol(() =>
      expect(nullHarness.close).toHaveBeenCalledWith(1008, "invalid-frame"),
    );
    expect(nullParseSpy).toHaveBeenCalledTimes(1);
  });

  it.each([
    { attached: true, supportsAttempts: true, subscribed: true, observe: true },
    { attached: true, supportsAttempts: true, subscribed: false, observe: false },
    { attached: true, supportsAttempts: false, subscribed: true, observe: false },
    { attached: false, supportsAttempts: true, subscribed: true, observe: false },
  ])(
    "negotiates tool attempts in worker hello %j",
    async ({ attached, supportsAttempts, subscribed, observe }) => {
      using audit = subscribed ? collectToolAuditEvents() : undefined;
      const identity = attached ? ATTACHED_IDENTITY : IDENTITY;
      const harness = attachHarness({
        identity: {
          ...identity,
          protocolFeatures: supportsAttempts
            ? [...identity.protocolFeatures, WORKER_TOOL_ATTEMPTS_PROTOCOL_FEATURE]
            : identity.protocolFeatures,
        },
      });
      await admit(harness);
      const response = harness.responses[0];
      expect(validateWorkerAdmissionResponseFrame(response)).toBe(true);
      expect(response).toMatchObject({ ok: true, payload: { type: "worker-hello-ok" } });
      if (observe) {
        expect(response).toHaveProperty("payload.observeToolAttempts", true);
      } else {
        expect(response).not.toHaveProperty("payload.observeToolAttempts");
      }
      expect(audit?.events ?? []).toHaveLength(0);
    },
  );

  it.each([
    WORKER_PROTOCOL_MAX_INFERENCE_PAYLOAD_BYTES,
    WORKER_PROTOCOL_MAX_INFERENCE_PAYLOAD_BYTES + 1,
  ])("budgets the authenticated tool catalog hello at %s encoded bytes", async (bytes) => {
    vi.useFakeTimers();
    const harness = attachHarness({ identity: ATTACHED_IDENTITY });
    const definition = {
      name: "read",
      label: "Read",
      description: "",
      parameters: { description: "" },
    };
    const surface = {
      generation: "surface",
      presentation: createToolSurfacePresentationForTest(),
      tools: [{ id: "read", execution: "placement" as const, definition }],
      policy: prepareCoreToolPolicy({}),
    };
    const frame = {
      type: "res",
      id: "connect-1",
      ok: true,
      payload: { ...buildWorkerHello(ATTACHED_IDENTITY), toolSurface: surface },
    };
    const available = bytes - Buffer.byteLength(JSON.stringify(frame));
    definition.parameters.description = "x".repeat(available);
    const tooLarge = bytes > WORKER_PROTOCOL_MAX_INFERENCE_PAYLOAD_BYTES;
    harness.service.getToolSurface.mockResolvedValue({ ok: true, result: surface });
    harness.sendConnect();
    await vi.advanceTimersByTimeAsync(0);
    expect(harness.responses[0]).toMatchObject(
      tooLarge
        ? {
            ok: false,
            error: { message: "Worker tool surface exceeds the admission frame limit" },
          }
        : { ok: true, payload: { toolSurface: { generation: surface.generation } } },
    );
    if (!tooLarge) {
      expect(Buffer.byteLength(JSON.stringify(harness.responses[0]))).toBe(bytes);
    }
    expect(harness.advanceHandshakePhase.mock.calls.flat().includes("ready")).toBe(!tooLarge);
  });

  it("does not finish hello after its socket closes while preparing tools", async () => {
    vi.useFakeTimers();
    const harness = attachHarness({ identity: ATTACHED_IDENTITY });
    const pending = createDeferredCore();
    const prepare = harness.service.getToolSurface.getMockImplementation()!;
    harness.service.getToolSurface.mockImplementation(async (identity) => {
      await pending.promise;
      return prepare(identity);
    });
    harness.sendConnect();
    await vi.advanceTimersByTimeAsync(0);
    harness.cleanup();
    pending.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(harness.responses).toHaveLength(0);
    expect(harness.advanceHandshakePhase).not.toHaveBeenCalledWith("ready");
  });

  it("carries connection cancellation into Gateway tool dispatch", async () => {
    vi.useFakeTimers();
    const harness = attachHarness({ identity: ATTACHED_IDENTITY });
    const completion = createDeferredCore();
    let connectionSignal: AbortSignal | undefined;
    harness.service.invokeGatewayTool.mockImplementation(
      async (_identity, _request, _sink, signal) => {
        connectionSignal = signal;
        await completion.promise;
        return { ok: true, result: { content: [] } };
      },
    );
    harness.sendConnect();
    await vi.advanceTimersByTimeAsync(0);
    harness.sendRequest(WORKER_GATEWAY_TOOL_METHODS.invoke, {
      generation: "generation-1",
      toolId: "presence",
      toolCallId: "call-presence",
      arguments: { action: "person", person: "me", include: ["devices"] },
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(connectionSignal?.aborted).toBe(false);

    harness.cleanup();
    expect(connectionSignal?.aborted).toBe(true);
    completion.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(harness.responses).toHaveLength(1);
  });

  it("does not mark a synchronously closed hello ready or recreate its expiry timer", async () => {
    vi.useFakeTimers();
    const harness = attachHarness({ closeDuringHello: true });

    harness.sendConnect();
    await vi.advanceTimersByTimeAsync(0);

    expect(harness.responses).toHaveLength(1);
    expect(harness.close).toHaveBeenCalledOnce();
    expect(harness.advanceHandshakePhase).not.toHaveBeenCalledWith("ready");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps unrelated worker admission closed while startup is pending", async () => {
    const harness = attachHarness({ startupPending: () => true });
    harness.sendConnect();

    await waitForWorkerProtocol(() =>
      expect(harness.close).toHaveBeenCalledWith(1013, "gateway-unavailable"),
    );
    expect(harness.service.admitWorker).not.toHaveBeenCalled();
    expect(harness.responses[0]).toMatchObject({
      ok: false,
      error: { code: "UNAVAILABLE", retryable: true },
    });
  });

  it("fails closed when public ingress context is missing", async () => {
    const harness = attachHarness({ omitPublicAdmission: true });
    harness.sendConnect();

    await waitForWorkerProtocol(() =>
      expect(harness.close).toHaveBeenCalledWith(1008, "invalid-handshake"),
    );
    expect(harness.service.admitWorker).not.toHaveBeenCalled();
    expect(harness.logWsControl.warn).toHaveBeenCalledWith(
      "worker admission rejected reason=public-ingress-context-missing",
    );
  });

  it.each(["invalid-credential"] as const)(
    "projects public %s failures to one opaque reason",
    async (internalReason) => {
      const recordFailure = vi.fn();
      const rateLimiter = createRateLimiter({ recordFailure });
      const harness = attachHarness({
        admissionFailure: internalReason,
        rateLimiter,
      });
      harness.sendConnect();

      await waitForWorkerProtocol(() =>
        expect(harness.close).toHaveBeenCalledWith(1008, "invalid-handshake"),
      );
      expect(harness.responses[0]).toMatchObject({
        ok: false,
        error: { details: { reason: "invalid-handshake" } },
      });
      expect(harness.logWsControl.warn).toHaveBeenCalledWith(
        `worker admission rejected reason=${internalReason}`,
      );
      expect(harness.setCloseCause).toHaveBeenCalledWith(internalReason);
      expect(recordFailure).toHaveBeenCalledWith("203.0.113.10", "worker-admission");
      expect(harness.setClient).not.toHaveBeenCalled();
    },
  );

  it.each([
    { name: "admission", options: { admissionFailure: "environment-unavailable" as const } },
    { name: "ownership", options: { validationFailure: "environment-unavailable" as const } },
  ])(
    "does not charge the admission budget for an unavailable environment ($name)",
    async ({ options }) => {
      const recordFailure = vi.fn();
      const harness = attachHarness({
        ...options,
        rateLimiter: createRateLimiter({ recordFailure }),
      });
      harness.sendConnect();

      await waitForWorkerProtocol(() => expect(harness.close).toHaveBeenCalled());
      expect(harness.setCloseCause).toHaveBeenCalledWith("environment-unavailable");
      expect(recordFailure).not.toHaveBeenCalled();
      expect(harness.setClient).not.toHaveBeenCalled();
    },
  );

  it("rejects rate-limited public admission before credential verification", async () => {
    const rateLimiter = createRateLimiter({
      check: vi.fn(() => ({ allowed: false, remaining: 0, retryAfterMs: 12_000 })),
    });
    const harness = attachHarness({ rateLimiter });
    harness.sendConnect();

    await waitForWorkerProtocol(() =>
      expect(harness.close).toHaveBeenCalledWith(1008, "invalid-handshake"),
    );
    expect(harness.responses[0]).toMatchObject({
      ok: false,
      error: {
        details: { reason: "invalid-handshake" },
      },
    });
    expect(harness.service.admitWorker).not.toHaveBeenCalled();
    expect(harness.setCloseCause).toHaveBeenCalledWith("rate-limited");
  });

  it("resets public credential failures after successful admission", async () => {
    const reset = vi.fn();
    const rateLimiter = createRateLimiter({ reset });
    const harness = attachHarness({ rateLimiter });
    await admit(harness);

    expect(reset).toHaveBeenCalledWith("203.0.113.10", "worker-admission");
    expect(harness.responses[0]).toMatchObject({ ok: true, payload: { type: "worker-hello-ok" } });
    expect(JSON.stringify([harness.responses, harness.client()])).not.toContain(CREDENTIAL);
    expect(harness.client()).toMatchObject({
      connectionKind: "worker",
      connect: { role: "worker" },
    });
  });

  it("keeps public ownership failures opaque and charges the admission budget", async () => {
    const reset = vi.fn();
    const recordFailure = vi.fn();
    const rateLimiter = createRateLimiter({ reset, recordFailure });
    const harness = attachHarness({
      rateLimiter,
      validationFailure: "credential-replaced",
    });
    harness.sendConnect();

    await waitForWorkerProtocol(() =>
      expect(harness.close).toHaveBeenCalledWith(1008, "invalid-handshake"),
    );
    expect(harness.logWsControl.warn).toHaveBeenCalledWith(
      "worker admission rejected reason=credential-replaced",
    );
    expect(recordFailure).toHaveBeenCalledWith("203.0.113.10", "worker-admission");
    expect(reset).not.toHaveBeenCalled();
    expect(harness.setClient).not.toHaveBeenCalled();
  });

  it("gates inference independently", async () => {
    const unsupported = attachHarness({
      identity: {
        ...ATTACHED_IDENTITY,
        protocolFeatures: HANDSHAKE.protocolFeatures.filter(
          (feature) => feature !== WORKER_INFERENCE_PROTOCOL_FEATURE,
        ),
      },
    });
    await admit(unsupported);
    unsupported.sendRequest("worker.inference.start", INFERENCE_START);
    await waitForWorkerProtocol(() =>
      expect(unsupported.close).toHaveBeenCalledWith(1008, "method-not-allowed"),
    );
    expect(unsupported.service.startInference).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    "requires negotiated admission for prompt-sized frames (%s)",
    async (supported) => {
      vi.useFakeTimers();
      const identity = {
        ...ATTACHED_IDENTITY,
        protocolFeatures: [
          ...HANDSHAKE.protocolFeatures.filter(
            (feature) => feature !== WORKER_INFERENCE_PROTOCOL_FEATURE,
          ),
          ...(supported ? [WORKER_TURN_ADMISSION_PROTOCOL_FEATURE] : []),
        ],
      };
      const harness = attachHarness({ identity });
      const admitTurn = vi.fn(async () => ({
        ok: true as const,
        result: { outcome: "allow" as const, baseLeafId: "entry-1" },
      }));
      Object.assign(harness.service, { admitTurn });
      harness.sendConnect();
      await vi.advanceTimersByTimeAsync(0);
      const request = {
        runEpoch: 1,
        systemPrompt: supported ? "x".repeat(65_536) : "system",
        prompt: "hello",
        messages: [{ role: "user", content: "hello", timestamp: 1 }],
      };
      harness.sendRequest(WORKER_TURN_ADMISSION_METHOD, request);
      await vi.advanceTimersByTimeAsync(0);
      if (supported) {
        expect(harness.responses[1]).toMatchObject({
          ok: true,
          payload: { outcome: "allow", baseLeafId: "entry-1" },
        });
        expect(admitTurn).toHaveBeenCalledWith(identity, request);
        expect(harness.close).not.toHaveBeenCalled();
      } else {
        expect(harness.close).toHaveBeenCalledWith(1008, "method-not-allowed");
        expect(admitTurn).not.toHaveBeenCalled();
      }
    },
  );

  it("acknowledges inference before forwarding synchronous stream frames", async () => {
    const harness = attachHarness({
      identity: ATTACHED_IDENTITY,
      onInferenceLaunch: (sink) => sink.send(INFERENCE_EVENT),
    });
    await admit(harness);
    harness.sendRequest("worker.inference.start", INFERENCE_START);

    await waitForWorkerProtocol(() => expect(harness.responses).toHaveLength(3));
    expect(harness.responses[1]).toMatchObject({
      ok: true,
      payload: { status: "accepted" },
    });
    expect(harness.responses[2]).toEqual(INFERENCE_EVENT);
    expect(harness.service.startInference).toHaveBeenCalledOnce();

    harness.sendRequest("worker.inference.cancel", INFERENCE_IDS, "cancel-1");
    await waitForWorkerProtocol(() => expect(harness.responses).toHaveLength(4));
    expect(harness.responses[3]).toMatchObject({
      ok: true,
      payload: { status: "cancelled" },
    });
    expect(harness.service.cancelInference).toHaveBeenCalledWith(ATTACHED_IDENTITY, INFERENCE_IDS);
  });

  it("admits large mixed transcripts while retaining the transport and control ceilings", async () => {
    const image = {
      type: "image",
      data: createNoisyPngBuffer(256, 256).toString("base64"),
      mimeType: "image/png",
    };
    expect(Buffer.byteLength(image.data)).toBeGreaterThan(64 * 1024);
    const transcript = {
      ...TRANSCRIPT_COMMIT,
      messages: [
        {
          role: "toolResult",
          toolName: "read",
          toolCallId: "read-image",
          timestamp: 1,
          isError: false,
          content: [image, { type: "text", text: "x".repeat(80_000) }],
        },
      ],
    };
    const valid = attachHarness();
    await admit(valid);
    valid.sendRequest("worker.transcript.commit", transcript);
    await waitForWorkerProtocol(() => expect(valid.responses).toHaveLength(2));
    expect(valid.service.commitTranscript).toHaveBeenCalledWith(IDENTITY, transcript);
    expect(valid.close).not.toHaveBeenCalled();
    for (const [method, params] of [
      [
        "worker.transcript.commit",
        {
          ...transcript,
          messages: [
            {
              ...transcript.messages[0],
              content: [
                image,
                { type: "text", text: "x".repeat(WORKER_PROTOCOL_MAX_INFERENCE_PAYLOAD_BYTES) },
              ],
            },
          ],
        },
      ],
      ["worker.heartbeat", { runEpoch: 1, extra: image.data }],
    ] as const) {
      const oversized = attachHarness();
      await admit(oversized);
      oversized.sendRequest(method, params);
      await waitForWorkerProtocol(() =>
        expect(oversized.close).toHaveBeenCalledWith(1009, "invalid-frame"),
      );
      expect(oversized.service.commitTranscript).not.toHaveBeenCalled();
    }
  });

  it("gates live-event features, schema, and closed errors", async () => {
    const unsupported = attachHarness({
      identity: {
        ...IDENTITY,
        protocolFeatures: HANDSHAKE.protocolFeatures.filter(
          (feature) => feature !== WORKER_LIVE_EVENT_PROTOCOL_FEATURE,
        ),
      },
    });
    await admit(unsupported);
    unsupported.sendRequest("worker.live-event", LIVE_EVENT);
    await waitForWorkerProtocol(() => expect(unsupported.close).toHaveBeenCalled());
    expect(unsupported.service.pushLiveEvent).not.toHaveBeenCalled();

    const resync = attachHarness({
      liveFailure: { reason: "resync-required", ackedSeq: 2, expectedSeq: 3 },
    });
    await admit(resync);
    resync.sendRequest("worker.live-event", { ...LIVE_EVENT, seq: 7 });
    await waitForWorkerProtocol(() =>
      expect(resync.responses[1]).toMatchObject({
        error: { details: { reason: "resync-required" } },
      }),
    );
    expect(resync.service.pushLiveEvent).toHaveBeenCalledOnce();

    const invalid = attachHarness();
    await admit(invalid);
    invalid.sendRequest("worker.live-event", {
      ...LIVE_EVENT,
      event: { kind: "assistant", payload: { delta: "x" } },
    });
    await waitForWorkerProtocol(() =>
      expect(invalid.responses[1]).toMatchObject({
        error: { details: { reason: "invalid-event" } },
      }),
    );
    expect(invalid.service.pushLiveEvent).not.toHaveBeenCalled();
  });

  it("rejects pipelined inference after a transcript error without closing the worker connection", async () => {
    const harness = attachHarness({
      identity: ATTACHED_IDENTITY,
      commitFailure: "stale-base-leaf",
    });
    await admit(harness);
    harness.sendRequest("worker.transcript.commit", TRANSCRIPT_COMMIT);
    harness.sendRequest("worker.inference.start", INFERENCE_START, "dependent-inference");

    await waitForWorkerProtocol(() => expect(harness.responses).toHaveLength(3));
    expect(harness.responses[1]).toMatchObject({
      ok: false,
      error: { details: { reason: "stale-base-leaf" } },
    });
    expect(harness.responses[2]).toMatchObject({
      id: "dependent-inference",
      ok: false,
      error: { details: { reason: "gateway-unavailable" } },
    });
    expect(harness.service.startInference).not.toHaveBeenCalled();
    expect(harness.close).not.toHaveBeenCalled();
  });

  it("rejects structurally invalid transcript batches before application", async () => {
    const harness = attachHarness();
    await admit(harness);
    harness.sendRequest("worker.transcript.commit", {
      ...TRANSCRIPT_COMMIT,
      sessionId: "foreign-session",
    });

    await waitForWorkerProtocol(() => expect(harness.responses).toHaveLength(2));
    expect(harness.responses[1]).toMatchObject({
      ok: false,
      error: { details: { reason: "invalid-batch" } },
    });
    expect(harness.service.commitTranscript).not.toHaveBeenCalled();
    expect(harness.close).not.toHaveBeenCalled();
  });

  it("closes a replaced worker before parsing a malformed transcript batch", async () => {
    const harness = attachHarness();
    await admit(harness);
    vi.mocked(harness.service.validateWorkerConnection).mockReturnValue("credential-replaced");
    harness.sendRequest("worker.transcript.commit", {
      ...TRANSCRIPT_COMMIT,
      sessionId: "foreign-session",
    });

    await waitForWorkerProtocol(() => expect(harness.responses).toHaveLength(2));
    expect(harness.responses[1]).toMatchObject({
      ok: false,
      error: { details: { reason: "credential-replaced" } },
    });
    await waitForWorkerProtocol(() =>
      expect(harness.close).toHaveBeenCalledWith(1008, "credential-replaced"),
    );
    expect(harness.service.commitTranscript).not.toHaveBeenCalled();
  });

  it("keeps an expired credential connected only while its durable turn remains valid", async () => {
    const harness = attachHarness({
      identity: { ...ATTACHED_IDENTITY, credentialExpiresAtMs: Date.now() + 20 },
    });
    await admit(harness);
    vi.mocked(harness.service.validateWorkerConnection).mockClear();

    await waitForWorkerProtocol(() =>
      expect(harness.service.validateWorkerConnection).toHaveBeenCalled(),
    );
    expect(harness.close).not.toHaveBeenCalled();

    vi.mocked(harness.service.validateWorkerConnection).mockReturnValue("credential-expired");
    harness.sendRequest("worker.heartbeat", { sentAtMs: 1, status: "busy" });
    await waitForWorkerProtocol(() =>
      expect(harness.close).toHaveBeenCalledWith(1008, "credential-expired"),
    );
  });

  it("fences a replaced connection before dispatch", async () => {
    const harness = attachHarness();
    await admit(harness);
    harness.client()!.invalidated = true;
    harness.sendRequest("worker.heartbeat", { sentAtMs: 1, status: "ready" });

    await waitForWorkerProtocol(() =>
      expect(harness.close).toHaveBeenCalledWith(1008, "credential-replaced"),
    );
    expect(harness.service.validateWorkerConnection).toHaveBeenCalledOnce();
  });

  it.each([
    {
      scenario: "an already-admitted unaudited worker",
      phase: "draining",
      fence: "none",
      accepted: true,
    },
    {
      scenario: "an already-admitted unaudited worker",
      phase: "prepared",
      fence: "none",
      accepted: true,
    },
    {
      scenario: "a worker whose exact admitted run closed",
      phase: "draining",
      fence: "run",
      accepted: false,
    },
    {
      scenario: "a worker whose exact placement closed",
      phase: "draining",
      fence: "placement",
      accepted: false,
    },
    {
      scenario: "a worker during a restart signal",
      phase: "draining",
      fence: "restart",
      accepted: false,
    },
  ] as const)(
    "handles $scenario while suspension is $phase",
    async ({ phase, fence, accepted }) => {
      const templateClaim = ATTACHED_IDENTITY.turnClaim;
      if (!templateClaim) {
        throw new Error("expected attached worker turn claim");
      }
      const preparedRunAdmission = prepareSystemAgentRunAdmission(
        {},
        templateClaim.runId,
        "main",
        "test.worker-suspension",
      );
      const stateDir = await fs.mkdtemp(
        path.join(await fs.realpath(os.tmpdir()), "openclaw-worker-suspension-"),
      );
      const database = openOpenClawStateDatabase({ env: { OPENCLAW_STATE_DIR: stateDir } });
      const placements = createWorkerSessionPlacementStore({ database });
      const session = {
        sessionId: templateClaim.sessionId,
        agentId: "main",
        sessionKey: "agent:main:worker-suspension",
      };
      const active = await advancePlacementFixtureToActive(placements, database, session);
      const claim = await placements.claimTurn({
        ...session,
        claimId: templateClaim.claimId,
        runId: templateClaim.runId,
        owner: placementTurnOwner(active),
      });
      const identity = {
        ...ATTACHED_IDENTITY,
        environmentId: active.environmentId,
        ownerEpoch: active.activeOwnerEpoch,
        turnClaim: claim,
      };
      const rootAdmission = tryBeginGatewayRootWorkAdmission();
      if (!rootAdmission) {
        throw new Error("expected parent worker turn root admission");
      }
      let suspension: ReturnType<typeof tryBeginGatewaySuspendAdmission> = null;
      let restartSignal: ReturnType<typeof beginGatewayRestartSignalAdmission> = null;
      try {
        const { runtimeIdentity } = await rootAdmission.run(() =>
          prepareWorkerAgentRuntimeIdentity({
            agentId: session.agentId,
            placements,
            runtimeInstanceId: identity.environmentId,
            sessionKey: session.sessionKey,
            sessionTarget: {
              ...session,
              storePath: path.join(stateDir, "agents", "main", "sessions", "sessions.json"),
            },
            promptCacheContext: {},
            assertSourceCurrent: () => {},
            turn: {
              preparedRunAdmission,
              runId: claim.runId,
            } as SessionPlacementTurnParams,
            turnClaim: claim,
          }),
        );
        expect(runtimeIdentity.executionIdentityToken).toBeUndefined();
        const harness = attachHarness({ identity });
        await admit(harness);
        suspension = tryBeginGatewaySuspendAdmission(() => {});
        expect(phase === "prepared" ? suspension?.commit() : suspension?.drain()).toBe(true);
        if (fence === "run") {
          preparedRunAdmission.close();
        } else if (fence === "placement") {
          await placements.releaseTurn(claim);
        } else if (fence === "restart") {
          restartSignal = beginGatewayRestartSignalAdmission();
          expect(restartSignal).not.toBeNull();
        }

        harness.sendRequest("worker.transcript.commit", {
          ...TRANSCRIPT_COMMIT,
          runEpoch: identity.ownerEpoch,
        });

        if (accepted) {
          await waitForWorkerProtocol(() =>
            expect(harness.service.commitTranscript).toHaveBeenCalledOnce(),
          );
          expect(harness.close).not.toHaveBeenCalled();
          expect(harness.responses[1]).toMatchObject({ ok: true });
          if (phase === "prepared") {
            const newcomer = attachHarness();
            newcomer.sendConnect();
            await waitForWorkerProtocol(() =>
              expect(newcomer.close).toHaveBeenCalledWith(1013, "gateway-unavailable"),
            );
            expect(newcomer.service.admitWorker).not.toHaveBeenCalled();
          }
        } else {
          await waitForWorkerProtocol(() =>
            expect(harness.close).toHaveBeenCalledWith(1013, "gateway-unavailable"),
          );
          expect(harness.service.commitTranscript).not.toHaveBeenCalled();
        }
      } finally {
        restartSignal?.rollback();
        suspension?.release();
        if (placements.validateTurnClaim(claim)) {
          await placements.releaseTurn(claim);
        }
        preparedRunAdmission.close();
        rootAdmission.release();
        await closeOpenClawStateDatabaseAsync();
        closeOpenClawStateDatabaseForTest();
        await fs.rm(stateDir, { recursive: true, force: true });
      }
    },
  );

  it("answers cancellation once and retains admission capacity until policy work settles", async () => {
    const harness = attachHarness({
      identity: {
        ...ATTACHED_IDENTITY,
        protocolFeatures: [
          ...HANDSHAKE.protocolFeatures,
          WORKER_TOOL_ADMISSION_PROTOCOL_FEATURE,
          WORKER_TOOL_ADMISSION_INTERACTIVE_PROTOCOL_FEATURE,
        ],
      },
    });
    const held = createDeferredCore<{ ok: true; result: { outcome: "allow" } }>();
    const signals: AbortSignal[] = [];
    Object.assign(harness.service, {
      admitTool: (_identity: unknown, _request: unknown, signal: AbortSignal) => {
        signals.push(signal);
        return held.promise;
      },
    });
    await admit(harness);
    const send = (id: string) =>
      harness.sendRequest(
        WORKER_TOOL_ADMISSION_METHOD,
        {
          runId: "run-1",
          toolName: "exec",
          toolCallId: id,
        },
        id,
      );
    const replies = (id: string) =>
      harness.responses.filter(
        (frame) => typeof frame === "object" && frame !== null && "id" in frame && frame.id === id,
      );
    const ids = ["a", "b", "c", "d"];
    try {
      ids.forEach(send);
      await waitForWorkerProtocol(() => expect(signals).toHaveLength(4));
      for (const id of ids) {
        harness.sendRequest("worker.tool.admit.cancel", { requestId: id }, "cancel-" + id);
      }
      harness.sendRequest("worker.tool.admit.cancel", { requestId: "a" }, "again");
      await waitForWorkerProtocol(() => expect(replies("again")).toHaveLength(1));
      expect(replies("cancel-a")).toMatchObject([{ ok: true, payload: { cancelled: true } }]);
      expect(replies("again")).toMatchObject([{ ok: true, payload: { cancelled: false } }]);
      expect(signals.every((signal) => signal.aborted)).toBe(true);
      send("full");
      harness.sendRequest("worker.heartbeat", { sentAtMs: 1, status: "busy" }, "hb");
      await waitForWorkerProtocol(() => expect(replies("hb")).toHaveLength(1));
      expect(signals).toHaveLength(4);
      expect(replies("full")).toMatchObject([
        { ok: false, error: { details: { reason: "gateway-unavailable" } } },
      ]);
    } finally {
      held.resolve({ ok: true, result: { outcome: "allow" } });
    }
    harness.sendRequest("worker.heartbeat", { sentAtMs: 2, status: "busy" }, "drained");
    await waitForWorkerProtocol(() => expect(replies("drained")).toHaveLength(1));
    for (const id of ids) {
      expect(replies(id)).toMatchObject([
        { ok: true, payload: { outcome: "failure", disposition: "cancelled" } },
      ]);
    }
    send("a");
    await waitForWorkerProtocol(() => expect(replies("a")).toHaveLength(2));
    expect(replies("a")[1]).toMatchObject({ ok: true, payload: { outcome: "allow" } });
    expect(signals).toHaveLength(5);
    expect(harness.close).not.toHaveBeenCalled();
  });

  it("expires only the pending admission after both approval windows and keeps heartbeats working", async () => {
    const identity = {
      ...ATTACHED_IDENTITY,
      credentialExpiresAtMs: Date.now() + 60 * 60_000,
      protocolFeatures: [
        ...HANDSHAKE.protocolFeatures,
        WORKER_TOOL_ADMISSION_PROTOCOL_FEATURE,
        WORKER_TOOL_ADMISSION_INTERACTIVE_PROTOCOL_FEATURE,
      ],
    };
    const harness = attachHarness({ identity });
    const late = createDeferredCore<{ ok: true; result: { outcome: "allow" } }>();
    let signal: AbortSignal | undefined;
    Object.assign(harness.service, {
      admitTool: (_identity: unknown, _request: unknown, current: AbortSignal) => {
        signal = current;
        return late.promise;
      },
    });
    await admit(harness);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      harness.sendRequest(
        WORKER_TOOL_ADMISSION_METHOD,
        {
          runId: "run-1",
          toolName: "exec",
          toolCallId: "slow",
        },
        "slow",
      );
      await vi.advanceTimersByTimeAsync(2 * 600_000);
      expect(signal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(2 * 60_000);
      expect(signal?.aborted).toBe(true);
      expect(harness.responses).toContainEqual({
        type: "res",
        id: "slow",
        ok: true,
        payload: expect.objectContaining({ outcome: "failure", disposition: "timed_out" }),
      });
    } finally {
      late.resolve({ ok: true, result: { outcome: "allow" } });
      vi.useRealTimers();
    }
    harness.sendRequest("worker.heartbeat", { sentAtMs: 1, status: "busy" }, "hb");
    await waitForWorkerProtocol(() => expect(harness.responses).toHaveLength(3));
    expect(harness.responses[2]).toMatchObject({ id: "hb", ok: true });
    expect(harness.close).not.toHaveBeenCalled();
  });

  it("handles worker.tool.admit frames above 64 KiB, rejects malformed params without closing, and detaches from heartbeats", async () => {
    const identity = {
      ...ATTACHED_IDENTITY,
      protocolFeatures: [...HANDSHAKE.protocolFeatures, WORKER_TOOL_ADMISSION_PROTOCOL_FEATURE],
    };
    const harness = attachHarness({ identity });
    const deferred = createDeferredCore<{ ok: true; result: { outcome: "allow" } }>();
    let admitSignal: AbortSignal | undefined;
    const admitTool = vi.fn(async (_id: typeof identity, _req: unknown, signal?: AbortSignal) => {
      admitSignal = signal;
      return await deferred.promise;
    });
    Object.assign(harness.service, { admitTool });
    await admit(harness);
    expect(harness.responses[0]).not.toHaveProperty("payload.admitToolCalls");

    const hasId = (id: string) => harness.responses.some((f) => (f as { id?: string }).id === id);
    harness.sendRequest(WORKER_TOOL_ADMISSION_METHOD, { runId: "run-1" }, "bad");
    await waitForWorkerProtocol(() => expect(hasId("bad")).toBe(true));
    expect(harness.responses[1]).toMatchObject({
      id: "bad",
      ok: false,
      error: { details: { reason: "invalid-frame" } },
    });

    const large = {
      runId: "run-1",
      toolName: "write",
      toolCallId: "x".repeat(458),
      params: { c: "x".repeat(96 * 1024) },
    };
    try {
      harness.sendRequest(WORKER_TOOL_ADMISSION_METHOD, large, "large");
      await waitForWorkerProtocol(() => expect(admitTool).toHaveBeenCalledOnce());
      expect(admitSignal?.aborted).toBe(false);
      harness.sendRequest("worker.heartbeat", { sentAtMs: 1, status: "busy" }, "hb");
      await waitForWorkerProtocol(() => expect(hasId("hb")).toBe(true));
    } finally {
      deferred.resolve({ ok: true, result: { outcome: "allow" } });
    }
    await waitForWorkerProtocol(() => expect(hasId("large")).toBe(true));
    expect(harness.close).not.toHaveBeenCalled();

    admitTool.mockRejectedValueOnce(new Error("x".repeat(400)));
    harness.sendRequest(
      WORKER_TOOL_ADMISSION_METHOD,
      { runId: "run-1", toolName: "exec", toolCallId: "boom" },
      "boom",
    );
    await waitForWorkerProtocol(() => expect(hasId("boom")).toBe(true));
    const boomReply = harness.responses.find((f) => (f as { id?: string }).id === "boom") as
      | { ok?: boolean; error?: { message?: string } }
      | undefined;
    expect(boomReply?.ok).toBe(false);
    expect(boomReply?.error?.message?.length).toBeLessThanOrEqual(256);
    expect(harness.close).not.toHaveBeenCalled();

    const tooBig = {
      runId: "run-1",
      toolName: "write",
      toolCallId: "c2",
      params: { c: "x".repeat(WORKER_PROTOCOL_MAX_TOOL_ADMISSION_PAYLOAD_BYTES + 1024) },
    };
    harness.sendRequest(WORKER_TOOL_ADMISSION_METHOD, tooBig, "too-big");
    await waitForWorkerProtocol(() =>
      expect(harness.close).toHaveBeenCalledWith(1009, "invalid-frame"),
    );
  });
});
