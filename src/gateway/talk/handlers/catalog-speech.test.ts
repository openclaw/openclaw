import { setImmediate as nextTurn } from "node:timers/promises";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import type { OpenClawConfig } from "../../../config/types.js";
import { normalizeResolvedSecretInputString } from "../../../config/types.secrets.js";
import type {
  RealtimeTranscriptionProviderPlugin,
  RealtimeVoiceProviderPlugin,
  SpeechProviderPlugin,
} from "../../../plugins/types.js";
import { createApprovalClient } from "../../server-methods/approval-request.test-support.js";
import { callGatewayHandler as callGatewayHandlerOnce } from "../../server-methods/skills.test-helpers.js";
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

// Readiness timing is under test; the saved sign-ins it names are read from an empty store.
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

// Each read uses a new Gateway context, so it is the first read for its catalog key.
function readCatalog(cfg: OpenClawConfig, params: Record<string, unknown> = {}) {
  const context = { getRuntimeConfig: () => cfg };
  return callGatewayHandlerOnce(talkHandlers, "talk.catalog", params, { context, client });
}

afterEach(() => vi.useRealTimers());

function expectWarming(result: unknown) {
  expect(result).toMatchObject({
    ok: false,
    error: { retryable: true, details: { reason: "talk-catalog-warming" } },
  });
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
    expectCatalog(await read(), "speech", { providers: [{ id: "sample", configured: true }] });
    available = false;
    const later = await read();
    expectCatalog(later, "speech", { providers: [{ id: "sample", configured: false }] });
    expect(JSON.stringify(later.response)).not.toContain("synthetic-speech-key");
    expect(JSON.stringify(later.response)).not.toContain("synthetic-talk-key");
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
    // Launch overrides must not replace discovery defaults in the picker.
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
  // Concurrent first reads wait for one build and answer with its snapshot.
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
  // Past the deadline, reads answer at once while the build keeps its single flight.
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

it.each([false, true])(
  "isolates an inactive realtime SecretRef with async resolver=%s",
  async (asyncResolver) => {
    const cfg: OpenClawConfig = {
      plugins: { enabled: false },
      talk: {
        realtime: {
          provider: "healthy",
          providers: {
            inactive: { apiKey: { source: "store", provider: "default", id: "INACTIVE_KEY" } },
          },
        },
      },
    };
    const resolveConfig: NonNullable<RealtimeVoiceProviderPlugin["resolveConfig"]> = ({
      rawConfig,
    }) => ({
      apiKey: normalizeResolvedSecretInputString({
        value: rawConfig.apiKey,
        path: "talk.realtime.providers.inactive.apiKey",
      }),
    });
    const inactiveProvider: RealtimeVoiceProviderPlugin = {
      ...realtimeProvider(unexpectedSession, "inactive"),
      ...(asyncResolver
        ? { resolveConfigAsync: async (context) => resolveConfig(context) }
        : { resolveConfig }),
      [Symbol.for("openclaw.internal.realtime-voice-provider.v1")]: {
        resolveBrowserSessionCapabilities: unexpectedSession,
      },
    };
    registry.realtime = [realtimeProvider(async () => true, "healthy"), inactiveProvider];
    expectCatalog(await readCatalog(cfg), "realtime", {
      ready: true,
      activeProvider: "healthy",
      providers: [
        { id: "healthy", configured: true },
        { id: "inactive", configured: false },
      ],
    });
    inactiveProvider.resolveConfig = () => {
      throw new Error("unrelated provider configuration failure");
    };
    delete inactiveProvider.resolveConfigAsync;
    expectWarming(await readCatalog(cfg));
  },
);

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
