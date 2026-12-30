import {
  startMeetingRealtimeEngine,
  type MeetingRealtimeAudioTransport,
} from "openclaw/plugin-sdk/meeting-runtime";
import { createPluginRuntimeMock } from "openclaw/plugin-sdk/plugin-test-runtime";
import { expect, it, onTestFinished, vi } from "vitest";
import {
  createAudioPeer,
  createGatewayHarness,
} from "./realtime-quicksilver-gateway.test-support.js";
import { createCallResponse, emitSideband } from "./realtime-quicksilver.test-helpers.js";
import { buildOpenAIRealtimeVoiceProvider } from "./realtime-voice-provider.js";

it("keeps meeting capture and playback working after a GPT-Live session expires", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const provider = buildOpenAIRealtimeVoiceProvider();
  const model = "gpt-live-1-codex";
  const peers: ReturnType<typeof createAudioPeer>[] = [];
  let playAudio: ((pcm: Buffer) => void) | undefined;
  provider.createBridge = (request) => {
    const peer = createAudioPeer();
    peers.push(peer);
    const relay = createGatewayHarness({
      ...request,
      model,
      resolveAuth: async () => ({ type: "oauth", token: "fixture", accountId: "fixture" }),
      fetchImpl: async () => createCallResponse(),
      createPeer: async ({ onAudio }) => {
        playAudio = onAudio;
        return {
          ...peer,
          applyAnswer: async () =>
            emitSideband(relay.getSocket(), {
              type: "session.started",
              session: { expires_at: Date.now() / 1000 + 3600 },
            }),
        };
      },
    });
    return relay.bridge;
  };
  const startInput = vi.fn<MeetingRealtimeAudioTransport["startInput"]>();
  const writeOutput = vi.fn<MeetingRealtimeAudioTransport["writeOutput"]>(async () => {});
  const handle = await startMeetingRealtimeEngine({
    config: {
      chrome: { audioFormat: "pcm16-24khz" },
      realtime: {
        strategy: "bidi",
        provider: "openai",
        model,
        providers: { openai: { apiKey: "fixture" } },
      },
    },
    fullConfig: {},
    runtime: createPluginRuntimeMock(),
    platform: { displayName: "Teams", logScope: "[teams-meetings]", sessionIdPrefix: "teams" },
    meetingSessionId: "expiry",
    providers: [provider],
    transport: {
      inputAudioIsolated: true,
      startInput,
      writeOutput,
      onFatal() {},
      clearOutput: async () => {},
      stop: async () => {},
      dispose: async () => {},
    },
    logger: { info() {}, warn() {}, error() {} },
    consultAgent: async () => ({ text: "done" }),
    tools: [],
    handleToolCall: async () => {},
  });
  onTestFinished(() => handle.stop());
  const microphone = startInput.mock.calls[0]![0];
  const pcm = Buffer.from([0, 32]);
  await vi.advanceTimersByTimeAsync(30 * 60_000 - 1);
  microphone(pcm);
  expect(peers[0]?.sendAudio).toHaveBeenCalledWith(pcm);
  await vi.advanceTimersByTimeAsync(1);
  expect(peers[0]?.close).toHaveBeenCalledOnce();
  expect(handle.getHealth()).toMatchObject({ providerConnected: true, realtimeReady: true });
  microphone(pcm);
  expect(peers[1]?.sendAudio).toHaveBeenCalledWith(pcm);
  playAudio?.(pcm);
  await vi.waitFor(() => expect(writeOutput).toHaveBeenCalledWith(pcm));
  expect(startInput).toHaveBeenCalledOnce();

  await handle.stop();
  await vi.advanceTimersByTimeAsync(30 * 60_000);
  expect(peers[1]?.close).toHaveBeenCalledOnce();
  expect(peers).toHaveLength(2);
});
