import { setImmediate as nextEventLoopTurn } from "node:timers/promises";
import { expectDefined } from "openclaw/plugin-sdk/expect-runtime";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import type { OpenAsyncKeyedStoreOptions } from "openclaw/plugin-sdk/plugin-state-runtime";
import {
  createPluginStateKeyedStoreV2ForTests,
  resetPluginStateStoreForTests,
} from "openclaw/plugin-sdk/plugin-state-test-runtime";
import type { RealtimeVoiceProviderPlugin } from "openclaw/plugin-sdk/realtime-voice";
import { closeOpenClawStateDatabaseAsync } from "openclaw/plugin-sdk/sqlite-runtime-testing";
import type { WebSocket } from "openclaw/plugin-sdk/websocket-runtime";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { createVoiceCallServiceContext, registerVoiceCall } from "../index.test-harness.js";
import { normalizeVoiceCallConfig, type VoiceCallConfig } from "./config.js";
import { CallManager } from "./manager.js";
import { createTestStorePath, FakeProvider, makePersistedCall } from "./manager.test-harness.js";
import { findCallInStore } from "./manager/store.js";
import * as callStore from "./manager/store.js";
import { CallNeedsHangupError, ProviderHttpError } from "./providers/base.js";
import { setVoiceCallStateRuntime } from "./runtime-state.js";
import type { VoiceCallRuntime } from "./runtime.js";
import {
  CallRecordSchema,
  type AnswerCallInput,
  type CallRecord,
  type InitiateCallInput,
} from "./types.js";
import { makeBridge } from "./webhook/realtime-call-control.test-helpers.js";
import { speakOnRealtimeBridge } from "./webhook/realtime-call-session-control.js";
import { RealtimeCallHandler } from "./webhook/realtime-handler.js";
import {
  connectCarrierStream,
  makeRealtimeProvider,
  sendCarrierStart,
} from "./webhook/realtime-handler.lifecycle.test-helpers.js";
import { StreamDisconnectGrace } from "./webhook/stream-disconnect-grace.js";
import { connectWs, startUpgradeWsServer, waitForClose } from "./websocket-test-support.js";

let registeredRuntime: VoiceCallRuntime;

// mock-isolation: Keep telephony startup outside these registered-boundary manager tests.
vi.mock("../runtime-entry.js", () => ({
  createVoiceCallRuntime: vi.fn(async () => registeredRuntime),
}));

const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
const persistCallRecord = callStore.persistCallRecord;
const fixtureCleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of fixtureCleanups.splice(0).toReversed()) {
    await cleanup();
  }
});

function registerSteeringTool(runtime: VoiceCallRuntime, requesterSessionKey: string) {
  registeredRuntime = runtime;
  const serviceContext = createVoiceCallServiceContext({ stateDir: "", logger });
  const { service, toolFactory } = registerVoiceCall({
    config: {
      provider: "mock",
      inboundPolicy: "allowlist",
      realtime: { enabled: true },
    },
    logger,
  });
  void service.start(serviceContext);
  onTestFinished(async () => {
    await service?.stop?.(serviceContext);
    delete (globalThis as Record<PropertyKey, unknown>)[
      Symbol.for("openclaw.voice-call.runtimeCoordinator")
    ];
  });
  return toolFactory({ sessionKey: requesterSessionKey });
}

async function prepareSteering(
  manager: CallManager,
  config: VoiceCallConfig,
  requester = "agent:main:owner",
) {
  const { callId } = await manager.initiateCall("+15550002222", undefined, {
    message: "Book a table",
    mode: "conversation",
    requesterSessionKey: "agent:main:owner",
  });
  const triggerGreeting = vi.fn();
  const bridges = new Map([[callId, { triggerGreeting }]]);
  const runtime = {
    config,
    manager,
    webhookServer: {
      speakRealtime: (id: string, instructions: string) =>
        speakOnRealtimeBridge(bridges, id, instructions),
    },
    stop: vi.fn(async () => {}),
  } as unknown as VoiceCallRuntime;
  return { callId, triggerGreeting, tool: registerSteeringTool(runtime, requester) };
}

async function createDelayedStore(
  fixtureOptions: { initialize?: boolean; provider?: FakeProvider; realtime?: boolean } = {},
) {
  const storePath = createTestStorePath();
  const writes: Promise<void>[] = [];
  const persistence = vi.spyOn(callStore, "persistCallRecord").mockImplementation((...args) => {
    const work = persistCallRecord(...args);
    writes.push(work);
    return work;
  });
  const gates: ReturnType<typeof createDeferred<void>>[] = [];
  let nextWrite: (() => Promise<void>) | undefined;
  setVoiceCallStateRuntime({
    state: {
      resolveStateDir: () => storePath,
      openKeyedStoreV2: <T>(options: OpenAsyncKeyedStoreOptions) => {
        const store = createPluginStateKeyedStoreV2ForTests<T>("voice-call", options, {
          assertCurrent() {},
        });
        return {
          ...store,
          async register(...args: Parameters<typeof store.register>) {
            if (
              (options.namespace === "call-record-events" ||
                options.namespace === "inbound-call-refusals") &&
              nextWrite
            ) {
              const hold = nextWrite;
              nextWrite = undefined;
              await hold();
            }
            await store.register(...args);
          },
        };
      },
      openChannelIngressQueue: () => {
        throw new Error("Unused ingress queue");
      },
      openChannelIngressDrain: () => {
        throw new Error("Unused ingress drain");
      },
    },
  });
  const provider = fixtureOptions.provider ?? new FakeProvider();
  const config = normalizeVoiceCallConfig({
    provider: provider.name,
    realtime: { enabled: fixtureOptions.realtime ?? false },
    fromNumber: "+15550000000",
    maxConcurrentCalls: 1,
  });
  const manager = new CallManager(config, storePath);
  fixtureCleanups.push(async () => {
    for (const gate of gates) {
      gate.resolve();
    }
    await manager.stop();
    await Promise.allSettled(writes);
    persistence.mockRestore();
    await closeOpenClawStateDatabaseAsync();
    resetPluginStateStoreForTests();
  });
  const initialize = () => manager.initialize(provider, "https://fixture.invalid/voice/webhook");
  if (fixtureOptions.initialize !== false) {
    await initialize();
  }
  return {
    manager,
    config,
    provider,
    storePath,
    initialize,
    read: (callId: string) => findCallInStore(storePath, callId),
    persist: (callId: string, providerCallId: string, overrides = {}) =>
      callStore.persistCallRecord(
        storePath,
        CallRecordSchema.parse(
          makePersistedCall({
            callId,
            providerCallId,
            startedAt: Date.now(),
            ...overrides,
          }),
        ),
      ),
    holdNextWrite(this: void) {
      const entered = createDeferred<void>();
      const release = createDeferred<void>();
      gates.push(release);
      let fail = false;
      nextWrite = async () => {
        entered.resolve();
        await release.promise;
        if (fail) {
          throw new Error("Synthetic delayed persistence failure");
        }
      };
      return {
        entered: entered.promise,
        release: () => release.resolve(),
        fail: () => {
          fail = true;
          release.resolve();
        },
      };
    },
  };
}

