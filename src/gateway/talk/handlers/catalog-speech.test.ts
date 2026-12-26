import { setImmediate as nextTurn } from "node:timers/promises";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { DEFAULT_OAUTH_REFRESH_MARGIN_MS } from "../../../agents/auth-profiles/credential-state.js";
import * as authSnapshots from "../../../agents/auth-profiles/runtime-snapshots.js";
import type { OpenClawConfig } from "../../../config/types.js";
import type {
  RealtimeTranscriptionProviderPlugin,
  RealtimeVoiceProviderPlugin,
  SpeechProviderPlugin,
} from "../../../plugins/types.js";
import { expectRpcFailure } from "../../rpc-frame.test-support.js";
import { createApprovalClient } from "../../server-methods/approval-request.test-support.js";
import { callGatewayHandler as callGatewayHandlerOnce } from "../../server-methods/skills.test-helpers.js";
import * as fileTranscription from "../file-transcription.js";
import { talkHandlers } from "./index.js";

const registry = vi.hoisted(() => ({
  providers: [] as SpeechProviderPlugin[],
  listSpeechProviders: vi.fn<() => SpeechProviderPlugin[]>(),
  realtime: [] as RealtimeVoiceProviderPlugin[],
  transcription: [] as RealtimeTranscriptionProviderPlugin[],
}));

const capabilities = {
  transports: ["gateway-relay" as const],
  inputAudioFormats: [],
  outputAudioFormats: [],
};
const unexpectedSession = () => {
  throw new Error("catalog must not create a session");
};
const providerFields = <T>(isConfiguredAsync: T, id = "sample") => ({
  id,
  label: id,
  isConfigured: () => false,
  isConfiguredAsync,
});
const speechProvider = (
  isConfiguredAsync: NonNullable<SpeechProviderPlugin["isConfiguredAsync"]>,
  id = "sample",
): SpeechProviderPlugin => ({
  ...providerFields(isConfiguredAsync, id),
  synthesize: unexpectedSession,
});
const realtimeProvider = (
  isConfiguredAsync: NonNullable<RealtimeVoiceProviderPlugin["isConfiguredAsync"]>,
  id = "sample",
): RealtimeVoiceProviderPlugin => ({
  ...providerFields(isConfiguredAsync, id),
  capabilities,
  createBridge: unexpectedSession,
});

function expectCatalog(result: unknown, kind: string, catalog: Record<string, unknown>) {
  expect(result).toMatchObject({ ok: true, response: { [kind]: catalog } });
}

vi.mock("../../../agents/auth-profiles/store-runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../agents/auth-profiles/store-runtime.js")>()),
  loadAuthProfileStoreForRuntimeAsync: async () => ({ version: 1, profiles: {} }),
}));

vi.mock("../../../tts/provider-registry.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../tts/provider-registry.js")>()),
  listSpeechProviders: registry.listSpeechProviders,
  canonicalizeSpeechProviderId: (id: string | undefined) => id,
  getSpeechProvider: (id: string | undefined) =>
    registry.providers.find((provider) => provider.id === id),
}));

vi.mock("../../../talk/provider-registry.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../talk/provider-registry.js")>()),
  listRealtimeVoiceProviders: () => registry.realtime,
  canonicalizeRealtimeVoiceProviderId: (id: string | undefined) => id,
  getRealtimeVoiceProvider: (id: string | undefined) =>
    registry.realtime.find((provider) => provider.id === id),
}));

vi.mock("../../../realtime-transcription/provider-registry.js", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("../../../realtime-transcription/provider-registry.js")
  >()),
  listRealtimeTranscriptionProviders: () => registry.transcription,
  canonicalizeRealtimeTranscriptionProviderId: (id: string | undefined) => id,
  getRealtimeTranscriptionProvider: (id: string | undefined) =>
    registry.transcription.find((provider) => provider.id === id),
}));

const client = createApprovalClient({
  connId: "catalog-reader",
  clientId: "cli",
  scopes: ["operator.read"],
});

