import { expectDefined } from "openclaw/plugin-sdk/expect-runtime";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { resetPluginStateStoreForTests } from "openclaw/plugin-sdk/plugin-state-test-runtime";
import { createTestPluginServiceScheduler } from "openclaw/plugin-sdk/plugin-test-api";
import type {
  RealtimeVoiceBridgeCreateRequest,
  RealtimeVoiceProviderPlugin,
} from "openclaw/plugin-sdk/realtime-voice";
import { closeOpenClawStateDatabaseAsync } from "openclaw/plugin-sdk/sqlite-runtime-testing";
import { useAutoCleanupTempDirTracker } from "openclaw/plugin-sdk/test-env";
import { WebSocket } from "openclaw/plugin-sdk/websocket-runtime";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { createVoiceCallStateRuntimeForTests } from "./manager.test-harness.js";
import { MockProvider } from "./providers/mock.js";
import { createVoiceCallRuntime, type VoiceCallRuntime } from "./runtime.js";
import { createVoiceCallBaseConfig } from "./test-fixtures.js";
import { makeBridge } from "./webhook/realtime-call-control.test-helpers.js";
import { connectWs, startUpgradeWsServer, waitForClose } from "./websocket-test-support.js";

const mocks = vi.hoisted(() => ({
  resolveConfiguredRealtimeVoiceProviderAsync: vi.fn(),
}));

vi.mock("./realtime-voice.runtime.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./realtime-voice.runtime.js")>();
  return {
    ...actual,
    resolveConfiguredRealtimeVoiceProviderAsync: mocks.resolveConfiguredRealtimeVoiceProviderAsync,
  };
});

function createOwner(agentId: string, id: string, model: string) {
  const connected = createDeferred<RealtimeVoiceBridgeCreateRequest | undefined>();
  const provider: RealtimeVoiceProviderPlugin = {
    id,
    label: id,
    isConfigured: () => true,
    createBridge: vi.fn((request) =>
      makeBridge({ connect: async () => connected.resolve(request) }),
    ),
  };
  return {
    agentId,
    provider,
    providerConfig: { credentialOwner: agentId, model },
    connected,
  };
}

let fixtureCleanup: Promise<void> | undefined;
const tempDirs = useAutoCleanupTempDirTracker((cleanup) =>
  afterEach(async () => {
    try {
      await fixtureCleanup;
      await closeOpenClawStateDatabaseAsync();
      resetPluginStateStoreForTests();
      cleanup();
    } finally {
      mocks.resolveConfiguredRealtimeVoiceProviderAsync.mockReset();
    }
  }),
);