function answeredEvent(call: CallRecord, id: string) {
  return {
    id,
    type: "call.answered" as const,
    callId: call.callId,
    providerCallId: call.providerCallId,
    timestamp: Date.now(),
  };
}

it.each(["partial", "speech-start"] as const)(
  "stores realtime dialogue by turn start when caller finals arrive after replies (%s)",
  async (start) => {
    const { manager, config, read } = await createDelayedStore({
      provider: new FakeProvider("twilio"),
      realtime: true,
    });
    const { callId } = await manager.initiateCall("+15550000001");
    const ready = createDeferred<Parameters<RealtimeVoiceProviderPlugin["createBridge"]>[0]>();
    const lifecycle = new StreamDisconnectGrace(() => {});
    const handler = new RealtimeCallHandler(
      config.realtime,
      manager,
      () => ({
        agentId: "main",
        instructions: "Synthetic dialogue fixture.",
        provider: makeRealtimeProvider((request) =>
          makeBridge({ connect: async () => ready.resolve(request) }),
        ),
        providerConfig: {},
      }),
      config.serve.path,
      lifecycle,
    );
    const { ws } = await connectCarrierStream(handler, "request-uuid");
    sendCarrierStart(ws, "dialogue-stream", "request-uuid");
    const callbacks = await ready.promise;
    let now = Date.now();
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    try {
      for (const reply of ["First answer", "Second answer"]) {
        if (start === "speech-start") {
          callbacks.onEvent?.({ direction: "server", type: "input_audio_buffer.speech_started" });
        } else {
          callbacks.onTranscript?.("user", "Yes.", false);
        }
        now += 10;
        callbacks.onTranscript?.("assistant", reply, false);
        now += 10;
        callbacks.onTranscript?.("assistant", reply, true);
        now += 10;
        callbacks.onTranscript?.("user", "Yes.", true);
        now += 10;
      }
      await handler.close();
      resetPluginStateStoreForTests();
      expect((await read(callId))?.transcript.map(({ speaker, text }) => [speaker, text])).toEqual([
        ["user", "Yes."],
        ["bot", "First answer"],
        ["user", "Yes."],
        ["bot", "Second answer"],
      ]);
    } finally {
      clock.mockRestore();
      await handler.close();
      lifecycle.close();
    }
  },
);

it("reserves pending capacity without publishing or dialing an uncommitted call", async () => {
  const { manager, provider, holdNextWrite } = await createDelayedStore();
  const dial = vi.spyOn(provider, "initiateCall");
  const gate = holdNextWrite();
  const first = manager.initiateCall("+15550000001");
  void first.catch(() => {});
  await gate.entered;
  expect(manager.getActiveCalls()).toHaveLength(0);
  expect(dial).not.toHaveBeenCalled();
  await expect(manager.initiateCall("+15550000002")).resolves.toMatchObject({
    success: false,
    error: "Maximum concurrent calls (1) reached",
  });
  gate.fail();
  await expect(first).rejects.toThrow("Synthetic delayed persistence failure");
  expect(manager.getActiveCalls()).toHaveLength(0);
  await expect(manager.initiateCall("+15550000002")).resolves.toMatchObject({ success: true });
  expect(dial).toHaveBeenCalledOnce();
});

it("reserves inbound provider slots and reuses an existing call's admission", async () => {
  const { manager, config } = await createDelayedStore();
  config.inboundPolicy = "open";

  await manager.processEvent({
    id: "evt-existing-inbound",
    type: "call.initiated",
    callId: "existing-inbound",
    providerCallId: "existing-inbound",
    direction: "inbound",
    from: "+15550001111",
    to: "+15550000000",
    timestamp: Date.now(),
  });
  expect(manager.getActiveCalls()).toHaveLength(1);
  expect(await manager.admitInboundCall("existing-inbound")).toBe(true);

  await manager.endCall(manager.getActiveCalls()[0]?.callId ?? "");
  expect(manager.getActiveCalls()).toHaveLength(0);
  expect(await manager.admitInboundCall("provider-new")).toBe(true);
  expect(await manager.admitInboundCall("provider-new")).toBe(true);
  expect(await manager.admitInboundCall("provider-other")).toBe(false);
  manager.releaseInboundCallAdmission("provider-new");
  expect(await manager.admitInboundCall("provider-other")).toBe(true);
});

it("keeps a first-seen completion out of capacity and retains both refusal IDs", async () => {
  const { manager, config, provider } = await createDelayedStore();
  config.inboundPolicy = "open";
  config.maxConcurrentCalls = 1;
  const inbound = {
    direction: "inbound" as const,
    from: "+15550001111",
    to: "+15550000000",
    timestamp: Date.now(),
  };
  await manager.processEvent({
    ...inbound,
    id: "live",
    type: "call.initiated",
    callId: "live",
    providerCallId: "live",
  });
  await manager.processEvent({
    ...inbound,
    id: "done",
    type: "call.ended",
    reason: "completed",
    callId: "done",
    providerCallId: "done",
  });
  expect(await manager.getCallFromMemoryOrStore("done")).toMatchObject({ endReason: "completed" });
  expect(provider.hangupCalls).toHaveLength(0);
  expect(manager.getActiveCalls().map((c) => c.providerCallId)).toEqual(["live"]);
  await manager.processEvent({
    ...inbound,
    id: "full",
    type: "call.initiated",
    callId: "internal",
    providerCallId: "external",
  });
  const saved = await manager.getCallFromMemoryOrStore("internal");
  expect(saved).toMatchObject({
    callId: "internal",
    providerCallId: "external",
    metadata: { rejectionReason: "max-concurrent-calls" },
  });
  expect(await manager.getCallFromMemoryOrStore("external")).toEqual(saved);
  expect(await manager.admitInboundCall("direct", { realtimeRefusalKey: "verified" })).toBe(false);
  expect(await manager.getCallFromMemoryOrStore("direct")).toMatchObject({
    processedEventIds: ["verified"],
    metadata: { realtimeRefusalKey: "verified" },
  });
});