function readCatalog(cfg: OpenClawConfig, params: Record<string, unknown> = {}) {
  const context = { getRuntimeConfig: () => cfg };
  return callGatewayHandlerOnce(talkHandlers, "talk.catalog", params, { context, client });
}

afterEach(() => vi.useRealTimers());

function expectWarming(result: unknown) {
  expectRpcFailure(result, { retryable: true, details: { reason: "talk-catalog-warming" } });
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  registry.providers = [];
  registry.listSpeechProviders.mockReset().mockImplementation(() => registry.providers);
  registry.realtime = [];
  registry.transcription = [];
});

it.each([false, true])(
  "checks speech readiness with the prepared Talk override=%s",
  async (talkOverride) => {
    const expectedKey = talkOverride ? "synthetic-talk-key" : "synthetic-speech-key";
    const cfg: OpenClawConfig = {
      plugins: { enabled: false },
      tts: { providers: { sample: { apiKey: "synthetic-speech-key" } } },
      ...(talkOverride
        ? { talk: { provider: "sample", providers: { sample: { apiKey: "synthetic-talk-key" } } } }
        : {}),
    };
    let available = true;
    registry.providers = [
      {
        ...speechProvider(
          async ({ providerConfig }) => available && providerConfig.resolvedKey === expectedKey,
        ),
        resolveConfig: ({ rawConfig }) => ({
          resolvedKey: asOptionalRecord(asOptionalRecord(rawConfig.providers)?.sample)?.apiKey,
        }),
      },
    ];

    const read = () => readCatalog(cfg);
    expectCatalog(await read(), "speech", {
      ready: talkOverride,
      providers: [{ id: "sample", configured: true, transports: ["managed-room"] }],
    });
    available = false;
    const later = await read();
    expectCatalog(later, "speech", {
      ready: false,
      providers: [{ id: "sample", configured: false, transports: ["managed-room"] }],
    });
    expect(JSON.stringify(later.response)).not.toContain("synthetic-speech-key");
    expect(JSON.stringify(later.response)).not.toContain("synthetic-talk-key");
  },
);

it.each([undefined, "missing", "sample"])(
  "does not use another configured speech provider when selection %s is unavailable",
  async (selected) => {
    const configured = vi.fn(async () => true);
    const missingCredentials = vi.fn(async () => false);
    registry.providers = [speechProvider(configured, "other"), speechProvider(missingCredentials)];
    const cfg: OpenClawConfig = {
      plugins: { enabled: false },
      ...(selected ? { talk: { provider: selected, providers: { [selected]: {} } } } : {}),
    };

    expectCatalog(await readCatalog(cfg), "speech", {
      ready: false,
      providers: [
        { id: "other", configured: true, transports: ["managed-room"] },
        { id: "sample", configured: false, transports: ["managed-room"] },
      ],
    });
    expect(configured).toHaveBeenCalledTimes(1);
    expect(missingCredentials).toHaveBeenCalledTimes(1);
  },
);

it.each(["realtime", "transcription"] as const)("refreshes selected %s readiness", async (kind) => {
  const realtime = kind === "realtime";
  const cfg: OpenClawConfig = realtime
    ? { plugins: { enabled: false }, talk: { realtime: { provider: "sample" } } }
    : {
        plugins: {
          enabled: false,
          entries: { "voice-call": { config: { streaming: { provider: "sample" } } } },
        },
      };
  let available = true;
  const readAvailability = async () => available;
  if (realtime) {
    registry.realtime = [
      {
        ...realtimeProvider(readAvailability),
        resolveConfigAsync: async ({ rawConfig }) => ({
          ...rawConfig,
          model: rawConfig.model ?? "discovery-model",
        }),
        capabilities: { ...capabilities, supportsToolCalls: false },
      },
    ];
  } else {
    registry.transcription = [
      {
        ...providerFields(readAvailability),
        resolveConfig: ({ rawConfig }) => rawConfig,
        createSession: unexpectedSession,
      },
    ];
  }
  const read = (params: Record<string, unknown> = {}) => readCatalog(cfg, params);
  expectCatalog(await read(), kind, {
    ready: true,
    activeProvider: "sample",
    providers: [{ id: "sample", configured: true }],
  });
  if (realtime) {
    expectCatalog(await read({ model: "explicit-model" }), kind, {
      providers: [
        {
          configured: true,
          defaultModel: "discovery-model",
          brains: ["none"],
          transports: ["gateway-relay"],
        },
      ],
    });
  }
  available = false;
  expectCatalog(await read(), kind, { ready: false, providers: [{ configured: false }] });
});

