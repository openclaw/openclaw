import { expectDefined } from "@openclaw/normalization-core/expect";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { awaitGateBeforeSettlement, createDeferred } from "../../../../test/helpers/promise.js";
import { setRuntimeConfigSnapshot } from "../../../config/runtime-snapshot.js";
import { replaceSessionEntry } from "../../../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../../../config/types.js";
import type {
  MediaUnderstandingCapabilityConfig,
  MediaUnderstandingModelConfig,
} from "../../../config/types.tools.js";
import * as providerExecution from "../../../media-understanding/provider-execution.js";
import type {
  AudioTranscriptionConfigContext,
  MediaUnderstandingProvider,
} from "../../../media-understanding/provider-types.js";
import type { AudioTranscriptionRequest } from "../../../media-understanding/types.js";
import * as capabilityProviders from "../../../plugins/capability-provider-runtime.js";
import type { RealtimeTranscriptionProviderPlugin } from "../../../plugins/capability-provider.types.js";
import { createPluginMetadataSnapshotFixture } from "../../../plugins/plugin-metadata.test-support.js";
import { createEmptyPluginRegistry } from "../../../plugins/registry-empty.js";
import { withPluginRuntimeGenerationScope } from "../../../plugins/runtime/generation-scope.js";
import { captureGatewayRootWorkReleaseObserver } from "../../../process/gateway-work-admission.js";
import { withOpenClawTestState } from "../../../test-utils/openclaw-test-state.js";
import type { GatewayRequestHandlers } from "../../server-methods/types.js";
import { cleanupTalkConnection } from "../session-registry.js";
import { createTalkHandlerCaller } from "./handler-invocation.test-support.js";
import { talkHandlers } from "./index.js";
import { expectRespondError, expectRespondOk } from "./responses.test-support.js";
import { talkSessionHandlers } from "./session.js";

const localProvider = { baseUrl: "https://unused.invalid", models: [] };
const cfg: OpenClawConfig = {
  models: {
    providers: {
      "local-stt": { ...localProvider, apiKey: "synthetic-fixture-key" },
    },
  },
  tools: {
    media: {
      audio: { enabled: true, maxBytes: 8192 },
      models: [{ provider: "local-stt", model: "whisper", capabilities: ["audio"] }],
    },
  },
};

const audioModel = (model = "whisper", maxBytes?: number): MediaUnderstandingModelConfig => ({
  provider: "local-stt",
  model,
  capabilities: ["audio"],
  ...(maxBytes === undefined ? {} : { maxBytes }),
});
const withModels = (
  models: MediaUnderstandingModelConfig[],
  audio: MediaUnderstandingCapabilityConfig | undefined = cfg.tools?.media?.audio,
): OpenClawConfig => ({
  ...cfg,
  tools: { media: { ...cfg.tools?.media, audio, models } },
});

function fileRpc(
  config = cfg,
  handlers: GatewayRequestHandlers = talkSessionHandlers,
  client?: unknown,
) {
  const events: Array<{ type?: string; text?: string; message?: string }> = [];
  const context = {
    getRuntimeConfig: () => config,
    broadcastToConnIds: (_event: string, payload: (typeof events)[number]) => events.push(payload),
    logGateway: { warn: vi.fn() },
  };
  const invoke = createTalkHandlerCaller(handlers);
  const start = (method: string, params: Record<string, unknown> = {}, requester = client) => {
    const respond = vi.fn();
    const completed = invoke(method, { params, respond, context, client: requester });
    return { respond, completed };
  };
  const call = async (method: string, params: Record<string, unknown> = {}, requester = client) => {
    const { respond, completed } = start(method, params, requester);
    await completed;
    return respond;
  };
  return {
    context,
    events,
    call,
    start,
    open: async (params: Record<string, unknown> = {}, expected?: Record<string, unknown>) => {
      const sessionId: unknown = expectRespondOk(
        await call("talk.session.create", { mode: "transcription", ...params }),
        expected,
      ).sessionId;
      if (typeof sessionId !== "string") {
        throw new Error("Expected a transcription session ID");
      }
      return sessionId;
    },
    append: (sessionId: string, audio = Buffer.alloc(1600, 0xff)) =>
      call("talk.session.appendAudio", { sessionId, audioBase64: audio.toString("base64") }),
  };
}