it("retains the signed realtime decision when a Twilio status callback refused first", async () => {
  const { manager, config, provider } = await createDelayedStore({
    provider: new FakeProvider("twilio"),
  });
  config.inboundPolicy = "open";
  config.maxConcurrentCalls = 1;
  const event = {
    type: "call.initiated" as const,
    direction: "inbound" as const,
    from: "+15550001111",
    to: "+15550000000",
    timestamp: Date.now(),
  };
  await manager.processEvent({ ...event, id: "live", callId: "live", providerCallId: "live" });
  await manager.processEvent({ ...event, id: "status", callId: "full", providerCallId: "full" });
  expect(await manager.admitInboundCall("full", { realtimeRefusalKey: "voice" })).toBe(false);
  await manager.rememberRealtimeRefusal("full", "voice");
  expect(await manager.getCallFromMemoryOrStore("full")).toMatchObject({
    processedEventIds: ["status", "voice"],
    metadata: { realtimeRefusalKeys: ["voice"] },
  });
  expect(provider.hangupCalls).toHaveLength(1);
});

it("records an early capacity refusal so a late callback cannot create a phantom call", async () => {
  const { manager, config, read } = await createDelayedStore();
  config.inboundPolicy = "open";
  await manager.processEvent({
    id: "evt-fill-slot",
    type: "call.initiated",
    callId: "active-inbound",
    providerCallId: "active-inbound",
    direction: "inbound",
    from: "+15550001111",
    to: "+15550000000",
    timestamp: Date.now(),
  });
  expect(await manager.admitInboundCall("provider-refused")).toBe(false);
  await manager.recordInboundCapacityRejection({
    providerCallId: "provider-refused",
    from: "+15550002222",
    to: "+15550000000",
  });
  expect((await read("provider-refused"))?.metadata?.rejectionReason).toBe("max-concurrent-calls");

  await manager.endCall(manager.getActiveCalls()[0]?.callId ?? "");
  expect(await manager.admitInboundCall("provider-refused")).toBe(false);
  await manager.processEvent({
    id: "evt-late-refused-callback",
    type: "call.ringing",
    callId: "provider-refused",
    providerCallId: "provider-refused",
    direction: "inbound",
    from: "+15550002222",
    to: "+15550000000",
    timestamp: Date.now(),
  });
  expect(manager.getActiveCalls()).toHaveLength(0);
});

it("does not reserve or overwrite a retained completed call from a late TwiML", async () => {
  const { manager, config, read } = await createDelayedStore();
  config.inboundPolicy = "open";
  await manager.processEvent({
    id: "evt-completed-call",
    type: "call.initiated",
    callId: "completed-call-uuid",
    providerCallId: "CA-completed",
    direction: "inbound",
    from: "+15550004444",
    to: "+15550000000",
    timestamp: Date.now(),
  });
  await manager.processEvent({
    id: "evt-completed-end",
    type: "call.ended",
    callId: "completed-call-uuid",
    providerCallId: "CA-completed",
    timestamp: Date.now(),
    reason: "completed",
  });

  expect(await manager.admitInboundCall("CA-completed")).toBe(false);
  await manager.recordInboundCapacityRejection({
    providerCallId: "CA-completed",
    from: "+15550004444",
    to: "+15550000000",
  });
  const record = await read("CA-completed");
  expect(record?.state).not.toBe("hangup-bot");
  expect(record?.metadata?.rejectionReason).toBeUndefined();
});

it("re-admits a stored inbound-policy refusal under the current policy", async () => {
  const { manager, config, persist, read } = await createDelayedStore();
  config.inboundPolicy = "open";
  await persist("retained-policy-provider", "retained-policy-provider", {
    direction: "inbound",
    state: "hangup-bot",
    from: "+15550004444",
    startedAt: 1_700_000_000_000,
    endedAt: 1_700_000_001_000,
    endReason: "hangup-bot",
    processedEventIds: ["evt-legacy-policy"],
    metadata: { rejectionReason: "inbound-policy" },
  });
  expect(
    await manager.admitInboundCall("retained-policy-provider", {
      from: "+15550004444",
      to: "+15550000000",
    }),
  ).toBe(true);
  manager.releaseInboundCallAdmission("retained-policy-provider");
  const record = await read("retained-policy-provider");
  expect(record).toMatchObject({
    startedAt: 1_700_000_000_000,
    endedAt: 1_700_000_001_000,
    metadata: { rejectionReason: "inbound-policy" },
  });
});

it("records a capacity refusal when an allowed stored policy refusal finds the limit full", async () => {
  const { manager, config, persist, read } = await createDelayedStore();
  config.inboundPolicy = "open";
  await persist("retained-policy-full", "retained-policy-full", {
    direction: "inbound",
    state: "hangup-bot",
    from: "+15550004444",
    startedAt: 1_700_000_000_000,
    endedAt: 1_700_000_001_000,
    endReason: "hangup-bot",
    processedEventIds: ["evt-legacy-policy"],
    metadata: { rejectionReason: "inbound-policy" },
  });
  await manager.processEvent({
    id: "evt-fill-capacity",
    type: "call.initiated",
    callId: "filled-capacity-provider",
    providerCallId: "filled-capacity-provider",
    direction: "inbound",
    from: "+15550005555",
    to: "+15550000000",
    timestamp: Date.now(),
  });
  expect(
    await manager.admitInboundCall("retained-policy-full", {
      from: "+15550004444",
      to: "+15550000000",
    }),
  ).toBe(false);
  const record = await read("retained-policy-full");
  expect(record).toMatchObject({
    startedAt: 1_700_000_000_000,
    endedAt: 1_700_000_001_000,
    processedEventIds: ["evt-legacy-policy"],
    metadata: { rejectionReason: "max-concurrent-calls" },
  });
});