it("single-flights cold discovery and isolates owner/model snapshots", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  const cfg: OpenClawConfig = {
    plugins: { enabled: false },
    talk: { realtime: { provider: "slow" } },
  };
  const context = { getRuntimeConfig: () => cfg };
  const readiness = createDeferred<boolean>();
  const readAvailability = vi.fn(() => readiness.promise);
  registry.realtime = [realtimeProvider(readAvailability, "slow")];
  const read = () => callGatewayHandlerOnce(talkHandlers, "talk.catalog", {}, { context, client });
  const firstReads = Promise.all(Array.from({ length: 20 }, read));
  await vi.advanceTimersByTimeAsync(0);
  expect(readAvailability).toHaveBeenCalledTimes(1);
  readiness.resolve(true);
  const results = await firstReads;
  expectCatalog(results[0], "realtime", {
    ready: true,
    providers: [{ id: "slow", configured: true }],
  });
  expect(results.every((result) => result.response === results[0]?.response)).toBe(true);
  expect(readAvailability).toHaveBeenCalledTimes(1);
  const otherOwner = { getRuntimeConfig: () => cfg };
  expect(
    await callGatewayHandlerOnce(talkHandlers, "talk.catalog", {}, { context: otherOwner, client }),
  ).toMatchObject({ ok: true });
  expect(
    await callGatewayHandlerOnce(
      talkHandlers,
      "talk.catalog",
      { model: "other" },
      { context, client },
    ),
  ).toMatchObject({ ok: true });
  expect(readAvailability).toHaveBeenCalledTimes(3);
});

it("answers warming when the first build passes its deadline", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  const cfg: OpenClawConfig = {
    plugins: { enabled: false },
    talk: { realtime: { provider: "slow" } },
  };
  const context = { getRuntimeConfig: () => cfg };
  const readiness = createDeferred<boolean>();
  const readAvailability = vi.fn(() => readiness.promise);
  registry.realtime = [realtimeProvider(readAvailability, "slow")];
  const read = () => callGatewayHandlerOnce(talkHandlers, "talk.catalog", {}, { context, client });
  const firstRead = read();
  await vi.advanceTimersByTimeAsync(5_000);
  expectWarming(await firstRead);
  expectWarming(await read());
  expect(readAvailability).toHaveBeenCalledTimes(1);
  readiness.resolve(true);
  await vi.advanceTimersByTimeAsync(0);
  expectCatalog(await read(), "realtime", { providers: [{ id: "slow", configured: true }] });
  expect(readAvailability).toHaveBeenCalledTimes(1);
});

it("serves the last catalog during one slow refresh and publishes its late success", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  const cfg: OpenClawConfig = { plugins: { enabled: false } };
  const context = { getRuntimeConfig: () => cfg };
  const pending = createDeferred<boolean>();
  const readiness = vi.fn(async () => true);
  registry.providers = [speechProvider(readiness, "slow")];
  const read = () => callGatewayHandlerOnce(talkHandlers, "talk.catalog", {}, { context, client });
  const first = await read();
  expectCatalog(first, "speech", { providers: [{ configured: true }] });
  readiness.mockReturnValue(pending.promise);
  await vi.advanceTimersByTimeAsync(30_000);
  const burst = await Promise.all(Array.from({ length: 20 }, read));
  expect(burst.every((result) => result.response === first.response)).toBe(true);
  await vi.advanceTimersByTimeAsync(0);
  await vi.advanceTimersByTimeAsync(6_000);
  expect((await read()).response).toBe(first.response);
  expect(readiness).toHaveBeenCalledTimes(2);
  pending.resolve(false);
  await vi.advanceTimersByTimeAsync(0);
  expectCatalog(await read(), "speech", { providers: [{ configured: false }] });
  expect(readiness).toHaveBeenCalledTimes(2);
});

