import { setImmediate as nextEventLoopTurn } from "node:timers/promises";
import { expectDefined } from "openclaw/plugin-sdk/expect-runtime";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import type {
  OpenAsyncKeyedStoreOptions,
  PluginStateOperationDefinitions,
  PluginStateOperation,
} from "openclaw/plugin-sdk/plugin-state-runtime";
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
import { TelnyxProvider } from "./providers/telnyx.js";
import { setVoiceCallStateRuntime } from "./runtime-state.js";
import type { VoiceCallRuntime } from "./runtime.js";
import { CallRecordSchema, type CallRecord, type InitiateCallInput } from "./types.js";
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
  let failPrune = false;
  let loseReceipt = false;
  let failReceiptLookup = false;
  let failCompensation = false;
  let readFault: "events" | "chunks" | undefined;
  let faultsRemaining = 0;
  setVoiceCallStateRuntime({
    state: {
      resolveStateDir: () => storePath,
      openKeyedStoreV2: <T>(options: OpenAsyncKeyedStoreOptions) => {
        const store = createPluginStateKeyedStoreV2ForTests<T>("voice-call", options, {
          assertCurrent() {},
        });
        const original = { ...store };
        const operationFactory = expectDefined(original.createOperation, "worker transaction");
        const intercept = async <R>(write: () => Promise<R>) => {
          if (options.namespace !== "call-record-events") {
            return write();
          }
          if (nextWrite) {
            const hold = nextWrite;
            nextWrite = undefined;
            await hold();
          }
          if (failCompensation && !loseReceipt) {
            failCompensation = false;
            throw new Error("Synthetic compensation failure");
          }
          const result = await write();
          if (loseReceipt) {
            loseReceipt = false;
            throw new Error("Synthetic lost event acknowledgement");
          }
          return result;
        };
        const createOperation = <Operations extends PluginStateOperationDefinitions>(
          ...args: Parameters<typeof operationFactory<Operations>>
        ): PluginStateOperation<Operations> => {
          const op = operationFactory<Operations>(...args);
          return {
            execute: (command, params) =>
              command.type === "withdraw"
                ? op.execute(command, params)
                : intercept(() => op.execute(command, params)),
          };
        };
        return Object.assign(store, {
          createOperation,
          async entries() {
            if (
              readFault === "events" &&
              options.namespace === "call-record-events" &&
              faultsRemaining > 0
            ) {
              faultsRemaining--;
              throw new Error("Synthetic recovery read failure");
            }
            return original.entries();
          },
          async lookupMany(keys: readonly string[]) {
            if (
              readFault === "chunks" &&
              options.namespace === "call-record-event-chunks" &&
              faultsRemaining > 0
            ) {
              faultsRemaining--;
              throw new Error("Synthetic recovery read failure");
            }
            return original.lookupMany(keys);
          },
          async lookup(key: string) {
            if (options.namespace === "call-record-events" && failReceiptLookup && !loseReceipt) {
              failReceiptLookup = false;
              throw new Error("Synthetic unreadable receipt");
            }
            return original.lookup(key);
          },
          async count() {
            if (failPrune && options.namespace === "call-record-events") {
              failPrune = false;
              throw new Error("Synthetic post-commit prune failure");
            }
            return original.count();
          },
          async register(...args: Parameters<typeof store.register>) {
            return intercept(() => original.register(...args));
          },
        });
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
    failRecoveryReads(kind: "events" | "chunks", count: number) {
      readFault = kind;
      faultsRemaining = count;
    },
    loseNextReceipt(failRead = false, failTerminal = false) {
      failCompensation = failTerminal;
      failReceiptLookup = failRead;
      loseReceipt = true;
    },
    failNextPrune() {
      failPrune = true;
    },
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

function confirmHangups(provider: FakeProvider) {
  return vi
    .spyOn(provider, "getCallStatus")
    .mockImplementation(async ({ providerCallId }) =>
      provider.hangupCalls.some((call) => call.providerCallId === providerCallId)
        ? { status: "completed", isTerminal: true }
        : provider.getCallStatusResult,
    );
}

it("restores an ordinary active call but not a live requester grant", async () => {
  const store = await createDelayedStore({ initialize: false });
  const requesterSessionKey = "agent:main:project";
  await store.persist("ordinary", "prov-ordinary", { metadata: { requesterSessionKey } });
  await store.persist("pinned", "prov-pinned", {
    sessionKey: "agent:main:phone",
    metadata: { requesterSessionKey, requesterConsult: true, recoveryAccount: "fixture-account" },
  });
  const saved = await store.read("pinned");
  expect(saved?.metadata?.requesterConsult).toBe(true);
  expect(saved?.metadata?.requesterSessionKey).toBeUndefined();
  expect(saved?.agentId).toBeUndefined();
  confirmHangups(store.provider);
  await store.initialize();
  expect(store.manager.getCall("ordinary")?.metadata?.requesterSessionKey).toBe(
    requesterSessionKey,
  );
  expect(store.manager.getCall("pinned")).toBeUndefined();
  await vi.waitFor(() => expect(store.provider.hangupCalls).toHaveLength(1));
  expect(store.provider.hangupCalls).toEqual([
    { callId: "pinned", providerCallId: "prov-pinned", reason: "hangup-bot" },
  ]);
  await vi.waitFor(async () => expect((await store.read("pinned"))?.state).toBe("hangup-bot"));
});

it("keeps interrupted requester cleanup retryable without blocking ordinary calls", async () => {
  const store = await createDelayedStore({ initialize: false });
  await store.persist("stuck", "prov-stuck", {
    metadata: { requesterConsult: true, recoveryAccount: "fixture-account" },
  });
  await store.persist("ordinary", "prov-ordinary");
  store.config.maxConcurrentCalls = 2;
  const pending = createDeferred<void>();
  const entered = createDeferred<void>();
  vi.spyOn(store.provider, "hangupCall").mockImplementationOnce(async () => {
    entered.resolve();
    await pending.promise;
    throw new Error("unreachable");
  });
  await store.initialize();
  await entered.promise;
  try {
    expect(await store.manager.getCallForStream("ordinary")).toBeDefined();
    expect(store.manager.getCall("stuck")).toBeUndefined();
    await expect(store.manager.initiateCall("+15550001000")).resolves.toMatchObject({
      success: false,
      error: "Maximum concurrent calls (2) reached",
    });
  } finally {
    pending.resolve();
  }
  await store.manager.stop();
  expect((await store.read("stuck"))?.state).toBe("answered");
  const restarted = new CallManager(store.config, store.storePath);
  confirmHangups(store.provider);
  try {
    await restarted.initialize(store.provider, "https://fixture.invalid/voice/webhook");
    await vi.waitFor(async () => expect((await store.read("stuck"))?.state).toBe("hangup-bot"));
    expect(restarted.getCall("ordinary")).toBeDefined();
  } finally {
    await restarted.stop();
  }
});

it("releases only the matching leg and never grants callback admission retroactively", async () => {
  const store = await createDelayedStore({ initialize: false, realtime: true });
  Object.assign(store.config, {
    callbacks: { enabled: true, windowMinutes: 60, brief: {} },
    inboundPolicy: "allowlist",
  });
  await store.persist("held", "prov-held", {
    agentId: "support",
    metadata: {
      requesterConsult: true,
      recoveryAccount: "fixture-account",
      requesterSessionKey: "agent:support:desk",
    },
  });
  vi.spyOn(store.provider, "hangupCall").mockRejectedValue(new Error("unavailable"));
  await store.initialize();
  const ended = {
    type: "call.ended",
    callId: "held",
    reason: "completed",
    timestamp: Date.now(),
  } as const;
  await store.manager.processEvent({ ...ended, id: "other", providerCallId: "other-provider" });
  await expect(store.manager.initiateCall("+15550000002")).resolves.toMatchObject({
    success: false,
  });
  await store.manager.processEvent({ ...ended, id: "correct", providerCallId: "prov-held" });
  expect(store.manager.getCall("held")).toBeUndefined();
  await expect(store.manager.initiateCall("+15550000002")).resolves.toMatchObject({
    success: true,
  });
  await store.manager.processEvent({
    type: "call.initiated",
    id: "callback",
    callId: "return",
    providerCallId: "prov-return",
    direction: "inbound",
    from: "+15550000001",
    to: "+15550000000",
    timestamp: Date.now(),
  });
  expect(store.manager.getCallByProviderCallId("prov-return")).toBeUndefined();
  expect((await store.read("held"))?.providerCallId).toBe("prov-held");
});

it.each(["publication", "compensation"] as const)(
  "does not restore an unsent dial after lost receipt and readback (%s)",
  async (stage) => {
    const failTerminal = stage === "compensation";
    const store = await createDelayedStore({ provider: new FakeProvider("twilio") });
    const dial = vi.spyOn(store.provider, "initiateCall");
    store.loseNextReceipt(false, failTerminal);
    await expect(
      store.manager.initiateCall("+15550000001", undefined, {
        mode: "conversation",
        requesterConsult: {
          sessionKey: "agent:main:project",
          sessionId: "original",
          lifecycleRevision: null,
          bindCall: vi.fn(),
          run: vi.fn(),
        },
      }),
    ).rejects.toThrow(
      failTerminal ? "Synthetic compensation failure" : "Synthetic lost event acknowledgement",
    );
    expect(dial).not.toHaveBeenCalled();
    const events = await store.manager.getCallHistory();
    if (failTerminal) {
      expect(events).toEqual([]);
    } else {
      expect(events.at(-1)).toMatchObject({
        state: "failed",
        endReason: "failed",
        callId: events[0]?.callId,
      });
    }
    await store.manager.stop();
    const restored = new CallManager(store.config, store.storePath);
    onTestFinished(() => restored.stop());
    await restored.initialize(store.provider, "https://fixture.invalid/voice/webhook");
    expect(await restored.getPendingRecoveries()).toEqual([]);
    expect((await restored.initiateCall("+15550000002")).success).toBe(true);
    expect(dial).toHaveBeenCalledOnce();
  },
);

it.each(["events", "chunks"] as const)(
  "keeps dial admission closed until recovery can read %s",
  async (kind) => {
    const store = await createDelayedStore({
      initialize: false,
      provider: new FakeProvider("twilio"),
    });
    const dial = vi.spyOn(store.provider, "initiateCall");
    await store.persist("held", "leg", {
      provider: "twilio",
      metadata: { requesterConsult: true, recoveryAccount: "fixture-account" },
    });
    store.provider.getCallStatusResult = { status: "unknown", isUnknown: true, isTerminal: false };
    store.failRecoveryReads(kind, 2);
    const startup = store.initialize();
    const blocked = store.manager.initiateCall("+15550000002");
    await Promise.all([
      expect(startup).rejects.toThrow("Synthetic recovery read failure"),
      expect(blocked).rejects.toThrow("Synthetic recovery read failure"),
    ]);
    await expect(store.manager.initiateCall("+15550000002")).rejects.toThrow(
      "Synthetic recovery read failure",
    );
    store.failRecoveryReads(kind, 1);
    await store.initialize();
    expect(await store.manager.getPendingRecoveries()).toMatchObject([
      { callId: "held", providerCallId: "leg" },
    ]);
    expect((await store.manager.initiateCall("+15550000002")).success).toBe(false);
    expect(dial).not.toHaveBeenCalled();
  },
);

it.each(["lost", "late-id", "write-fault", "restored"])(
  "only settles an uncertain Telnyx dial in the placing manager: %s",
  async (scenario) => {
    const store = await createDelayedStore({
      initialize: false,
      provider: new FakeProvider("telnyx"),
    });
    const provider = new TelnyxProvider({ apiKey: "fixture", connectionId: "test" });
    const webhook = "https://fixture.invalid/voice/webhook";
    const dial = vi.spyOn(provider, "initiateCall").mockRejectedValue(new Error("lost response"));
    const lookup = vi
      .spyOn(provider, "getCallStatus")
      .mockRejectedValue(new Error("unexpected lookup"));
    await store.manager.initialize(provider, webhook);
    if (scenario === "write-fault") {
      dial.mockResolvedValueOnce({ providerCallId: "leg", status: "initiated" });
      vi.mocked(callStore.persistCallRecord)
        .mockImplementationOnce(persistCallRecord)
        .mockRejectedValueOnce(new Error("ID write failed"))
        .mockRejectedValueOnce(new Error("retry failed"));
    }
    const result = await store.manager.initiateCall("+15550000001", undefined, {
      mode: "conversation",
      requesterConsult: {
        sessionId: "original",
        sessionKey: "agent:main:project",
        lifecycleRevision: null,
        bindCall: vi.fn(),
        run: vi.fn(),
      },
    });
    const { callId } = result;
    expect(result.pendingRecovery).toBe(true);
    const event = {
      callId,
      providerCallId: "leg",
      timestamp: Date.now(),
      direction: "outbound",
    } as const;
    const ended = { ...event, type: "call.ended", reason: "completed", id: "end" } as const;
    if (scenario === "restored") {
      await store.manager.stop();
      const restored = new CallManager(store.config, store.storePath);
      onTestFinished(() => restored.stop());
      await restored.initialize(provider, webhook);
      await restored.processEvent(ended);
      expect(await restored.getPendingRecoveries()).toMatchObject([{ callId }]);
      expect((await store.read(callId))?.endedAt).toBeUndefined();
      expect(lookup).not.toHaveBeenCalled();
      return;
    }
    if (scenario === "late-id") {
      await store.manager.processEvent({ ...event, type: "call.answered", id: "bind" });
    }
    if (scenario === "write-fault") {
      expect((await store.read(callId))?.providerCallId).toBeUndefined();
    }
    if (scenario !== "lost") {
      expect(await store.manager.getPendingRecoveries()).toMatchObject([
        { callId, providerCallId: "leg" },
      ]);
      expect(await store.manager.getCallFromMemoryOrStore("leg")).toMatchObject({
        callId,
        providerCallId: "leg",
      });
      await store.manager.processEvent({ ...ended, id: "other", providerCallId: "other" });
    }
    expect((await store.manager.initiateCall("+15550000002")).success).toBe(false);
    expect(dial).toHaveBeenCalledOnce();
    await store.manager.processEvent(ended);
    expect(await store.manager.getPendingRecoveries()).toEqual([]);
    expect(await store.read(callId)).toMatchObject({
      providerCallId: "leg",
      endReason: "completed",
    });
    expect(lookup).not.toHaveBeenCalled();
  },
);

it("keeps committed requester snapshots usable when pruning fails before and after ID binding", async () => {
  const store = await createDelayedStore({ initialize: false });
  store.failNextPrune();
  await store.persist("pending", "unused", {
    providerCallId: undefined,
    state: "initiated",
    metadata: { requesterConsult: true, recoveryAccount: "fixture-account" },
  });
  vi.spyOn(store.provider, "getCallStatus").mockResolvedValue({
    status: "unknown",
    isTerminal: false,
    isUnknown: true,
  });
  await store.initialize();
  store.failNextPrune();
  await store.manager.processEvent({
    type: "call.initiated",
    direction: "outbound",
    from: "+15550000000",
    to: "+15550000001",
    id: "late-id",
    callId: "pending",
    providerCallId: "late-leg",
    timestamp: Date.now(),
  });
  expect(await store.manager.getPendingRecoveries()).toEqual([
    { provider: store.provider.name, callId: "pending", providerCallId: "late-leg" },
  ]);
  await expect(
    store.manager.confirmEnded("pending", "late-leg", () => {
      throw new Error("expired");
    }),
  ).rejects.toThrow("expired");
  expect((await store.read("pending"))?.endedAt).toBeUndefined();
  expect(await store.manager.confirmEnded("pending")).toBe(false);
  expect(await store.manager.confirmEnded("pending", "late-leg")).toBe(true);
  expect(await store.manager.getPendingRecoveries()).toEqual([]);
});

it.each(["prune", "receipt"] as const)(
  "publishes a committed requester outcome once after a %s failure",
  async (failure) => {
    const store = await createDelayedStore({ initialize: false });
    await store.persist("held", "leg", {
      metadata: { requesterConsult: true, recoveryAccount: "fixture-account" },
    });
    vi.spyOn(store.provider, "getCallStatus").mockResolvedValue({
      status: "unknown",
      isTerminal: false,
      isUnknown: true,
    });
    const updates = vi.fn();
    store.manager.onCallUpdated = updates;
    await store.initialize();
    if (failure === "prune") {
      store.failNextPrune();
    } else {
      store.loseNextReceipt();
    }
    await store.manager.processEvent({
      type: "call.ended",
      callId: "held",
      providerCallId: "leg",
      id: "carrier-end",
      reason: "completed",
      timestamp: Date.now(),
    });
    expect(await store.manager.confirmEnded("held", "leg")).toBe(false);
    expect((await store.read("held"))?.endReason).toBe("completed");
    expect(updates).toHaveBeenCalledTimes(1);
    expect(await store.manager.getPendingRecoveries()).toEqual([]);
    expect((await store.manager.initiateCall("+15550000002")).success).toBe(true);
  },
);

it.each(["confirmation", "webhook"] as const)(
  "recovers a committed outcome on later %s without replacing it",
  async (retry) => {
    const store = await createDelayedStore({ initialize: false });
    await store.persist("held", "leg", {
      metadata: { requesterConsult: true, recoveryAccount: "fixture-account" },
    });
    store.provider.getCallStatusResult = { status: "unknown", isTerminal: false, isUnknown: true };
    const updates = vi.fn();
    store.manager.onCallUpdated = updates;
    await store.initialize();
    store.loseNextReceipt(true);
    const event = {
      type: "call.ended" as const,
      callId: "held",
      providerCallId: "leg",
      id: "first",
      reason: "busy" as const,
      timestamp: Date.now(),
    };
    await expect(store.manager.processEvent(event)).rejects.toThrow(
      "Synthetic lost event acknowledgement",
    );
    expect(await store.manager.getPendingRecoveries()).toHaveLength(1);
    expect(updates).not.toHaveBeenCalled();
    if (retry === "confirmation") {
      expect(await store.manager.confirmEnded("held", "wrong")).toBe(false);
      expect(await store.manager.confirmEnded("held", "leg")).toBe(true);
    } else {
      await store.manager.processEvent({ ...event, id: "second", reason: "failed" });
    }
    expect(await store.manager.confirmEnded("held", "leg")).toBe(false);
    expect(updates).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ state: "busy", endedAt: event.timestamp }),
    );
    expect(await store.manager.getPendingRecoveries()).toEqual([]);
    expect((await store.manager.initiateCall("+15550000002")).success).toBe(true);
  },
);

it.each(["webhook", "confirmation", "status", "local", "automatic"] as const)(
  "reconciles a committed late ID before %s",
  async (retry) => {
    const store = await createDelayedStore({
      initialize: false,
      provider: new FakeProvider("twilio"),
    });
    await store.persist("held", "unused", {
      provider: "twilio",
      state: "initiated",
      providerCallId: undefined,
      metadata: { requesterConsult: true, recoveryAccount: "fixture-account" },
    });
    store.provider.getCallStatusResult = { status: "unknown", isTerminal: false, isUnknown: true };
    await store.initialize();
    const event = {
      type: "call.initiated" as const,
      direction: "outbound" as const,
      id: "late",
      callId: "held",
      providerCallId: "real-leg",
      timestamp: Date.now(),
    };
    store.loseNextReceipt(true);
    await expect(store.manager.processEvent(event)).rejects.toThrow(
      "Synthetic lost event acknowledgement",
    );
    expect(await store.read("held")).toMatchObject({ providerCallId: "real-leg" });
    if (retry === "automatic") {
      const lookup = vi
        .spyOn(store.provider, "getCallStatus")
        .mockResolvedValue({ status: "completed", isTerminal: true });
      expect(await store.manager.getPendingRecoveries()).toMatchObject([
        { providerCallId: "real-leg" },
      ]);
      expect(await store.manager.getCallFromMemoryOrStore("held")).toMatchObject({
        providerCallId: "real-leg",
      });
      expect(await store.manager.getCallFromMemoryOrStore("real-leg")).toMatchObject({
        callId: "held",
      });
      expect(await store.manager.confirmEnded("held", "wrong")).toBe(false);
      expect(await store.manager.confirmEnded("held")).toBe(false);
      expect(lookup).not.toHaveBeenCalled();
      const settled = createDeferred<void>();
      store.manager.onCallUpdated = () => settled.resolve();
      await store.manager.processEvent({ ...event, id: "retry-after-status" });
      expect(lookup).toHaveBeenCalledExactlyOnceWith({ providerCallId: "real-leg" });
      await settled.promise;
      expect(await store.manager.getPendingRecoveries()).toEqual([]);
      expect(await store.read("held")).toMatchObject({ endReason: "completed" });
      expect((await store.manager.initiateCall("+15550000002")).success).toBe(true);
      return;
    }
    if (retry === "status" || retry === "local") {
      if (retry === "status") {
        expect(await store.manager.getPendingRecoveries()).toMatchObject([
          { callId: "held", providerCallId: "real-leg" },
        ]);
      }
      expect(await store.manager.getCallFromMemoryOrStore("held")).toMatchObject({
        providerCallId: "real-leg",
      });
      expect(await store.manager.getCallFromMemoryOrStore("real-leg")).toMatchObject({
        callId: "held",
      });
      expect(await store.manager.confirmEnded("held")).toBe(false);
      expect(await store.manager.confirmEnded("held", "wrong")).toBe(false);
    }
    if (retry === "webhook") {
      await store.manager.processEvent({ ...event, id: "retry" });
      expect(await store.manager.getPendingRecoveries()).toMatchObject([
        { providerCallId: "real-leg" },
      ]);
      expect(await store.manager.confirmEnded("held", "wrong")).toBe(false);
      expect(await store.manager.confirmEnded("held")).toBe(false);
    }
    expect(await store.manager.confirmEnded("held", "real-leg")).toBe(true);
    expect(await store.manager.confirmEnded("held", "real-leg")).toBe(false);
    expect(await store.manager.getPendingRecoveries()).toEqual([]);
  },
);

it("preserves the confirmed carrier result while cleanup is in flight", async () => {
  const store = await createDelayedStore({ initialize: false });
  const updates = vi.fn();
  store.manager.onCallUpdated = updates;
  await store.persist("race", "carrier-race", {
    metadata: { requesterConsult: true, recoveryAccount: "fixture-account" },
  });
  const gate = createDeferred<void>();
  const entered = createDeferred<void>();
  vi.spyOn(store.provider, "hangupCall").mockImplementationOnce(async () => {
    entered.resolve();
    await gate.promise;
  });
  await store.initialize();
  await entered.promise;
  const timestamp = Date.now();
  try {
    await store.manager.processEvent({
      type: "call.ended",
      id: "terminal",
      callId: "race",
      providerCallId: "carrier-race",
      reason: "completed",
      timestamp,
    });
  } finally {
    gate.resolve();
  }
  await store.manager.stop();
  expect(updates).toHaveBeenCalledOnce();
  expect(await store.read("race")).toMatchObject({ state: "completed", endedAt: timestamp });
});
it.each([
  { provider: "twilio", recoveryAccount: "fixture-account" },
  { provider: "plivo", recoveryAccount: "different-account" },
  { provider: "plivo", recoveryAccount: undefined },
])(
  "keeps a requester leg pending without a matching carrier account: %o",
  async ({ provider, recoveryAccount }) => {
    const store = await createDelayedStore({ initialize: false });
    await store.persist("held", "sid", {
      provider,
      metadata: { requesterConsult: true, recoveryAccount },
    });
    const lookup = vi.spyOn(store.provider, "getCallStatus");
    await store.initialize();
    await store.manager.processEvent({
      type: "call.ended",
      callId: "held",
      providerCallId: "sid",
      id: "foreign",
      reason: "completed",
      timestamp: Date.now(),
    });
    expect((await store.manager.initiateCall("+15550000002")).success).toBe(false);
    expect(await store.manager.confirmEnded("held")).toBe(false);
    expect(lookup).not.toHaveBeenCalled();
    expect(store.provider.hangupCalls).toHaveLength(0);
    expect((await store.read("held"))?.endedAt).toBeUndefined();
    expect(await store.manager.getPendingRecoveries()).toEqual([
      { provider, callId: "held", providerCallId: "sid" },
    ]);
    expect(await store.manager.confirmEnded("held", "sid")).toBe(true);
    expect(await store.manager.getPendingRecoveries()).toEqual([]);
  },
);
it.each([
  { status: "not-found", isTerminal: true },
  { status: "error", isTerminal: false, isUnknown: true },
])("holds an interrupted leg on $status until the original account confirms it", async (status) => {
  const store = await createDelayedStore({ initialize: false });
  store.provider.getCallStatusResult = status;
  await store.persist("held", "missing", {
    metadata: { requesterConsult: true, recoveryAccount: "fixture-account" },
  });
  await store.initialize();
  await nextEventLoopTurn();
  expect((await store.manager.initiateCall("+15550000002")).success).toBe(false);
  expect(store.provider.hangupCalls).toHaveLength(0);
  expect((await store.read("held"))?.endedAt).toBeUndefined();
  store.provider.getCallStatusResult = { status: "completed", isTerminal: true };
  expect((await store.manager.initiateCall("+15550000002")).success).toBe(true);
  expect((await store.read("held"))?.endReason).toBe("completed");
});

it.each([
  { status: "not-found", isTerminal: true },
  { status: "in-progress", isTerminal: false },
])("keeps a slot on $status after hangup until verified for the exact leg", async (status) => {
  const store = await createDelayedStore({ initialize: false });
  await store.persist("held", "leg", {
    metadata: { requesterConsult: true, recoveryAccount: "fixture-account" },
  });
  vi.spyOn(store.provider, "getCallStatus")
    .mockResolvedValueOnce(store.provider.getCallStatusResult)
    .mockResolvedValue(status);
  await store.initialize();
  await vi.waitFor(() => expect(store.provider.hangupCalls).toHaveLength(1));
  expect((await store.manager.initiateCall("+15550000002")).success).toBe(false);
  expect(await store.manager.confirmEnded("held")).toBe(false);
  expect(await store.manager.confirmEnded("held", "wrong")).toBe(false);
  expect(await store.manager.getPendingRecoveries()).toStrictEqual([
    { callId: "held", provider: store.provider.name, providerCallId: "leg" },
  ]);
  expect((await store.read("held"))?.endedAt).toBeUndefined();
  expect(await store.manager.confirmEnded("held", "leg")).toBe(true);
  expect(await store.manager.getPendingRecoveries()).toEqual([]);
  expect(await store.manager.confirmEnded("held", "leg")).toBe(false);
  expect((await store.read("held"))?.endReason).toBe("failed");
  expect((await store.manager.initiateCall("+15550000002")).success).toBe(true);
});

it.each(["busy", "no-answer", "failed"])(
  "publishes %s when the carrier confirms a different outcome after hangup",
  async (status) => {
    const store = await createDelayedStore({ initialize: false });
    await store.persist("held", "leg", {
      metadata: { requesterConsult: true, recoveryAccount: "fixture-account" },
    });
    const updates = vi.fn();
    store.manager.onCallUpdated = updates;
    vi.spyOn(store.provider, "getCallStatus")
      .mockResolvedValueOnce({ status: "ringing", isTerminal: false })
      .mockResolvedValue({ status, isTerminal: true });
    await store.initialize();
    await vi.waitFor(() =>
      expect(updates).toHaveBeenCalledWith(
        expect.objectContaining({ callId: "held", endReason: status }),
      ),
    );
    expect((await store.read("held"))?.endReason).toBe(status);
    expect(await store.manager.getPendingRecoveries()).toEqual([]);
  },
);

it("reconciles a transient status failure on the next dial", async () => {
  const store = await createDelayedStore({ initialize: false });
  await store.persist("stale-leg", "provider-stale", {
    metadata: { requesterConsult: true, recoveryAccount: "fixture-account" },
  });
  confirmHangups(store.provider).mockRejectedValueOnce(new Error("unavailable"));
  await store.initialize();
  await nextEventLoopTurn();
  await expect(store.manager.initiateCall("+15550000002")).resolves.toMatchObject({
    success: true,
  });
  expect((await store.read("stale-leg"))?.state).toBe("hangup-bot");
});
it("holds an unbound dial past local deadlines until an operator confirms it ended", async () => {
  const store = await createDelayedStore({ initialize: false });
  const dial = vi.spyOn(store.provider, "initiateCall");
  await store.persist("unsubmitted", "unused", {
    providerCallId: undefined,
    startedAt: Date.now() - store.config.ringTimeoutMs - store.config.maxDurationSeconds * 1000 - 1,
    state: "initiated",
    metadata: { requesterConsult: true, recoveryAccount: "fixture-account" },
  });
  await store.initialize();
  expect((await store.manager.initiateCall("+15550000002")).success).toBe(false);
  expect(await store.manager.getPendingRecoveries()).toStrictEqual([
    { callId: "unsubmitted", provider: store.provider.name, providerCallId: undefined },
  ]);
  expect(await store.manager.confirmEnded("unsubmitted")).toBe(true);
  expect((await store.read("unsubmitted"))?.endReason).toBe("failed");
  expect(await store.manager.confirmEnded("unsubmitted")).toBe(false);
  expect((await store.manager.initiateCall("+15550000002")).success).toBe(true);
  expect(dial).toHaveBeenCalledTimes(1);
});
it("holds an unbound recovered call until carrier correlation and keeps the carrier outcome", async () => {
  const store = await createDelayedStore({ initialize: false });
  await store.persist("unknown", "unused", {
    providerCallId: undefined,
    metadata: { requesterConsult: true, recoveryAccount: "fixture-account" },
  });
  store.provider.getCallStatusResult = { status: "completed", isTerminal: true };
  await store.initialize();
  await expect(store.manager.initiateCall("+15550000002")).resolves.toMatchObject({
    success: false,
  });
  expect((await store.read("unknown"))?.endedAt).toBeUndefined();
  await store.manager.processEvent({
    type: "call.answered",
    callId: "unknown",
    providerCallId: "late",
    id: "late-event",
    timestamp: Date.now(),
    direction: "outbound",
  });
  await vi.waitFor(async () => expect((await store.read("unknown"))?.endReason).toBe("completed"));
  expect(store.provider.hangupCalls).toHaveLength(0);
  await expect(store.manager.initiateCall("+15550000002")).resolves.toMatchObject({
    success: true,
  });
});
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
      expect(await admitted).toBe(outcome === "committed" ? "bridge" : "closed");
      if (outcome === "committed") {
        expect(createBridge).toHaveBeenCalledOnce();
        expect((await findCallInStore(storePath, input.callId))?.providerCallId).toBe(
          providerCallId,
        );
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