function withFileProvider(
  run: (requests: AudioTranscriptionRequest[]) => Promise<void>,
  beforeTranscription?: () => Promise<void>,
  streamingProvider?: RealtimeTranscriptionProviderPlugin,
  audioProvider?: MediaUnderstandingProvider,
) {
  const requests: AudioTranscriptionRequest[] = [];
  const registry = createEmptyPluginRegistry();
  registry.mediaUnderstandingProviders.push({
    pluginId: "local-stt",
    source: "test",
    provider: audioProvider ?? {
      id: "local-stt",
      capabilities: ["audio"],
      transcribeAudio: async (request) => {
        requests.push(request);
        await beforeTranscription?.();
        return { text: "Turn the lights on", model: request.model };
      },
    },
  });
  if (streamingProvider) {
    registry.realtimeTranscriptionProviders.push({
      pluginId: "streaming-stt",
      source: "test",
      provider: streamingProvider,
    });
  }
  return withPluginRuntimeGenerationScope(
    {
      pluginRegistry: registry,
      metadataSnapshot: createPluginMetadataSnapshotFixture({
        plugins: (
          ["mediaUnderstandingProviders", "realtimeTranscriptionProviders"] as const
        ).flatMap((kind) =>
          registry[kind].map(({ pluginId, provider }) => ({
            id: pluginId,
            contracts: { [kind]: [provider.id] },
          })),
        ),
      }),
    },
    () => run(requests),
  );
}