it("ignores a completed carrier call after a legacy policy refusal", async () => {
  const { manager, config, persist } = await createDelayedStore();
  config.inboundPolicy = "open";
  await persist("CA-shared-legacy-refusal", "CA-shared-legacy-refusal", {
    direction: "inbound",
    state: "hangup-bot",
    from: "+15550004444",
    endedAt: 1_700_000_001_000,
    endReason: "hangup-bot",
    metadata: { rejectionReason: "inbound-policy" },
  });
  await persist("completed-carrier-call", "CA-shared-legacy-refusal", {
    direction: "inbound",
    state: "completed",
    from: "+15550004444",
    endedAt: 1_700_000_003_000,
    endReason: "completed",
    processedEventIds: ["evt-completed"],
  });

  expect(
    await manager.admitInboundCall("CA-shared-legacy-refusal", {
      from: "+15550004444",
      to: "+15550000000",
    }),
  ).toBe(false);
  expect(manager.getActiveCalls()).toHaveLength(0);
});

it("waits for an in-flight capacity refusal before acknowledging a status callback", async () => {
  const { manager, config, holdNextWrite } = await createDelayedStore();
  config.inboundPolicy = "open";
  await manager.processEvent({
    id: "evt-fill-pending-refusal-capacity",
    type: "call.initiated",
    callId: "filled-pending-refusal-provider",
    providerCallId: "filled-pending-refusal-provider",
    direction: "inbound",
    from: "+15550005555",
    to: "+15550000000",
    timestamp: Date.now(),
  });

  const readEntered = createDeferred<void>();
  const releaseRead = createDeferred<void>();
  const realFindByProvider = callStore.findCallByProviderCallIdInStore;
  let delayed = false;
  const readSpy = vi
    .spyOn(callStore, "findCallByProviderCallIdInStore")
    .mockImplementation(async (...args) => {
      if (!delayed && args[1] === "status-refusal-pending") {
        delayed = true;
        readEntered.resolve();
        await releaseRead.promise;
      }
      return await realFindByProvider(...args);
    });
  onTestFinished(() => readSpy.mockRestore());

  const gate = holdNextWrite();
  const statusCallback = manager.processEvent({
    id: "evt-pending-refusal-status",
    type: "call.ringing",
    callId: "status-refusal-pending",
    providerCallId: "status-refusal-pending",
    direction: "inbound",
    from: "+15550008888",
    to: "+15550000000",
    timestamp: Date.now(),
  });
  await readEntered.promise;

  let refusalFailure: unknown;
  const refusal = manager
    .recordInboundCapacityRejection({
      providerCallId: "status-refusal-pending",
      from: "+15550008888",
      to: "+15550000000",
    })
    .catch((error: unknown) => {
      refusalFailure = error;
    });
  releaseRead.resolve();
  await gate.entered;

  let statusSettled = false;
  void statusCallback.then(
    () => {
      statusSettled = true;
    },
    () => {
      statusSettled = true;
    },
  );
  await Promise.resolve();
  expect(statusSettled).toBe(false);

  gate.fail();
  await expect(statusCallback).rejects.toThrow("Synthetic delayed persistence failure");
  await refusal;
  expect(String(refusalFailure)).toContain("Synthetic delayed persistence failure");
});

it("waits for a capacity refusal when a restored status callback key is replayed", async () => {
  const { manager, config, initialize, persist, holdNextWrite } = await createDelayedStore({
    initialize: false,
  });
  config.inboundPolicy = "open";
  await persist("CA-replayed-policy-refusal", "CA-replayed-policy-refusal", {
    direction: "inbound",
    state: "hangup-bot",
    from: "+15550004444",
    endedAt: 1_700_000_001_000,
    endReason: "hangup-bot",
    processedEventIds: ["evt-replayed-status"],
    metadata: { rejectionReason: "inbound-policy" },
  });
  await initialize();
  await manager.processEvent({
    id: "evt-fill-replayed-capacity",
    type: "call.initiated",
    callId: "filled-replayed-capacity-provider",
    providerCallId: "filled-replayed-capacity-provider",
    direction: "inbound",
    from: "+15550005555",
    to: "+15550000000",
    timestamp: Date.now(),
  });

  const readEntered = createDeferred<void>();
  const releaseRead = createDeferred<void>();
  const realFindByProvider = callStore.findCallByProviderCallIdInStore;
  let delayed = false;
  const readSpy = vi
    .spyOn(callStore, "findCallByProviderCallIdInStore")
    .mockImplementation(async (...args) => {
      if (!delayed && args[1] === "CA-replayed-policy-refusal") {
        delayed = true;
        readEntered.resolve();
        await releaseRead.promise;
      }
      return await realFindByProvider(...args);
    });
  onTestFinished(() => readSpy.mockRestore());

  const gate = holdNextWrite();
  const statusCallback = manager.processEvent({
    id: "evt-replayed-status",
    type: "call.ringing",
    callId: "CA-replayed-policy-refusal",
    providerCallId: "CA-replayed-policy-refusal",
    direction: "inbound",
    from: "+15550004444",
    to: "+15550000000",
    timestamp: Date.now(),
  });
  await readEntered.promise;

  let refusalFailure: unknown;
  const refusal = manager
    .recordInboundCapacityRejection({
      providerCallId: "CA-replayed-policy-refusal",
      from: "+15550004444",
      to: "+15550000000",
    })
    .catch((error: unknown) => {
      refusalFailure = error;
    });
  releaseRead.resolve();
  await gate.entered;

  let statusSettled = false;
  void statusCallback.then(
    () => {
      statusSettled = true;
    },
    () => {
      statusSettled = true;
    },
  );
  await Promise.resolve();
  expect(statusSettled).toBe(false);

  gate.fail();
  await expect(statusCallback).rejects.toThrow("Synthetic delayed persistence failure");
  await refusal;
  expect(String(refusalFailure)).toContain("Synthetic delayed persistence failure");
});