it.each(["endpoint", "oauth-flow", "access-margin"])(
  "waits for fresh voice-note readiness after a provider %s change",
  async (change) => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const deadline = Date.now() + 1000;
    const official = "https://api.openai.com/v1";
    const configFor = (baseUrl: string): OpenClawConfig => ({
      talk: { transcription: { provider: "media-understanding" } },
      models: { providers: { openai: { baseUrl, models: [] } } },
    });
    let cfg = configFor(official);
    const context = { getRuntimeConfig: () => cfg };
    const read = () =>
      callGatewayHandlerOnce(talkHandlers, "talk.catalog", {}, { context, client });
    const pending = createDeferred<boolean>();
    const speech = vi.fn(async () => true);
    registry.providers = [speechProvider(speech)];
    let authFlow: string | undefined;
    const revision = vi
      .spyOn(authSnapshots, "getRuntimeAuthProfileStoreSnapshotsRevision")
      .mockReturnValue(0);
    const reader = vi
      .spyOn(authSnapshots, "prepareRuntimeAuthProfileStoreSnapshotReader")
      .mockImplementation(() => () => ({
        version: 1,
        profiles: {
          "openai:fixture": {
            type: "oauth",
            provider: "openai",
            authFlow,
            access: "fixture",
            refresh: change === "access-margin" ? "" : "fixture",
            expires: deadline + DEFAULT_OAUTH_REFRESH_MARGIN_MS,
          },
        },
      }));
    const file = vi
      .spyOn(fileTranscription, "resolveTalkFileTranscriptionConfig")
      .mockImplementation(async (config) => {
        const ready =
          config.models?.providers?.openai?.baseUrl === official &&
          authFlow !== "chatgpt-token-sharing" &&
          (change !== "access-margin" || Date.now() < deadline);
        return {
          cfg: config,
          agentId: "main",
          agentDir: "",
          workspaceDir: "",
          maxBytes: 1024,
          providerRegistry: new Map(),
          ready,
          provider: ready ? "openai" : undefined,
          providers: [{ id: "openai", models: ["whisper-1"], configured: ready }],
        };
      });
    try {
      expectCatalog(await read(), "transcription", { ready: true });
      speech.mockReturnValueOnce(pending.promise);
      if (change === "endpoint") {
        cfg = configFor("https://custom.example/v1");
      } else if (change === "access-margin") {
        vi.setSystemTime(deadline);
      } else {
        authFlow = "chatgpt-token-sharing";
        revision.mockReturnValue(1);
      }
      const first = read();
      await vi.advanceTimersByTimeAsync(0);
      pending.resolve(true);
      expectCatalog(await first, "transcription", { ready: false });
    } finally {
      pending.resolve(true);
      file.mockRestore();
      reader.mockRestore();
      revision.mockRestore();
    }
  },
);

it("does not publish readiness that expired while speech discovery was blocked", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  const expires = Date.now() + 1000;
  const reader = vi
    .spyOn(authSnapshots, "prepareRuntimeAuthProfileStoreSnapshotReader")
    .mockImplementation(() => () => ({
      version: 1,
      profiles: { "xai:fixture": { type: "token", provider: "xai", token: "fixture", expires } },
    }));
  const pending = createDeferred<boolean>();
  const speech = vi.fn(async () => true).mockReturnValueOnce(pending.promise);
  const available = vi.fn(async () => Date.now() < expires);
  registry.providers = [speechProvider(speech)];
  registry.transcription = [
    { ...providerFields(available, "xai"), createSession: unexpectedSession },
  ];
  const cfg: OpenClawConfig = { talk: { transcription: { provider: "xai" } } };
  const context = { getRuntimeConfig: () => cfg };
  const read = () => callGatewayHandlerOnce(talkHandlers, "talk.catalog", {}, { context, client });
  try {
    const initial = read();
    await vi.advanceTimersByTimeAsync(0);
    expect(available).toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1001);
    pending.resolve(true);
    await vi.advanceTimersByTimeAsync(0);
    const first = await initial;
    if (first.ok) {
      expectCatalog(first, "transcription", { ready: false });
    } else {
      expectWarming(first);
    }
    expectCatalog(await read(), "transcription", { ready: false });
    expect(speech).toHaveBeenCalledTimes(2);
  } finally {
    pending.resolve(true);
    reader.mockRestore();
  }
});