describe("configured file transcription through Talk RPCs", () => {
  afterEach(() => {
    vi.useRealTimers();
    cleanupTalkConnection("conn-1", { warn: vi.fn() });
  });

  it.each([false, true])(
    "uses the selected conversation's audio credentials (default credentials: %s)",
    async (defaultHasCredentials) => {
      await withOpenClawTestState({ label: "talk-selected-audio-auth" }, async (state) => {
        const config: OpenClawConfig = {
          ...cfg,
          agents: {
            ownership: "explicit",
            entries: { main: {}, researcher: { workspace: state.workspaceDir } },
          },
          talk: { agentId: "main" },
          models: { providers: { "local-stt": localProvider } },
        };
        await state.writeConfig(config);
        for (const agentId of ["main", "researcher"]) {
          const credential = {
            type: "api_key",
            provider: "local-stt",
            key: `synthetic-${agentId}-key`,
          };
          const profiles =
            agentId === "researcher" || defaultHasCredentials
              ? { "local-stt:audio": credential }
              : {};
          await state.writeAuthProfiles({ version: 1, profiles }, agentId);
        }
        await withFileProvider(async (requests) => {
          const { open, append, call } = fileRpc(config, talkSessionHandlers, {
            connId: "conn-1",
            connect: { scopes: defaultHasCredentials ? ["operator.admin"] : [] },
          });
          const sessionId = await open({ sessionKey: "agent:researcher:main" });
          await append(sessionId);
          expectRespondOk(await call("talk.session.close", { sessionId }));
          expect(requests).toHaveLength(1);
          expect(requests[0]?.apiKey).toBe("synthetic-researcher-key");
        });
      });
    },
  );

  it.each([
    { configured: false, withHook: true },
    { configured: true, withHook: true },
    { configured: true, withHook: false },
  ])(
    "uses context-provider readiness without requiring a hook: %j",
    async ({ configured, withHook }) => {
      const readiness = vi.fn(async (_context: AudioTranscriptionConfigContext) => configured);
      const config = withModels(
        [
          {
            ...audioModel(),
            baseUrl: "https://speech.example/v1",
            headers: { "x-source": "entry" },
            profile: "local-stt:audio",
          },
        ],
        { enabled: true, headers: { "x-source": "audio", "x-audio": "yes" } },
      );
      await withFileProvider(
        async () => {
          const { call } = fileRpc(config, talkHandlers);
          expect(expectRespondOk(await call("talk.catalog"))).toMatchObject({
            transcription: {
              ready: configured,
              providers: [expect.objectContaining({ id: "local-stt", configured })],
            },
          });
          const created = await call("talk.session.create", { mode: "transcription" });
          if (configured) {
            expectRespondOk(created, { provider: "local-stt" });
          } else {
            expectRespondError(created, {
              message: expect.stringContaining("No configured audio transcription provider"),
            });
          }
          if (withHook) {
            expect(readiness.mock.calls[0]?.[0]).toMatchObject({
              cfg: config,
              model: "whisper",
              profile: "local-stt:audio",
              baseUrl: "https://speech.example/v1",
              headers: { "x-source": "entry", "x-audio": "yes" },
            });
          }
        },
        undefined,
        undefined,
        {
          id: "local-stt",
          capabilities: ["audio"],
          transcribeAudioWithContext: async () => ({ ok: true, value: { text: "unused" } }),
          ...(withHook ? { isAudioConfigured: readiness } : {}),
        },
      );
    },
  );

  it.each([
    { chatType: "direct", allowed: true },
    { chatType: "group", allowed: false },
    { chatType: undefined, allowed: false },
  ] as const)(
    "applies the selected conversation's audio scope ($chatType)",
    async ({ chatType, allowed }) => {
      await withOpenClawTestState({ label: "talk-audio-scope" }, async (state) => {
        const sessionKey = chatType ? "agent:main:dictation" : undefined;
        const config = withModels([audioModel()], {
          scope: {
            default: "deny",
            rules: [
              {
                action: "allow",
                match: {
                  chatType: "direct",
                  channel: "webchat",
                  rawKeyPrefix: "agent:main:dictation",
                },
              },
            ],
          },
        });
        await state.writeConfig(config);
        setRuntimeConfigSnapshot(config);
        if (sessionKey) {
          await replaceSessionEntry(
            { sessionKey, agentId: "main" },
            { sessionId: "dictation", updatedAt: 1, chatType, delivery: { kind: "internal" } },
          );
        }
        await withFileProvider(async (requests) => {
          const { open, append, call, events } = fileRpc(config, talkSessionHandlers, {
            connId: "conn-1",
            connect: { scopes: ["operator.admin"] },
          });
          const sessionId = await open({ sessionKey });
          await append(sessionId);
          expectRespondOk(await call("talk.session.close", { sessionId }));
          expect(requests).toHaveLength(allowed ? 1 : 0);
          if (allowed) {
            expect(events).toContainEqual(
              expect.objectContaining({ type: "transcript", text: "Turn the lights on" }),
            );
          }
        });
      });
    },
  );

  it("transcribes captured browser audio with the configured media model", async () => {
    const transcribing = createDeferred();
    const release = createDeferred();
    onTestFinished(() => release.resolve());
    await withFileProvider(
      async (requests) => {
        const { open, append, start, events, context } = fileRpc();
        const sessionId = await open(
          { transport: "gateway-relay", brain: "none" },
          { provider: "local-stt", mode: "transcription" },
        );
        const capturedAudio = Buffer.alloc(1600, 0xff);
        capturedAudio.set([0x00, 0x80, 0x7f, 0xff, 0x10, 0x90]);
        for (const chunk of [
          capturedAudio.subarray(0, 1),
          capturedAudio.subarray(1, 4),
          capturedAudio.subarray(4),
        ]) {
          await append(sessionId, chunk);
        }
        expect(requests).toHaveLength(0);
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        const { respond: closed, completed: closing } = start("talk.session.close", { sessionId });
        await awaitGateBeforeSettlement(
          transcribing.promise,
          closing,
          "close settled before transcription",
        );
        await vi.advanceTimersByTimeAsync(6000);
        expect(closed).not.toHaveBeenCalled();
        expect(events.some((event) => event.type === "close")).toBe(false);
        release.resolve();
        await closing;
        vi.useRealTimers();
        expectRespondOk(closed);
        expect(requests).toHaveLength(1);
        expect(requests[0]?.model).toBe("whisper");
        expect(requests[0]?.buffer).toEqual(
          Buffer.concat([
            Buffer.from(
              "52494646a40c000057415645666d74201000000001000100401f0000803e00000200100064617461800c0000",
              "hex",
            ),
            Buffer.from("84827c7d0000000084c17c3e", "hex"),
            Buffer.alloc(3188),
          ]),
        );
        expect(events).toContainEqual(
          expect.objectContaining({ type: "transcript", text: "Turn the lights on" }),
        );
        expect(events.at(-1)?.type).toBe("close");
        cleanupTalkConnection("conn-1", context.logGateway);
      },
      async () => {
        transcribing.resolve();
        await release.promise;
      },
    );
  });

  it("returns only the scoped file result when the socket drops during close", async () => {
    const entered = createDeferred();
    const release = createDeferred();
    const sessionKey = "agent:main:recover-dictation";
    const client = {
      connId: "dictation-file-owner",
      recoveryScope: "authenticated-dictation-owner",
      connect: {
        role: "operator",
        scopes: ["operator.admin"],
        client: { id: "openclaw-control-ui", mode: "webchat" },
      },
    };
    const replacement = { ...client, connId: "dictation-file-replacement" };
    await withOpenClawTestState({ label: "talk-file-dictation-recovery" }, async (state) => {
      await state.writeConfig(cfg);
      setRuntimeConfigSnapshot(cfg);
      await replaceSessionEntry(
        { sessionKey, agentId: "main" },
        { sessionId: "original-session", updatedAt: 1 },
      );
      await withFileProvider(
        async (requests) => {
          const { open, append, call, context, events, start } = fileRpc(
            cfg,
            talkSessionHandlers,
            client,
          );
          const recordingId = await open(
            { sessionKey, recoverDraft: true },
            { recoverDraft: true },
          );
          const lookup = { sessionKey, recordingId };
          expectRespondOk(await append(recordingId));
          const closing = start("talk.session.close", { sessionId: recordingId });
          try {
            await awaitGateBeforeSettlement(
              entered.promise,
              closing.completed,
              "STT did not start",
            );
            cleanupTalkConnection(client.connId, context.logGateway);
            expect(requests[0]?.signal?.aborted).toBe(false);
            expectRespondOk(await call("talk.dictation.recovery", lookup, replacement), {
              status: "pending",
            });
          } finally {
            release.resolve();
            await closing.completed;
          }
          expect(events.filter((event) => event.text)).toEqual([]);
          expect(requests).toHaveLength(1);
          expectRespondOk(
            await call("talk.dictation.recovery", lookup, {
              ...replacement,
              recoveryScope: "different-authenticated-owner",
            }),
            { status: "unavailable" },
          );
          expectRespondOk(await call("talk.dictation.recovery", lookup, replacement), {
            status: "ready",
            text: "Turn the lights on",
          });
          await replaceSessionEntry(
            { sessionKey, agentId: "main" },
            { sessionId: "replacement-session", updatedAt: 2 },
          );
          expectRespondOk(await call("talk.dictation.recovery", lookup, replacement), {
            status: "unavailable",
          });
        },
        async () => {
          entered.resolve();
          await release.promise;
        },
      );
    });
  });

  it.each(["buffered", "finalizing"])(
    "discards %s audio through talk.session.close without publishing its transcript",
    async (phase) => {
      const entered = createDeferred();
      const release = createDeferred();
      await withFileProvider(
        async (requests) => {
          const { open, append, call, start, events } = fileRpc();
          const sessionId = await open();
          await append(sessionId);
          const closing =
            phase === "finalizing" ? start("talk.session.close", { sessionId }) : undefined;
          const finishing = closing?.completed;
          try {
            if (finishing) {
              await awaitGateBeforeSettlement(entered.promise, finishing, "STT did not start");
            }
            const discarded = await call("talk.session.close", { sessionId, discard: true });
            expectRespondOk(discarded, { ok: true });
            expect(requests).toHaveLength(finishing ? 1 : 0);
            if (finishing) {
              expect(requests[0]?.signal?.aborted).toBe(true);
            }
          } finally {
            release.resolve();
            await finishing;
          }
          if (closing) {
            expectRespondOk(closing.respond, { ok: true });
          }
          expect(events.filter((event) => event.text || event.type === "error")).toEqual([]);
          expect(events.filter((event) => event.type === "close")).toHaveLength(1);
        },
        async () => {
          entered.resolve();
          await release.promise;
        },
      );
    },
  );

  it("enforces the largest audio fallback capture limit before dispatch", async () => {
    const models: MediaUnderstandingModelConfig[] = [
      audioModel("small", 4096),
      audioModel("large", 16384),
      { provider: "local-stt", model: "vision", capabilities: ["image"], maxBytes: 65536 },
    ];
    const maxBytes = 16384;
    await withFileProvider(async (requests) => {
      const { open, append, context } = fileRpc(withModels(models));
      const sessionId = await open();
      expectRespondOk(await append(sessionId, Buffer.alloc((maxBytes - 44) / 2, 0xff)));
      expectRespondError(await append(sessionId, Buffer.alloc(1, 0xff)), {
        message: expect.stringContaining(`${maxBytes} byte limit`),
      });
      expect(requests).toHaveLength(0);
      cleanupTalkConnection("conn-1", context.logGateway);
    });
  });

  it("preserves a saved transcription voice model when file models are also configured", async () => {
    const createSession = vi.fn(() => ({
      connect: async () => {},
      sendAudio: vi.fn(),
      close: vi.fn(),
      isConnected: () => true,
    }));
    await withFileProvider(
      async (requests) => {
        const config: OpenClawConfig = {
          ...cfg,
          agents: { defaults: { voiceModel: { primary: "streaming-stt/saved-model" } } },
        };
        const { call } = fileRpc(config, talkHandlers);
        expect(expectRespondOk(await call("talk.catalog"))).toMatchObject({
          transcription: {
            source: "voice-model",
            ready: true,
            activeProvider: "streaming-stt",
            mediaProviders: [expect.objectContaining({ id: "local-stt", configured: true })],
          },
        });
        expectRespondOk(await call("talk.session.create", { mode: "transcription" }), {
          provider: "streaming-stt",
        });
        expect(createSession).toHaveBeenCalledWith(
          expect.objectContaining({ providerConfig: { model: "saved-model" } }),
        );
        expect(requests).toHaveLength(0);
      },
      undefined,
      {
        id: "streaming-stt",
        label: "Streaming STT",
        models: ["saved-model"],
        isConfigured: () => true,
        createSession,
      },
    );
  });

  it("keeps an automatic streaming provider when the voice-note model has no credentials", async () => {
    const readiness = vi.spyOn(providerExecution, "isMediaModelEntryAvailable");
    onTestFinished(() => readiness.mockRestore());
    const createSession = vi.fn(() => ({
      connect: async () => {},
      sendAudio: vi.fn(),
      close: vi.fn(),
      isConnected: () => true,
    }));
    await withFileProvider(
      async (requests) => {
        const config: OpenClawConfig = {
          ...cfg,
          models: { providers: { "local-stt": localProvider } },
        };
        const { call } = fileRpc(config, talkHandlers);
        expect(expectRespondOk(await call("talk.catalog"))).toMatchObject({
          transcription: { ready: true, activeProvider: "streaming-stt" },
        });
        expect(readiness).toHaveBeenCalledTimes(1);
        expectRespondOk(await call("talk.session.create", { mode: "transcription" }), {
          provider: "streaming-stt",
        });
        expect(createSession).toHaveBeenCalledTimes(1);
        expect(requests).toHaveLength(0);
      },
      undefined,
      {
        id: "streaming-stt",
        label: "Streaming STT",
        isConfigured: () => true,
        createSession,
      },
    );
  });

  it("refreshes voice-note readiness without rediscovering the media catalog", async () => {
    const discovery = vi.spyOn(capabilityProviders, "resolvePluginCapabilityProviders");
    onTestFinished(() => discovery.mockRestore());
    const readiness = vi.spyOn(providerExecution, "isMediaModelEntryAvailable");
    onTestFinished(() => readiness.mockRestore());
    const now = vi.spyOn(Date, "now");
    onTestFinished(() => now.mockRestore());
    const started = Date.now();
    await withFileProvider(
      async () => {
        let config: OpenClawConfig = {
          ...cfg,
          agents: { defaults: { voiceModel: { primary: "streaming-stt/saved-model" } } },
        };
        const { call, context } = fileRpc(config, talkHandlers);
        context.getRuntimeConfig = () => config;
        for (const elapsed of [0, 1, 30_001, 60_002]) {
          now.mockReturnValue(started + elapsed);
          expect(expectRespondOk(await call("talk.catalog"))).toMatchObject({
            transcription: {
              source: "voice-model",
              ready: true,
              mediaProviders: [expect.objectContaining({ id: "local-stt", configured: true })],
            },
          });
        }
        expect(readiness).toHaveBeenCalledTimes(3);
        expect(
          discovery.mock.calls.filter(([params]) => params.key === "mediaUnderstandingProviders"),
        ).toHaveLength(0);
        config = { ...config, tools: { media: { models: [audioModel("replacement")] } } };
        await call("talk.catalog");
        expect(expectRespondOk(await call("talk.catalog"))).toMatchObject({
          transcription: {
            mediaProviders: [expect.objectContaining({ models: ["replacement"] })],
          },
        });
        expect(readiness).toHaveBeenCalledTimes(4);
      },
      undefined,
      {
        id: "streaming-stt",
        label: "Streaming STT",
        models: ["saved-model"],
        isConfigured: () => true,
        createSession: () => {
          throw new Error("catalog must not create a session");
        },
      },
    );
  });

  it.each(["unknown provider", "missing credentials", "missing CLI", "malformed CLI"])(
    "does not advertise or admit file transcription with %s",
    async (reason) => {
      await withFileProvider(async (requests) => {
        const config = withModels([
          reason === "unknown provider"
            ? { ...audioModel(), provider: "missing-stt" }
            : reason === "missing credentials"
              ? audioModel()
              : {
                  type: "cli",
                  command: reason === "missing CLI" ? "/missing/speech-command" : process.execPath,
                  args: reason === "missing CLI" ? ["{{AttachmentPath}}"] : [],
                  capabilities: ["audio"],
                },
        ]);
        if (reason === "missing credentials") {
          config.models = { providers: { "local-stt": localProvider } };
        }
        const entered = createDeferred();
        const release = createDeferred();
        let catalogReleased: Promise<"settled" | "reset"> | undefined;
        const available = providerExecution.isMediaModelEntryAvailable;
        const readiness =
          reason === "missing credentials"
            ? vi
                .spyOn(providerExecution, "isMediaModelEntryAvailable")
                .mockImplementationOnce(async (params) => {
                  const observeRelease = expectDefined(
                    captureGatewayRootWorkReleaseObserver(),
                    "real catalog readiness root",
                  );
                  catalogReleased = new Promise((resolve) => {
                    observeRelease(resolve);
                  });
                  entered.resolve();
                  await release.promise;
                  return available(params);
                })
            : undefined;
        if (readiness) {
          vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        }
        const { call, start } = fileRpc(config, talkHandlers);
        try {
          const catalog = start("talk.catalog");
          if (readiness) {
            await awaitGateBeforeSettlement(
              entered.promise,
              catalog.completed,
              "catalog settled before real readiness",
            );
            await vi.advanceTimersByTimeAsync(0);
          }
          release.resolve();
          await catalog.completed;
          const result = expectRespondOk(catalog.respond);
          expect(result).toMatchObject({
            transcription: { source: "media-understanding", ready: false },
          });
          expect(result).not.toHaveProperty("transcription.activeProvider");
          if (reason === "unknown provider" || reason === "missing credentials") {
            expect(result).toMatchObject({
              transcription: { providers: [expect.objectContaining({ configured: false })] },
            });
          }
          expectRespondError(await call("talk.session.create", { mode: "transcription" }), {
            message: expect.stringContaining("No configured audio transcription provider"),
          });
          expect(requests).toHaveLength(0);
        } finally {
          release.resolve();
          if (readiness) {
            await catalogReleased;
            readiness.mockRestore();
          }
        }
      });
    },
  );

  it("advertises and uses a viable file fallback after an unknown provider", async () => {
    await withFileProvider(async (requests) => {
      const config = withModels([
        { provider: "missing-stt", model: "missing", capabilities: ["audio"] },
        audioModel(),
      ]);
      const { open, append, call } = fileRpc(config, talkHandlers);
      expect(expectRespondOk(await call("talk.catalog"))).toMatchObject({
        transcription: {
          ready: true,
          activeProvider: "local-stt",
          providers: [
            expect.objectContaining({ id: "missing-stt", configured: false }),
            {
              id: "local-stt",
              label: "local-stt",
              models: ["whisper"],
              configured: true,
              modes: ["transcription"],
              transports: ["gateway-relay"],
              brains: ["none"],
            },
          ],
        },
      });
      const sessionId = await open({}, { sessionId: expect.any(String) });
      await append(sessionId);
      const discovery = vi.spyOn(capabilityProviders, "resolvePluginCapabilityProviders");
      onTestFinished(() => discovery.mockRestore());
      expectRespondOk(await call("talk.session.close", { sessionId }));
      expect(discovery).not.toHaveBeenCalledWith(
        expect.objectContaining({ key: "mediaUnderstandingProviders" }),
      );
      expect(requests).toHaveLength(1);
      expect(requests[0]?.model).toBe("whisper");
    });
  });

  it.each([
    { name: "explicit provider", params: { provider: "streaming-only" }, streaming: false },
    { name: "explicit model", params: { model: "streaming-model" }, streaming: false },
    { name: "configured streaming", params: {}, streaming: true },
    { name: "no configured audio models", params: {}, streaming: false, unconfigured: true },
    { name: "image-only media models", params: {}, streaming: false, imageOnly: true },
  ])(
    "preserves $name selection instead of falling back to file audio",
    async ({ params, streaming, unconfigured, imageOnly }) => {
      await withFileProvider(async (requests) => {
        const config: OpenClawConfig = { ...(unconfigured ? {} : cfg) };
        if (imageOnly) {
          config.agents = { ownership: "explicit", entries: { first: {}, second: {} } };
          config.tools = {
            media: {
              models: [{ provider: "local-stt", model: "vision", capabilities: ["image"] }],
            },
          };
        }
        if (streaming) {
          config.plugins = {
            entries: { "voice-call": { config: { streaming: { provider: "streaming-only" } } } },
          };
        }
        const { call } = fileRpc(config);
        expectRespondError(
          await call("talk.session.create", { mode: "transcription", ...params }),
          {
            message: expect.stringContaining("transcription provider"),
          },
        );
        expect(requests).toHaveLength(0);
      });
    },
  );

  it("refuses a third recording with a typed capacity code while two still transcribe", async () => {
    const release = createDeferred();
    onTestFinished(() => release.resolve());
    await withFileProvider(
      async () => {
        const { open, append, start, call } = fileRpc();
        const closing = [];
        for (let index = 0; index < 2; index += 1) {
          const sessionId = await open();
          await append(sessionId);
          closing.push(start("talk.session.close", { sessionId }).completed);
        }
        expectRespondError(await call("talk.session.create", { mode: "transcription" }), {
          code: "UNAVAILABLE",
          retryable: true,
          details: { code: "TALK_SESSION_CAPACITY" },
        });
        release.resolve();
        await Promise.all(closing);
        await open();
      },
      () => release.promise,
    );
  });

  it("discards buffered audio when its connection closes before transcription starts", async () => {
    await withFileProvider(async (requests) => {
      const { open, append, call, context } = fileRpc();
      const sessionId = await open();
      await append(sessionId);
      const closing = call("talk.session.close", { sessionId });
      cleanupTalkConnection("conn-1", context.logGateway);
      await closing;
      expect(requests).toHaveLength(0);
    });
  });

  it("reports provider failures as a Talk error before closing the session", async () => {
    await withFileProvider(
      async () => {
        const { open, append, call, events } = fileRpc();
        const sessionId = await open();
        await append(sessionId);
        expectRespondError(await call("talk.session.close", { sessionId }), {
          message: expect.stringContaining("Local speech endpoint rejected audio"),
        });
        expect(events.at(-2)).toMatchObject({
          type: "error",
          message: expect.stringContaining("Local speech endpoint rejected audio"),
        });
        expect(events.at(-1)?.type).toBe("close");
      },
      async () => {
        throw new Error("Local speech endpoint rejected audio");
      },
    );
  });
});