it("releases the Telnyx stream and admits the next caller after a definitive answer failure", async () => {
  const { manager, config, provider } = await createDelayedStore({
    provider: new FakeProvider("telnyx"),
    realtime: true,
  });
  config.inboundPolicy = "open";
  config.maxConcurrentCalls = 1;
  const issue = vi.fn(() => ({ token: "issued", streamUrl: "wss://example.test/media" }));
  const release = vi.fn();
  manager.streamSessionIssuer = issue;
  manager.releaseStreamSessionsForCall = release;
  Object.assign(provider, {
    answerCall: async ({ issueStream, providerCallId }: AnswerCallInput) => {
      issueStream?.();
      if (providerCallId === "first") {
        throw new CallNeedsHangupError("answer rejected");
      }
    },
  });
  const receive = (id: string) =>
    manager.processEvent({
      id: "evt-" + id,
      type: "call.initiated",
      callId: id,
      providerCallId: id,
      direction: "inbound",
      from: "+15550006666",
      to: "+15550000000",
      timestamp: Date.now(),
    });
  await receive("first");
  await vi.waitFor(() => expect(release).toHaveBeenCalledWith(expect.any(String), "first"));
  expect(issue).toHaveBeenCalledOnce();
  expect(manager.getActiveCalls()).toHaveLength(0);
  await receive("second");
  expect(manager.getActiveCalls().map((call) => call.providerCallId)).toEqual(["second"]);
});

it("retires pending stream sessions when a call finalizes", async () => {
  const { manager, config } = await createDelayedStore();
  config.inboundPolicy = "open";
  const release = vi.fn();
  manager.releaseStreamSessionsForCall = release;
  await manager.processEvent({
    id: "evt-finalized-call",
    type: "call.initiated",
    callId: "CA-finalized-call",
    providerCallId: "CA-finalized-call",
    direction: "inbound",
    from: "+15550006666",
    to: "+15550000000",
    timestamp: Date.now(),
  });
  const call = expectDefined(manager.getActiveCalls()[0], "active inbound call");
  await manager.endCall(call.callId);
  expect(release).toHaveBeenCalledWith(call.callId, call.providerCallId);
});

it("keeps Telnyx call state and stream credential after an inconclusive placement", async () => {
  const { manager, config, provider } = await createDelayedStore({
    provider: new FakeProvider("telnyx"),
    realtime: true,
  });
  Object.assign(provider, {
    isDefinitiveCallPlacementFailure: (error: unknown) =>
      error instanceof ProviderHttpError && error.status >= 400 && error.status < 500,
  });
  const bridgeCreated = createDeferred<void>();
  const createBridge = vi.fn<RealtimeVoiceProviderPlugin["createBridge"]>(() => {
    bridgeCreated.resolve();
    return makeBridge({ submitToolResult: () => {} });
  });
  const streamDisconnectLifecycle = new StreamDisconnectGrace(() => {});
  const handler = new RealtimeCallHandler(
    config.realtime,
    manager,
    () => ({
      agentId: "main",
      instructions: "Synthetic realtime fixture.",
      provider: {
        id: "test-realtime",
        label: "Test realtime",
        isConfigured: () => true,
        createBridge,
      },
      providerConfig: {},
    }),
    config.serve.path,
    streamDisconnectLifecycle,
  );
  manager.streamSessionIssuer = (request) => handler.tryIssueStreamSession(request);
  manager.releaseStreamSessionsForCall = (callId, providerCallId) =>
    handler.releaseStreamSessionsForCall(callId, providerCallId);
  let dialed: InitiateCallInput | undefined;
  const initiate = vi.spyOn(provider, "initiateCall").mockImplementation(async (input) => {
    dialed = input;
    throw new ProviderHttpError(504, "Telnyx API error: 504 gateway timeout");
  });
  let server: Awaited<ReturnType<typeof startUpgradeWsServer>> | undefined;
  let ws: WebSocket | undefined;
  try {
    const placement = await manager.initiateCall("+15550000001", undefined, {
      mode: "conversation",
    });
    expect(placement).toMatchObject({ success: false });
    expect(placement.error).toContain("504 gateway timeout");
    const call = expectDefined(manager.getCall(placement.callId), "unresolved Telnyx call");
    expect(call.state).toBe("initiated");
    expect(call.providerCallId).toBeUndefined();
    expect(manager.getActiveCalls()).toHaveLength(1);
    const streamUrl = expectDefined(dialed?.streamUrl, "issued Telnyx stream URL");
    const providerCallId = "inconclusive-provider-id";
    await manager.processEvent({
      id: "evt-inconclusive-carrier-initiated",
      type: "call.initiated",
      callId: call.callId,
      providerCallId,
      direction: "outbound",
      from: call.from,
      to: call.to,
      timestamp: Date.now(),
    });
    expect(manager.getCall(call.callId)?.providerCallId).toBe(providerCallId);

    server = await startUpgradeWsServer({
      urlPath: new URL(streamUrl).pathname,
      onUpgrade: (request, socket, head) => handler.handleWebSocketUpgrade(request, socket, head),
    });
    ws = await connectWs(server.url);
    ws.send(
      JSON.stringify({
        event: "start",
        stream_id: "inconclusive-stream",
        start: { call_control_id: providerCallId },
      }),
    );
    await bridgeCreated.promise;
    expect(createBridge).toHaveBeenCalledOnce();

    await manager.processEvent({
      id: "evt-inconclusive-ended",
      type: "call.ended",
      callId: call.callId,
      providerCallId,
      timestamp: Date.now(),
      reason: "completed",
    });
    expect(manager.getCall(call.callId)).toBeUndefined();
  } finally {
    ws?.terminate();
    try {
      await handler.close();
      await server?.close();
    } finally {
      streamDisconnectLifecycle.close();
    }
    initiate.mockRestore();
  }
});