it.each(["speech", "realtime"] as const)(
  "publishes installed dictation on ordinary expiry before %s settles",
  async (kind) => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const cfg: OpenClawConfig = {
      talk: { transcription: { provider: "local" }, realtime: { provider: "live" } },
      plugins: { enabled: false },
    };
    const context = { getRuntimeConfig: () => cfg };
    const read = () =>
      callGatewayHandlerOnce(talkHandlers, "talk.catalog", {}, { context, client });
    const pending = createDeferred<boolean>();
    const speech = vi.fn(async () => true);
    const live = vi.fn(async () => true);
    const delayed = createDeferred<boolean>();
    const available = vi.fn(async () => false);
    registry.providers = [speechProvider(speech)];
    registry.realtime = [realtimeProvider(live, "live")];
    registry.transcription = [
      { ...providerFields(available, "local"), local: true, createSession: unexpectedSession },
    ];
    expectCatalog(await read(), "transcription", { activeProvider: "local", ready: false });
    const held = kind === "speech" ? speech : live;
    held.mockReturnValueOnce(pending.promise);
    available.mockResolvedValue(true);
    try {
      await vi.advanceTimersByTimeAsync(30000);
      await read();
      await vi.advanceTimersByTimeAsync(0);
      expectCatalog(await read(), "transcription", { activeProvider: "local", ready: true });
      available.mockReturnValue(delayed.promise);
      await vi.advanceTimersByTimeAsync(30000);
      const during = read();
      await vi.advanceTimersByTimeAsync(5001);
      expectCatalog(await during, "transcription", { activeProvider: "local", ready: true });
      if (kind === "speech") {
        delayed.resolve(false);
      } else {
        delayed.reject(new Error("temporary readiness failure"));
      }
      await vi.advanceTimersByTimeAsync(0);
      expectCatalog(await read(), "transcription", { ready: kind === "realtime" });
      expect(held).toHaveBeenCalledTimes(2);
    } finally {
      delayed.resolve(false);
      pending.resolve(false);
      await vi.advanceTimersByTimeAsync(0);
    }
    const settled = await read();
    expectCatalog(settled, "transcription", {
      activeProvider: "local",
      ready: kind === "realtime",
    });
    expectCatalog(
      settled,
      kind,
      kind === "speech" ? { providers: [{ configured: false }] } : { ready: false },
    );
  },
);

