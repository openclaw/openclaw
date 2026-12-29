import { once } from "node:events";
import { expectDefined } from "@openclaw/normalization-core";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { WebSocketServer } from "ws";
import { capturePluginRegistration } from "../../../plugins/captured-registration.js";
import type { RealtimeVoiceProviderPlugin } from "../../../plugins/types.js";
import { loadBundledPluginFacade } from "../../../test-utils/bundled-plugin-public-surface.js";
import { acquireTestPortBlock } from "../../../test-utils/port-claims.js";
import { useRelayFixtures } from "./fixture.test-support.js";
import {
  createIdleRelayProvider,
  createRelayEventRecorder,
  makeRelayTransport,
} from "./index.test-support.js";

const GENERIC_ERROR = "Realtime provider error.";
const AUTH_ERROR =
  "Realtime provider authentication failed. Check the provider credentials and try again.";
const QUOTA_ERROR = "Realtime provider cannot start this session right now. Try again later.";
const NOT_RESUMED =
  "Realtime provider connection dropped, and the session could not be resumed. Start a new Talk session.";
const RESUMPTION_OFF =
  "Realtime provider connection dropped, and session resumption is off. Start a new Talk session. To reconnect after future drops, enable sessionResumption, which lets the provider retain the conversation.";

const authFailure = { type: "error", error: { message: "Provider authentication failed" } };
const quotaFailure = { code: "insufficient_quota", message: "Quota exceeded" };
const opaqueRoute = {
  [Symbol.for("openclaw.internal.realtime-voice-provider.v1")]: {
    isBrowserSessionConfigured: () => true,
    projectPublicProjection: () => ({ config: {} }),
  },
};

async function loadXaiVoiceProvider() {
  const { default: plugin } = await loadBundledPluginFacade<{
    default: Parameters<typeof capturePluginRegistration>[0];
  }>({ pluginId: "xai", artifactBasename: "index.js" });
  return expectDefined(
    capturePluginRegistration(plugin).realtimeVoiceProviders[0],
    "xAI voice provider",
  );
}

async function acceptCallThenDrop(frames: object[]) {
  const claim = await acquireTestPortBlock({ offsets: [0] });
  const server = new WebSocketServer({ host: "127.0.0.1", port: claim.port });
  onTestFinished(async () => {
    for (const socket of server.clients) {
      socket.terminate();
    }
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
    await claim.release();
  });
  server.on("connection", (socket) => {
    socket.once("message", () => {
      for (const frame of [{ type: "session.updated" }, ...frames]) {
        socket.send(JSON.stringify(frame));
      }
      socket.ping();
    });
    socket.once("pong", () => socket.terminate());
  });
  await once(server, "listening");
  return `http://127.0.0.1:${claim.port}/v1`;
}

async function errorsBeforeClose({ events, closed }: ReturnType<typeof createRelayEventRecorder>) {
  await closed;
  const payloads = events.map(({ payload }) => asOptionalRecord(payload));
  expect(payloads.at(-1)).toMatchObject({ type: "close", reason: "error" });
  const errors = payloads.filter((payload) => payload?.type === "error");
  expect(errors.at(-1)).toMatchObject({ code: "realtime_unavailable", phase: "stream" });
  return errors.map((payload) => payload?.message);
}

describe("Talk relay call that loses its provider connection", () => {
  const createRelay = useRelayFixtures();

  it.each([
    { name: "resumption is off by default", errors: [RESUMPTION_OFF] },
    { name: "there is nothing to resume", sessionResumption: true, errors: [NOT_RESUMED] },
    { name: "the route is opaque", route: opaqueRoute, errors: [NOT_RESUMED] },
    {
      name: "the provider went on after an error",
      frames: [authFailure, { type: "input_audio_buffer.speech_started" }],
      errors: [AUTH_ERROR, RESUMPTION_OFF],
    },
    {
      name: "the provider had just reported an error",
      frames: [authFailure],
      errors: [AUTH_ERROR],
    },
    {
      name: "the provider had just reported an unknown error",
      frames: [{ type: "error", error: { message: "Unexpected state" } }],
      errors: [GENERIC_ERROR, RESUMPTION_OFF],
    },
    {
      name: "a reply had just failed",
      frames: [
        { type: "response.created", response: { id: "A" } },
        {
          type: "response.done",
          response: { id: "A", status: "failed", status_details: { error: quotaFailure } },
        },
      ],
      errors: [QUOTA_ERROR, RESUMPTION_OFF],
    },
    {
      name: "a transcript had just failed",
      frames: [
        {
          type: "conversation.item.input_audio_transcription.failed",
          item_id: "A",
          error: quotaFailure,
        },
      ],
      errors: [QUOTA_ERROR, RESUMPTION_OFF],
    },
  ])(
    "explains an xAI drop once when $name",
    async ({ frames = [], route, sessionResumption, errors }) => {
      const recorder = createRelayEventRecorder();
      await createRelay({
        context: recorder.context,
        provider: { ...(await loadXaiVoiceProvider()), ...route },
        providerConfig: {
          apiKey: "fixture-value",
          baseUrl: await acceptCallThenDrop(frames),
          sessionResumption,
        },
      });
      expect(await errorsBeforeClose(recorder)).toEqual(errors);
    },
  );

  async function startCall() {
    const recorder = createRelayEventRecorder();
    const isConnected = vi.fn(() => true);
    const createBridge = vi.fn<RealtimeVoiceProviderPlugin["createBridge"]>(() =>
      makeRelayTransport({ isConnected }),
    );
    const { relay } = await createRelay({
      context: recorder.context,
      provider: createIdleRelayProvider(createBridge),
    });
    const [request] = expectDefined(createBridge.mock.calls[0], "bridge request");
    return {
      isConnected,
      relay,
      request,
      drop: () => {
        request.onEvent?.({
          direction: "client",
          type: "session.reconnect.exhausted",
          detail: "reason=websocket-close attempts=0",
        });
        request.onClose?.("error");
        return errorsBeforeClose(recorder);
      },
    };
  }

  it("explains the drop after a spoken reply could not be sent", async () => {
    const { relay, request, drop } = await startCall();
    request.onReady?.();
    relay.outputOwnership.orderSpeech();
    relay.outputOwnership.speak(() => {
      throw new Error("send rejected");
    });
    expect(await drop()).toEqual([GENERIC_ERROR, NOT_RESUMED]);
  });

  it("explains the drop after an error during startup", async () => {
    const { isConnected, request, drop } = await startCall();
    isConnected.mockReturnValue(false);
    request.onError?.(new Error("Provider authentication failed"));
    isConnected.mockReturnValue(true);
    request.onReady?.();
    expect(await drop()).toEqual([AUTH_ERROR, NOT_RESUMED]);
  });

  it("explains the drop once while the provider is starting over", async () => {
    const { request, drop } = await startCall();
    request.onReady?.();
    request.onEvent?.({ direction: "client", type: "session.continuity.reset" });
    expect(await drop()).toEqual([NOT_RESUMED]);
  });

  it.each([
    { reason: "connection refused", errors: [GENERIC_ERROR, NOT_RESUMED] },
    { reason: "Provider authentication failed", errors: [AUTH_ERROR] },
  ])("explains the drop once after a failed reconnect: $reason", async ({ reason, errors }) => {
    const { isConnected, request, drop } = await startCall();
    request.onReady?.();
    isConnected.mockReturnValue(false);
    request.onError?.(new Error(reason));
    expect(await drop()).toEqual(errors);
  });
});