it("keeps Telnyx call state and stream credential after the provider-ID write fails", async () => {
  const { manager, config, provider, holdNextWrite } = await createDelayedStore({
    provider: new FakeProvider("telnyx"),
    realtime: true,
  });
  const bridgeCreated = createDeferred<void>();
  const createBridge = vi.fn<RealtimeVoiceProviderPlugin["createBridge"]>(() => {
    bridgeCreated.resolve();
    return makeBridge({ submitToolResult: () => {} });
  });
  const streamDisconnectLifecycle = new StreamDisconnectGrace(() => {});
  const handler = new RealtimeCallHandler(
    config.realtime,
    manager,
    () => ({
      agentId: "main",
      instructions: "Synthetic realtime fixture.",
      provider: {
        id: "test-realtime",
        label: "Test realtime",
        isConfigured: () => true,
        createBridge,
      },
      providerConfig: {},
    }),
    config.serve.path,
    streamDisconnectLifecycle,
  );
  manager.streamSessionIssuer = (request) => handler.tryIssueStreamSession(request);
  manager.releaseStreamSessionsForCall = (callId, providerCallId) =>
    handler.releaseStreamSessionsForCall(callId, providerCallId);
  const dialed = createDeferred<InitiateCallInput>();
  let bindingWrite: ReturnType<typeof holdNextWrite> | undefined;
  const providerCallId = "accepted-provider-id";
  const initiate = vi.spyOn(provider, "initiateCall").mockImplementation(async (input) => {
    dialed.resolve(input);
    bindingWrite = holdNextWrite();
    return { providerCallId, status: "initiated" };
  });
  let server: Awaited<ReturnType<typeof startUpgradeWsServer>> | undefined;
  let ws: WebSocket | undefined;
  try {
    const placement = manager.initiateCall("+15550000001", undefined, { mode: "conversation" });
    const input = await dialed.promise;
    const write = expectDefined(bindingWrite, "pending provider-ID write");
    await write.entered;
    write.fail();
    const result = await placement;
    expect(result.success).toBe(false);
    expect(result.error).toContain("saving the call failed");
    expect(result.error).toContain(result.callId);
    expect(result.error).toContain(providerCallId);
    const call = expectDefined(manager.getCall(result.callId), "recovered Telnyx call");
    expect(call.providerCallId).toBe(providerCallId);
    expect(manager.getActiveCalls()).toHaveLength(1);
    const streamUrl = expectDefined(input.streamUrl, "issued Telnyx stream URL");
    await manager.processEvent({
      id: "evt-writefail-carrier-initiated",
      type: "call.initiated",
      callId: call.callId,
      providerCallId,
      direction: "outbound",
      from: call.from,
      to: call.to,
      timestamp: Date.now(),
    });
    server = await startUpgradeWsServer({
      urlPath: new URL(streamUrl).pathname,
      onUpgrade: (request, socket, head) => handler.handleWebSocketUpgrade(request, socket, head),
    });
    ws = await connectWs(server.url);
    ws.send(
      JSON.stringify({
        event: "start",
        stream_id: "write-failed-stream",
        start: { call_control_id: providerCallId },
      }),
    );
    await bridgeCreated.promise;
    expect(createBridge).toHaveBeenCalledOnce();
    await manager.processEvent({
      id: "evt-writefail-ended",
      type: "call.ended",
      callId: call.callId,
      providerCallId,
      timestamp: Date.now(),
      reason: "completed",
    });
    expect(manager.getCall(call.callId)).toBeUndefined();
  } finally {
    ws?.terminate();
    try {
      await handler.close();
      await server?.close();
    } finally {
      streamDisconnectLifecycle.close();
    }
    initiate.mockRestore();
  }
});

it("keeps a registration-owned reservation when transport cleanup releases it", async () => {
  const { manager, config, holdNextWrite } = await createDelayedStore();
  config.inboundPolicy = "open";
  const gate = holdNextWrite();
  const pending = manager.processEvent({
    id: "evt-owned-reservation",
    type: "call.initiated",
    callId: "provider-owned-reservation",
    providerCallId: "provider-owned-reservation",
    direction: "inbound",
    from: "+15550003333",
    to: "+15550000000",
    timestamp: Date.now(),
  });
  await gate.entered;
  expect(manager.hasCallCapacity()).toBe(false);
  manager.releaseInboundCallAdmission("provider-owned-reservation");
  expect(manager.hasCallCapacity()).toBe(false);

  gate.release();
  await pending;
  expect(manager.getActiveCalls()).toHaveLength(1);
  await manager.endCall(manager.getActiveCalls()[0]?.callId ?? "");
  expect(manager.hasCallCapacity()).toBe(true);
});

it("reuses a pending reservation acquired during concurrent admission lookups", async () => {
  const { manager, config } = await createDelayedStore();
  config.inboundPolicy = "open";
  const details = { from: "+15550005555", to: "+15550000000" };
  const results = await Promise.all([
    manager.admitInboundCall("CA-concurrent", details),
    manager.admitInboundCall("CA-concurrent", details),
  ]);
  expect(results).toEqual([true, true]);
  expect(manager.hasCallCapacity()).toBe(false);
});

it("keeps an inbound admission after a failed save while a stream continuation remains", async () => {
  const { manager, config, holdNextWrite } = await createDelayedStore();
  config.inboundPolicy = "open";
  manager.setInboundStreamContinuationProbe(() => true);
  const gate = holdNextWrite();
  const pending = manager.processEvent({
    id: "evt-failed-save-continuation",
    type: "call.initiated",
    callId: "provider-failed-save",
    providerCallId: "provider-failed-save",
    direction: "inbound",
    from: "+15550006666",
    to: "+15550000000",
    timestamp: Date.now(),
  });
  await gate.entered;
  gate.fail();
  await expect(pending).rejects.toThrow("Synthetic delayed persistence failure");
  expect(manager.hasCallCapacity()).toBe(false);

  manager.releaseInboundCallAdmission("provider-failed-save");
  expect(manager.hasCallCapacity()).toBe(true);
});

it("shares a status-callback refusal settlement with realtime admission", async () => {
  const { manager, config, holdNextWrite } = await createDelayedStore();
  config.inboundPolicy = "open";
  expect(await manager.admitInboundCall("competing-pending")).toBe(true);

  const gate = holdNextWrite();
  const refusal = manager.processEvent({
    id: "evt-status-capacity-refusal",
    type: "call.ringing",
    callId: "status-refusal-provider",
    providerCallId: "status-refusal-provider",
    direction: "inbound",
    from: "+15550008888",
    to: "+15550000000",
    timestamp: Date.now(),
  });
  await gate.entered;
  manager.releaseInboundCallAdmission("competing-pending");
  expect(manager.hasCallCapacity()).toBe(true);

  let admitted: boolean | undefined;
  const admission = manager.admitInboundCall("status-refusal-provider").then((value) => {
    admitted = value;
    return value;
  });
  await Promise.resolve();
  expect(admitted).toBeUndefined();

  gate.release();
  await refusal;
  expect(await admission).toBe(false);
});