it.each([
  { kind: "speech", reject: true },
  { kind: "speech", reject: false },
  { kind: "realtime", reject: false },
])(
  "serves fresh dictation with warm siblings during $kind refresh (reject=$reject)",
  async ({ kind, reject }) => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    let installed = false;
    let cfg: OpenClawConfig = {
      talk: { transcription: { provider: "first" }, realtime: { provider: "live" } },
      plugins: { enabled: false },
    };
    const context = { getRuntimeConfig: () => cfg };
    const read = () =>
      callGatewayHandlerOnce(talkHandlers, "talk.catalog", {}, { context, client });
    const pending = createDeferred<boolean>();
    const speech = vi.fn(async () => true);
    registry.providers = [speechProvider(speech)];
    const live = vi.fn(async () => true);
    registry.realtime = [realtimeProvider(live, "live")];
    registry.transcription = ["first", "second"].map((id) =>
      Object.assign(
        providerFields(async () => id === "first" || installed, id),
        { createSession: unexpectedSession },
      ),
    );
    const warm = await read();
    expectCatalog(warm, "transcription", { activeProvider: "first" });
    const held = kind === "speech" ? speech : live;
    held.mockReset().mockResolvedValue(true).mockReturnValueOnce(pending.promise);
    cfg = { ...cfg, talk: { ...cfg.talk, transcription: { provider: "second" } } };
    try {
      const response = read();
      await vi.advanceTimersByTimeAsync(5001);
      expect(held).toHaveBeenCalled();
      const result = await response;
      expectCatalog(result, "transcription", { activeProvider: "second", ready: false });
      expectCatalog(result, "speech", { providers: [{ configured: true }] });
      expectCatalog(result, "realtime", { ready: true, activeProvider: "live" });
      installed = true;
      await vi.advanceTimersByTimeAsync(30000);
      const refresh = read();
      await vi.advanceTimersByTimeAsync(0);
      await refresh;
      expectCatalog(await read(), "transcription", { activeProvider: "second", ready: true });
      expect(held).toHaveBeenCalledTimes(1);
    } finally {
      if (reject) {
        pending.reject(new Error("temporary failure"));
      } else {
        pending.resolve(false);
      }
      await vi.advanceTimersByTimeAsync(0);
    }
    const settled = await read();
    expectCatalog(settled, "transcription", { activeProvider: "second", ready: true });
    expectCatalog(settled, "speech", {
      providers: [{ configured: kind === "realtime" || reject }],
    });
  },
);

it.each(["endpoint", "key"])(
  "refreshes the first dictation read after an environment %s edit with speech blocked",
  async (change) => {
    const configFor = (vars: Record<string, string>): OpenClawConfig => ({
      talk: { transcription: { provider: "deepgram" } },
      env: { vars },
    });
    let cfg = configFor({ DEEPGRAM_API_KEY: "fixture" });
    const context = { getRuntimeConfig: () => cfg };
    const read = () =>
      callGatewayHandlerOnce(talkHandlers, "talk.catalog", {}, { context, client });
    const pending = createDeferred<boolean>();
    const speech = vi.fn(async () => true);
    registry.providers = [speechProvider(speech)];
    registry.transcription = [
      {
        id: "deepgram",
        label: "Deepgram",
        local: false,
        resolveConfig: ({ cfg: current }) => ({ baseUrl: current?.env?.vars?.DEEPGRAM_BASE_URL }),
        isConfigured: ({ cfg: current }) => Boolean(current?.env?.vars?.DEEPGRAM_API_KEY),
        createSession: unexpectedSession,
      },
    ];
    expectCatalog(await read(), "transcription", {
      ready: true,
      providers: [{ id: "deepgram", local: false }],
    });
    speech.mockReturnValueOnce(pending.promise);
    cfg = configFor(
      change === "endpoint"
        ? { DEEPGRAM_API_KEY: "fixture", DEEPGRAM_BASE_URL: "https://custom.example/v1" }
        : {},
    );
    try {
      const next = read();
      await vi.advanceTimersByTimeAsync(5001);
      const result = await next;
      expectCatalog(result, "transcription", {
        ready: change === "endpoint",
        providers: [{ id: "deepgram", configured: change === "endpoint" }],
      });
      if (change === "endpoint") {
        expect(result.response).not.toHaveProperty("transcription.providers.0.local");
      }
    } finally {
      pending.resolve(true);
      await vi.advanceTimersByTimeAsync(0);
    }
  },
);

it("reflects local plugin settings on the first read even when speech is blocked", async () => {
  const configFor = (installed: boolean): OpenClawConfig => ({
    talk: { transcription: { provider: "local" } },
    plugins: { entries: { local: { enabled: true, config: { installed } } } },
  });
  let cfg = configFor(false);
  const context = { getRuntimeConfig: () => cfg };
  const read = () => callGatewayHandlerOnce(talkHandlers, "talk.catalog", {}, { context, client });
  const pending = createDeferred<boolean>();
  const speech = vi.fn(async () => true);
  registry.providers = [speechProvider(speech)];
  registry.transcription = [
    {
      id: "local",
      label: "Local",
      local: true,
      isConfigured: ({ cfg: current }) =>
        current?.plugins?.entries?.local?.config?.installed === true,
      createSession: unexpectedSession,
    },
  ];
  expectCatalog(await read(), "transcription", { ready: false });
  speech.mockReturnValueOnce(pending.promise);
  cfg = configFor(true);
  try {
    const next = read();
    await vi.advanceTimersByTimeAsync(5001);
    expectCatalog(await next, "transcription", { ready: true, activeProvider: "local" });
  } finally {
    pending.resolve(true);
    await vi.advanceTimersByTimeAsync(0);
  }
});

