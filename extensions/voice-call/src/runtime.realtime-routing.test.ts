import crypto from "node:crypto";
import { expectDefined } from "openclaw/plugin-sdk/expect-runtime";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { resetPluginStateStoreForTests } from "openclaw/plugin-sdk/plugin-state-test-runtime";
import { createTestPluginServiceScheduler } from "openclaw/plugin-sdk/plugin-test-api";
import type {
  RealtimeVoiceBridgeCreateRequest,
  RealtimeVoiceProviderPlugin,
} from "openclaw/plugin-sdk/realtime-voice";
import { useAutoCleanupTempDirTracker } from "openclaw/plugin-sdk/test-env";
import { createOpenClawTestState } from "openclaw/plugin-sdk/test-state";
import { WebSocket } from "openclaw/plugin-sdk/websocket-runtime";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { createVoiceCallAcceptedWorkForTest } from "./accepted-call-work.test-support.js";
import { createVoiceCallStateRuntimeForTests } from "./manager.test-harness.js";
import { TwilioProvider } from "./providers/twilio.js";
import { createVoiceCallRuntime, type VoiceCallRuntime } from "./runtime.js";
import { createVoiceCallBaseConfig } from "./test-fixtures.js";
import { makeBridge } from "./webhook/realtime-call-control.test-helpers.js";
import { connectWs, waitForClose } from "./websocket-test-support.js";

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

// A timed-out callback can still be closing its runtime when Vitest enters afterEach.
let fixtureCleanup: Promise<void> | undefined;
const tempDirs = useAutoCleanupTempDirTracker((cleanup) =>
  afterEach(async () => {
    await fixtureCleanup;
    cleanup();
    mocks.resolveConfiguredRealtimeVoiceProviderAsync.mockReset();
    resetPluginStateStoreForTests();
  }),
);

describe("voice-call realtime route ownership", () => {
  it("selects provider readiness and bridge auth from each inbound number owner", async ({
    signal,
  }) => {
    const sockets: WebSocket[] = [];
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
      const config = createVoiceCallBaseConfig({ provider: "twilio" });
      const authToken = "routing-test-token";
      config.twilio = {
        accountSid: "AC11111111111111111111111111111111",
        authToken,
      };
      config.publicUrl = "https://voice.example.test/voice/webhook";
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
      const coreConfig = {
        agents: { ownership: "explicit" as const, entries: { main: {}, sales: {}, support: {} } },
      };
      const testState = await createOpenClawTestState({
        label: "voice-route-custody",
        layout: "state-only",
      });
      onTestFinished(() => testState.cleanup());
      await testState.writeConfig(coreConfig);
      const hangupCall = vi
        .spyOn(TwilioProvider.prototype, "hangupCall")
        .mockResolvedValue(undefined);
      onTestFinished(() => hangupCall.mockRestore());
      const { acceptedCalls } = await createVoiceCallAcceptedWorkForTest(coreConfig);
      runtime = await createVoiceCallRuntime({
        acceptedCalls,
        scheduler: createTestPluginServiceScheduler(),
        config,
        coreConfig,
        agentRuntime: {} as never,
        stateRuntime: createVoiceCallStateRuntimeForTests(),
      });
      expect(mocks.resolveConfiguredRealtimeVoiceProviderAsync).not.toHaveBeenCalled();

      const address = (
        runtime.webhookServer as unknown as { server: { address(): { port: number } } }
      ).server.address();
      const routes = [
        { to: "+15550001001", callSid: "CA-sales", streamSid: "MZ-sales" },
        { to: "+15550001002", callSid: "CA-support", streamSid: "MZ-support" },
      ];
      for (const { to, ...start } of routes) {
        const body = new URLSearchParams({
          AccountSid: config.twilio.accountSid!,
          CallSid: start.callSid,
          Direction: "inbound",
          CallStatus: "ringing",
          From: "+15550009999",
          To: to,
        });
        const material =
          config.publicUrl +
          [...body]
            .toSorted(([a], [b]) => a.localeCompare(b))
            .map(([key, value]) => key + value)
            .join("");
        const response = await fetch(`http://127.0.0.1:${address.port}${config.serve.path}`, {
          method: "POST",
          headers: {
            "content-type": "application/x-www-form-urlencoded",
            "x-twilio-signature": crypto
              .createHmac("sha1", authToken)
              .update(material)
              .digest("base64"),
          },
          body: body.toString(),
        });
        expect(response.status).toBe(200);
        const streamUrl = new URL(
          expectDefined((await response.text()).match(/url="([^"]+)"/)?.[1], "signed stream URL"),
        );
        streamUrl.protocol = "ws:";
        streamUrl.hostname = "127.0.0.1";
        streamUrl.port = String(address.port);
        const ws = await connectWs(streamUrl.toString());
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
        } finally {
          cleanupFinished.resolve();
        }
      }
    }
  });
});