it.each(["foreign", "revoked", "allowed"] as const)(
  "checks registered steering admission and effects (%s)",
  async (admission) => {
    const { manager, config, provider, read, holdNextWrite } = await createDelayedStore({
      realtime: true,
    });
    const requester = admission === "foreign" ? "agent:main:stranger" : "agent:main:owner";
    const { callId, tool, triggerGreeting } = await prepareSteering(manager, config, requester);
    const turn = new AbortController();
    const gate = admission === "revoked" ? holdNextWrite() : undefined;
    const message = admission === "allowed" ? "Ask for a written quote" : "Promise a refund";
    const pending = tool.execute(admission, { action: "steer_call", callId, message }, turn.signal);
    if (gate) {
      await gate.entered;
      turn.abort(new Error("Requester turn ended"));
      gate.release();
    }
    const result = JSON.stringify(await pending);
    expect(result).toContain(
      {
        foreign: "requester",
        revoked: "Requester turn ended",
        allowed: '"success":true',
      }[admission],
    );
    const instructions = admission === "allowed" ? [message] : undefined;
    expect(manager.getCall(callId)?.metadata?.ownerInstructions).toEqual(instructions);
    if (admission === "revoked") {
      resetPluginStateStoreForTests();
    }
    expect((await read(callId))?.metadata?.ownerInstructions).toEqual(instructions);
    if (admission === "allowed") {
      expect(triggerGreeting).toHaveBeenCalledOnce();
      expect(triggerGreeting.mock.calls[0]?.[0]).toContain(message);
    } else {
      expect(triggerGreeting).not.toHaveBeenCalled();
    }
    expect(provider.playTtsCalls).toEqual([]);
  },
);

it.each(["committed", "failed", "retired"] as const)(
  "waits for the outbound provider binding before admitting a token-bound stream (%s)",
  async (outcome) => {
    const { manager, config, provider, storePath, holdNextWrite } = await createDelayedStore({
      provider: new FakeProvider("telnyx"),
      realtime: true,
    });
    const providerCallId = "native-provider-binding";
    const dialed = createDeferred<InitiateCallInput>();
    const bridgeCreated = createDeferred<void>();
    const frameReceived = createDeferred<void>();
    let bindingWrite: ReturnType<typeof holdNextWrite> | undefined;
    const initiate = vi.spyOn(provider, "initiateCall").mockImplementation(async (input) => {
      bindingWrite = holdNextWrite();
      dialed.resolve(input);
      return { providerCallId, status: "initiated" };
    });
    const createBridge = vi.fn<RealtimeVoiceProviderPlugin["createBridge"]>(() => {
      bridgeCreated.resolve();
      return makeBridge({ submitToolResult: () => {} });
    });
    const streamDisconnectLifecycle = new StreamDisconnectGrace(() => {});
    const handler = new RealtimeCallHandler(
      config.realtime,
      manager,
      () => ({
        agentId: "main",
        instructions: "Synthetic realtime fixture.",
        provider: {
          id: "test-realtime",
          label: "Test realtime",
          isConfigured: () => true,
          createBridge,
        },
        providerConfig: {},
      }),
      config.serve.path,
      streamDisconnectLifecycle,
    );
    manager.streamSessionIssuer = (request) => handler.issueStreamSession(request);
    let server: Awaited<ReturnType<typeof startUpgradeWsServer>> | undefined;
    let ws: WebSocket | undefined;
    const placement = manager.initiateCall("+15550000001", undefined, { mode: "conversation" });
    let retirement: ReturnType<CallManager["processEvent"]> | undefined;
    try {
      const input = await dialed.promise;
      const write = expectDefined(bindingWrite, "pending provider binding write");
      await write.entered;
      expect(manager.getCall(input.callId)?.providerCallId).toBeUndefined();
      if (outcome === "retired") {
        retirement = manager.processEvent({
          id: "terminal-before-stream-admission",
          type: "call.ended",
          callId: input.callId,
          providerCallId,
          timestamp: Date.now(),
          reason: "hangup-user",
        });
      }
      server = await startUpgradeWsServer({
        urlPath: new URL(expectDefined(input.streamUrl, "issued Telnyx stream URL")).pathname,
        onUpgrade: (request, socket, head) => {
          socket.once("data", () => frameReceived.resolve());
          handler.handleWebSocketUpgrade(request, socket, head);
        },
      });
      ws = await connectWs(server.url);
      const closed = waitForClose(ws);
      const admitted = Promise.race([
        bridgeCreated.promise.then(() => "bridge" as const),
        closed.then(() => "closed" as const),
      ]);
      ws.send(
        JSON.stringify({
          event: "start",
          stream_id: "native-binding-stream",
          start: { call_control_id: providerCallId },
        }),
      );
      await frameReceived.promise;
      expect(createBridge).not.toHaveBeenCalled();
      if (outcome === "failed") {
        write.fail();
      } else {
        write.release();
      }
      expect((await placement).success).toBe(outcome !== "failed");
      await retirement;
      expect(await admitted).toBe(outcome === "retired" ? "closed" : "bridge");
      if (outcome === "committed") {
        expect(createBridge).toHaveBeenCalledOnce();
        expect((await findCallInStore(storePath, input.callId))?.providerCallId).toBe(
          providerCallId,
        );
      } else if (outcome === "failed") {
        expect(createBridge).toHaveBeenCalledOnce();
        expect(manager.getCall(input.callId)?.providerCallId).toBe(providerCallId);
      } else {
        expect(createBridge).not.toHaveBeenCalled();
        expect(manager.getCall(input.callId)).toBeUndefined();
      }
      ws.terminate();
      await closed;
    } finally {
      bindingWrite?.release();
      ws?.terminate();
      try {
        await handler.close();
        await server?.close();
      } finally {
        streamDisconnectLifecycle.close();
      }
      await placement;
      await retirement;
      initiate.mockRestore();
    }
  },
);