it.each(["settled", "pending", "rejected"])(
  "refreshes changed dictation during a stalled warm voice refresh (old probe %s)",
  async (state) => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    let cfg: OpenClawConfig = {
      talk: { transcription: { provider: "first" } },
      plugins: { enabled: false },
    };
    const context = { getRuntimeConfig: () => cfg };
    const read = () =>
      callGatewayHandlerOnce(talkHandlers, "talk.catalog", {}, { context, client });
    const pending = createDeferred<boolean>();
    const old = createDeferred<boolean>();
    const first = vi.fn(async () => true);
    const speech = vi.fn(async () => true);
    registry.providers = [speechProvider(speech)];
    registry.transcription = [
      { ...providerFields(first, "first"), createSession: unexpectedSession },
      { ...providerFields(async () => true, "second"), createSession: unexpectedSession },
    ];
    expectCatalog(await read(), "transcription", { activeProvider: "first" });
    speech.mockReturnValueOnce(pending.promise);
    if (state !== "settled") {
      first.mockReturnValueOnce(old.promise);
    }
    await vi.advanceTimersByTimeAsync(30000);
    await read();
    await vi.advanceTimersByTimeAsync(0);
    cfg = { ...cfg, talk: { transcription: { provider: "second" } } };
    try {
      const next = read();
      await vi.advanceTimersByTimeAsync(0);
      if (state === "rejected") {
        old.reject(new Error("provider stopped"));
      } else {
        old.resolve(true);
      }
      await vi.advanceTimersByTimeAsync(5001);
      const result = await next;
      expectCatalog(result, "transcription", { activeProvider: "second", ready: true });
      expectCatalog(result, "speech", { providers: [{ configured: true }] });
      cfg = { ...cfg, talk: { transcription: { provider: "first" } } };
      const again = read();
      await vi.advanceTimersByTimeAsync(30001);
      expectCatalog(await again, "transcription", { activeProvider: "first", ready: true });
      expectCatalog(await read(), "transcription", { activeProvider: "first", ready: true });
      expect(speech).toHaveBeenCalledTimes(2);
    } finally {
      pending.resolve(false);
      await vi.advanceTimersByTimeAsync(0);
    }
    const settled = await read();
    expectCatalog(settled, "transcription", { activeProvider: "first", ready: true });
    expectCatalog(settled, "speech", { providers: [{ configured: false }] });
    await vi.advanceTimersByTimeAsync(0);
    expect(speech).toHaveBeenCalledTimes(2);
  },
);

it("reports warming rather than missing providers until changed dictation settles", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  let cfg: OpenClawConfig = {
    talk: { transcription: { provider: "first" } },
    plugins: { enabled: false },
  };
  const context = { getRuntimeConfig: () => cfg };
  const read = () => callGatewayHandlerOnce(talkHandlers, "talk.catalog", {}, { context, client });
  const pending = createDeferred<boolean>();
  const second = vi.fn(async () => true);
  registry.transcription = [
    { ...providerFields(async () => true, "first"), createSession: unexpectedSession },
    { ...providerFields(second, "second"), createSession: unexpectedSession },
  ];
  expectCatalog(await read(), "transcription", { activeProvider: "first", ready: true });
  second.mockReturnValueOnce(pending.promise);
  cfg = { ...cfg, talk: { transcription: { provider: "second" } } };
  const next = read();
  await vi.advanceTimersByTimeAsync(5001);
  expectWarming(await next);
  pending.resolve(true);
  await vi.advanceTimersByTimeAsync(0);
  expectCatalog(await read(), "transcription", { activeProvider: "second", ready: true });
});