describe("voice-call realtime route ownership", () => {
  it("rejects an unplayable conversation opening before dialing and leaves notify playback with the carrier", async () => {
    const reason = "Use a model with a prompted greeting.";
    mocks.resolveConfiguredRealtimeVoiceProviderAsync.mockResolvedValue({
      ...createOwner("main", "test", "continuous-audio"),
      capabilities: { initialGreetingUnavailableReason: reason },
    });
    const config = createVoiceCallBaseConfig();
    config.store = tempDirs.make("openclaw-voice-opening-");
    config.serve = { ...config.serve, port: 0 };
    config.realtime.enabled = true;
    config.maxConcurrentCalls = 2;
    const dial = vi.spyOn(MockProvider.prototype, "initiateCall");
    try {
      const runtime = await createVoiceCallRuntime({
        scheduler: createTestPluginServiceScheduler(),
        config,
        coreConfig: {},
        agentRuntime: {} as never,
        stateRuntime: createVoiceCallStateRuntimeForTests(),
      });
      try {
        const to = "+15550001111";
        await expect(
          runtime.manager.initiateCall(to, undefined, {
            mode: "conversation",
            message: "A required opening",
          }),
        ).resolves.toEqual({
          success: false,
          callId: "",
          error: reason,
        });
        expect(dial).not.toHaveBeenCalled();
        expect(
          (await runtime.manager.initiateCall(to, undefined, { mode: "conversation" })).success,
        ).toBe(true);
        expect(
          (
            await runtime.manager.initiateCall(to, undefined, {
              mode: "notify",
              message: "Carrier-owned notice",
            })
          ).success,
        ).toBe(true);
        expect(dial).toHaveBeenCalledTimes(2);
        expect(dial.mock.calls[1]?.[0].inlineTwiml).toContain("Carrier-owned notice");
        expect(mocks.resolveConfiguredRealtimeVoiceProviderAsync).toHaveBeenCalledOnce();
      } finally {
        await runtime.stop();
      }
    } finally {
      dial.mockRestore();
    }
  });

  it("selects provider readiness and bridge auth from each inbound number owner", async ({
    signal,
  }) => {
    const sockets: WebSocket[] = [];
    const servers: Array<Awaited<ReturnType<typeof startUpgradeWsServer>>> = [];
    let runtime: VoiceCallRuntime | undefined;
    const sales = createOwner("sales", "openai", "gpt-realtime");
    const support = createOwner("support", "xai", "grok-voice");
    const owners = [sales, support];
    const registrations = new Map(owners.map((owner) => [owner.agentId, owner]));
    mocks.resolveConfiguredRealtimeVoiceProviderAsync.mockImplementation(
      ({ agentId }: { agentId?: string }) => {
        const registration = agentId ? registrations.get(agentId) : undefined;
        if (!registration) {
          throw new Error(`No simulated realtime credentials for ${agentId ?? "unknown"}`);
        }
        return registration;
      },
    );

    const stopWaiting = () => {
      for (const owner of owners) {
        owner.connected.resolve(undefined);
      }
    };
    signal.addEventListener("abort", stopWaiting, { once: true });
    const cleanupFinished = createDeferred<void>();
    fixtureCleanup = cleanupFinished.promise;
    try {
      const config = createVoiceCallBaseConfig();
      config.agentId = "main";
      config.store = tempDirs.make("openclaw-voice-routing-");
      config.inboundPolicy = "open";
      config.maxConcurrentCalls = 2;
      config.staleCallReaperSeconds = 0;
      config.serve = { ...config.serve, port: 0 };
      config.realtime.enabled = true;
      config.numbers = {
        "+15550001001": { agentId: "sales" },
        "+15550001002": { agentId: "support" },
      };
      runtime = await createVoiceCallRuntime({
        scheduler: createTestPluginServiceScheduler(),
        config,
        coreConfig: { agents: { entries: { main: {}, sales: {}, support: {} } } },
        agentRuntime: {} as never,
        stateRuntime: createVoiceCallStateRuntimeForTests(),
      });
      expect(mocks.resolveConfiguredRealtimeVoiceProviderAsync).not.toHaveBeenCalled();

      const handler = expectDefined(runtime.webhookServer.getRealtimeHandler(), "realtime handler");
      const routes = [
        { to: "+15550001001", callSid: "CA-sales", streamSid: "MZ-sales" },
        { to: "+15550001002", callSid: "CA-support", streamSid: "MZ-support" },
      ];
      for (const { to, ...start } of routes) {
        const { streamUrl } = handler.issueStreamSession({
          providerName: "twilio",
          callId: start.callSid,
          direction: "inbound",
          from: "+15550009999",
          to,
        });
        const server = await startUpgradeWsServer({
          urlPath: new URL(streamUrl).pathname,
          onUpgrade: handler.handleWebSocketUpgrade.bind(handler),
        });
        servers.push(server);
        const ws = await connectWs(server.url);
        sockets.push(ws);
        ws.send(JSON.stringify({ event: "start", start }));
      }

      signal.throwIfAborted();
      const requests = await Promise.all(owners.map((owner) => owner.connected.promise));
      signal.throwIfAborted();
      for (const { provider, agentId, providerConfig } of owners) {
        expect(provider.createBridge).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ agentId, providerConfig }),
        );
      }

      const hangupCall = vi.spyOn(MockProvider.prototype, "hangupCall");
      onTestFinished(() => hangupCall.mockRestore());
      const closed = Promise.all(sockets.map((ws) => waitForClose(ws)));
      requests[0]?.onClose?.("completed");
      sockets[1]?.close(1000);
      await closed;
      await vi.waitFor(() => expect(runtime?.manager.getActiveCalls()).toHaveLength(0), {
        timeout: 3_000,
      });
      expect(hangupCall).toHaveBeenCalledTimes(2);
      const history = await runtime.manager.getCallHistory();
      for (const [providerCallId, reason] of [
        ["CA-sales", "completed"],
        ["CA-support", "hangup-bot"],
      ]) {
        expect(hangupCall).toHaveBeenCalledWith(
          expect.objectContaining({ providerCallId, reason }),
        );
        const terminal = { providerCallId, endReason: reason, state: reason };
        expect(history).toContainEqual(expect.objectContaining(terminal));
      }
    } finally {
      signal.removeEventListener("abort", stopWaiting);
      try {
        await runtime?.stop();
      } finally {
        try {
          for (const ws of sockets) {
            if (ws.readyState !== WebSocket.CLOSED) {
              const closed = waitForClose(ws);
              ws.terminate();
              await closed;
            }
          }
          await Promise.all(servers.map((server) => server.close()));
        } finally {
          cleanupFinished.resolve();
        }
      }
    }
  });
});