it("keeps failed event drafts private and admits a duplicate only after rollback", async () => {
  const { manager, read, holdNextWrite } = await createDelayedStore();
  const placement = await manager.initiateCall("+15550000001");
  const call = manager.getCall(placement.callId)!;
  const gate = holdNextWrite();
  const event = answeredEvent(call, "answered-replay");
  const first = manager.processEvent(event);
  void first.catch(() => {});
  await gate.entered;
  const second = manager.processEvent({ ...event });
  expect(manager.getCall(call.callId)).toBe(call);
  expect(call.state).toBe("initiated");
  expect(call.answeredAt).toBeUndefined();
  expect(call.processedEventIds).not.toContain(event.id);
  gate.fail();
  await expect(first).rejects.toThrow("Synthetic delayed persistence failure");
  await expect(second).resolves.toMatchObject({ kind: "processed" });
  expect(manager.getCall(call.callId)).toBe(call);
  expect(call.state).toBe("answered");
  expect(call.processedEventIds.filter((id) => id === event.id)).toHaveLength(1);
  resetPluginStateStoreForTests();
  expect((await read(call.callId))?.state).toBe("answered");
});

it("drains an admitted event on stop without starting late playback or accepting new events", async () => {
  const { manager, provider, read, holdNextWrite } = await createDelayedStore();
  const placement = await manager.initiateCall("+15550000001", undefined, {
    mode: "notify",
    message: "Synthetic notification",
  });
  const call = manager.getCall(placement.callId)!;
  const gate = holdNextWrite();
  const event = manager.processEvent(answeredEvent(call, "stop-during-answered"));
  await gate.entered;
  let stopped = false;
  const stop = manager.stop().then(() => {
    stopped = true;
  });
  await expect(
    manager.processEvent({
      id: "late-event",
      type: "call.active",
      callId: call.callId,
      timestamp: Date.now(),
    }),
  ).rejects.toThrow("manager is stopping");
  expect(stopped).toBe(false);
  expect(provider.playTtsCalls).toHaveLength(0);
  gate.release();
  await event;
  await stop;
  expect(provider.playTtsCalls).toHaveLength(0);
  resetPluginStateStoreForTests();
  expect((await read(call.callId))?.state).toBe("answered");
});

it("does not hang up a rejected inbound call after stop begins during persistence", async () => {
  const { manager, provider, holdNextWrite } = await createDelayedStore();
  const gate = holdNextWrite();
  const event = manager.processEvent({
    id: "rejected-during-stop",
    type: "call.initiated",
    callId: "unknown-inbound",
    providerCallId: "provider-rejected",
    timestamp: Date.now(),
    direction: "inbound",
    from: "+15550000001",
    to: "+15550000000",
  });
  await gate.entered;
  const stopping = manager.stop();
  gate.release();
  await event;
  await stopping;
  expect(provider.hangupCalls).toHaveLength(0);
});

it("joins admitted restore checks without starting carrier work after a delayed expiry write", async () => {
  const { manager, provider, persist, read, initialize, holdNextWrite } = await createDelayedStore({
    initialize: false,
  });
  await persist("restored-active", "provider-active");
  await persist("restored-expired", "provider-expired", {
    startedAt: Date.now() - 400_000,
    answeredAt: Date.now() - 400_000,
  });
  const status = createDeferred<{ isTerminal: boolean; status: string }>();
  vi.spyOn(provider, "getCallStatus").mockImplementation(() => status.promise);
  const gate = holdNextWrite();
  const initialization = initialize();
  await gate.entered;
  let stopped = false;
  const stopping = manager.stop().then(() => {
    stopped = true;
  });
  gate.release();
  try {
    await expect.poll(async () => (await read("restored-expired"))?.state).toBe("timeout");
    expect(stopped).toBe(false);
    expect(provider.hangupCalls).toHaveLength(0);
  } finally {
    status.resolve({ isTerminal: false, status: "in-progress" });
  }
  await initialization;
  await stopping;
  expect(provider.hangupCalls).toHaveLength(0);
  expect((await read("restored-expired"))?.state).toBe("timeout");
});

it("publishes restored calls only after their missing live anchor is persisted", async () => {
  const { manager, persist, read, initialize, holdNextWrite } = await createDelayedStore({
    initialize: false,
  });
  await persist("restored-unanchored", "provider-unanchored", {
    startedAt: Date.now(),
    answeredAt: undefined,
    state: "speaking",
  });
  const gate = holdNextWrite();
  const initialization = initialize();
  try {
    await gate.entered;
    expect(manager.getActiveCalls()).toHaveLength(0);
    expect(manager.getCallByProviderCallId("provider-unanchored")).toBeUndefined();
  } finally {
    gate.release();
    await initialization;
  }
  expect(manager.getActiveCalls()).toHaveLength(1);
  expect((await read("restored-unanchored"))?.answeredAt).toBeTypeOf("number");
});

it("observes restore write failures while awaiting another carrier", async () => {
  const { manager, provider, persist, read, initialize } = await createDelayedStore({
    initialize: false,
  });
  await persist("restore-terminal-first", "provider-terminal-first");
  await persist("restore-expired-second", "provider-expired-second", {
    startedAt: Date.now() - 400_000,
    answeredAt: Date.now() - 400_000,
  });
  const originalPersist = expectDefined(
    vi.mocked(callStore.persistCallRecord).getMockImplementation(),
    "native persistence observer",
  );
  vi.mocked(callStore.persistCallRecord).mockImplementation((directory, call) =>
    call.callId === "restore-terminal-first" && call.state === "completed"
      ? Promise.reject(new Error("Synthetic terminal write failed"))
      : originalPersist(directory, call),
  );
  provider.getCallStatusResult = { isTerminal: true, status: "completed" };
  const carrierStarted = createDeferred<void>();
  const releaseCarrier = createDeferred<void>();
  vi.spyOn(provider, "hangupCall").mockImplementation(async () => {
    carrierStarted.resolve();
    await releaseCarrier.promise;
  });
  const unhandled: unknown[] = [];
  const capture = (error: unknown) => {
    unhandled.push(error);
  };
  process.on("unhandledRejection", capture);
  const initialization = initialize();
  void initialization.catch(() => {});
  try {
    await carrierStarted.promise;
    await nextEventLoopTurn();
    expect(unhandled).toEqual([]);
  } finally {
    releaseCarrier.resolve();
    try {
      await expect(initialization).rejects.toThrow("Synthetic terminal write failed");
      expect(manager.getActiveCalls()).toHaveLength(0);
      expect((await read("restore-terminal-first"))?.state).toBe("answered");
    } finally {
      process.off("unhandledRejection", capture);
    }
  }
});