it("keeps a single discovery slot through route changes and publishes only the latest route", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  let cfg: OpenClawConfig = { plugins: { enabled: false } };
  const context = { getRuntimeConfig: () => cfg };
  const read = () => callGatewayHandlerOnce(talkHandlers, "talk.catalog", {}, { context, client });
  const pending = createDeferred<boolean>();
  const readiness = vi.fn(async () => true).mockReturnValueOnce(pending.promise);
  registry.providers = [speechProvider(readiness)];
  const initial = read();
  await vi.advanceTimersByTimeAsync(6000);
  expectWarming(await initial);
  for (const provider of ["first", "second", "latest"]) {
    cfg = { plugins: { enabled: false }, talk: { transcription: { provider } } };
    const next = read();
    await vi.advanceTimersByTimeAsync(0);
    expectWarming(await next);
  }
  expect(readiness).toHaveBeenCalledTimes(1);
  pending.resolve(false);
  await vi.advanceTimersByTimeAsync(0);
  const result = await read();
  expectCatalog(result, "transcription", { activeProvider: "latest" });
  expectCatalog(result, "speech", { providers: [{ configured: true }] });
  expect(readiness).toHaveBeenCalledTimes(2);
});

it("retries failed cold discovery after its backoff", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  const cfg: OpenClawConfig = { plugins: { enabled: false } };
  const context = { getRuntimeConfig: () => cfg };
  registry.listSpeechProviders.mockImplementationOnce(() => {
    throw new Error("temporary discovery failure");
  });
  registry.providers = [speechProvider(async () => true)];
  const read = () => callGatewayHandlerOnce(talkHandlers, "talk.catalog", {}, { context, client });
  expectWarming(await read());
  await vi.advanceTimersByTimeAsync(1_000);
  expectCatalog(await read(), "speech", { providers: [{ configured: true }] });
});

it.each(["speech", "realtime", "transcription"] as const)(
  "isolates cold %s readiness failures and retains the recovered warm snapshot",
  async (kind) => {
    let cfg: OpenClawConfig = {
      plugins: {
        enabled: false,
        entries: { "voice-call": { config: { streaming: { provider: "healthy" } } } },
      },
      talk: { realtime: { provider: "healthy" } },
    };
    const context = { getRuntimeConfig: () => cfg };
    const brokenReadiness = vi.fn(async (): Promise<boolean> => {
      throw new Error("synthetic provider unavailable");
    });
    for (const id of ["healthy", "broken"]) {
      const provider = providerFields(id === "broken" ? brokenReadiness : async () => true, id);
      if (kind === "speech") {
        registry.providers.push({ ...provider, synthesize: unexpectedSession });
      } else if (kind === "realtime") {
        registry.realtime.push(realtimeProvider(provider.isConfiguredAsync, id));
      } else {
        registry.transcription.push({ ...provider, createSession: unexpectedSession });
      }
    }
    const read = () =>
      callGatewayHandlerOnce(talkHandlers, "talk.catalog", {}, { context, client });
    const expectedRows = (configured: boolean) => ({
      providers: [
        { id: "healthy", configured: true },
        { id: "broken", configured },
      ],
    });
    expectCatalog(await read(), kind, expectedRows(false));
    brokenReadiness.mockResolvedValue(true);
    cfg = { ...cfg };
    await read();
    await nextTurn();
    const recovered = await read();
    expectCatalog(recovered, kind, expectedRows(true));
    brokenReadiness.mockRejectedValue(new Error("provider unavailable again"));
    cfg = { ...cfg };
    expect((await read()).response).toBe(recovered.response);
    await nextTurn();
    expect((await read()).response).toBe(recovered.response);
    brokenReadiness.mockResolvedValue(false);
    cfg = { ...cfg };
    expect((await read()).response).toBe(recovered.response);
    await nextTurn();
    expectCatalog(await read(), kind, expectedRows(false));
  },
);
