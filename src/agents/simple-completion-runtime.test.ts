import tls from "node:tls";
import { createApiRegistry } from "@openclaw/ai";
import { assignTransportErrorDetails } from "@openclaw/ai/transports";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { streamGoogleInteractions } from "../../packages/ai/src/providers/google-interactions.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { createPluginMetadataSnapshotFixture } from "../plugins/plugin-metadata.test-support.js";
import type { ProviderRuntimeModel } from "../plugins/provider-runtime-model.types.js";
import { createSecretEgressProxyEnvironment } from "../secrets/egress-proxy/environment.js";
import { looksLikeSecretSentinel, resolveSecretSentinel } from "../secrets/sentinel.js";
import { restoreMocksAndEnvs } from "../test-utils/mock-cleanup.js";
import { OAuthRefreshFailureError } from "./auth-profiles/oauth-refresh-failure.js";
import * as authProfileRecords from "./auth-profiles/profiles.js";
import type { AuthProfileStore } from "./auth-profiles/types.js";
import { createEmptyPreparedModelRuntimeFixture } from "./embedded-agent-runner/model.fixture.test-support.js";
import {
  fingerprintAuthProfileCredential,
  fingerprintResolvedProviderAuth,
} from "./execution-auth-binding.js";
import { getApiKeyForModelCore } from "./model-auth-model.js";
import type { PreparedModelRuntimeSnapshot } from "./prepared-model-runtime.js";
import { attachModelProviderRequestTransport } from "./provider-request-config.js";
import * as transport from "./provider-transport-dispatcher-pool.js";
import { buildGuardedModelFetch } from "./provider-transport-fetch.js";
import { AuthStorage, ModelRegistry } from "./sessions/index.js";
import { completeWithAuthProfileFailover } from "./simple-completion-profile-failover.js";
import type { SimpleCompletionModelResolver } from "./simple-completion-scope.js";
import { assertPrepared } from "./simple-completion.test-support.js";
import { makeAssistantMessageFixture } from "./test-helpers/assistant-message-fixtures.js";
import { makeProviderModelFixture } from "./test-helpers/provider-model-fixture.js";

const hoisted = vi.hoisted(() => ({
  acquireRuntimeLeaseMock: vi.fn(),
  resolveModelAsyncMock: vi.fn(),
  getApiKeyForModelMock: vi.fn(),
  setRuntimeApiKeyMock: vi.fn(),
  prepareProviderRuntimeAuthMock: vi.fn(),
  ensureAuthProfileStoreMock: vi.fn(),
  markAuthProfileFailureMock:
    vi.fn<typeof import("./auth-profiles/usage.js").markAuthProfileFailure>(),
  markAuthProfileSuccessMock:
    vi.fn<typeof import("./auth-profiles/profiles.js").markAuthProfileSuccess>(),
  getCurrentPluginMetadataSnapshotMock:
    vi.fn<
      typeof import("../plugins/current-plugin-metadata-snapshot.js").getCurrentPluginMetadataSnapshot
    >(),
}));

vi.mock("./prepared-model-runtime.js", () => ({
  acquireAgentRunPreparedModelRuntime: hoisted.acquireRuntimeLeaseMock,
}));

// mock-isolation: preparation has no retained generation registry.
vi.mock("../plugins/runtime/generation-state.js", () => ({
  getPluginRuntimeGenerationRegistry: () => undefined,
}));

// mock-isolation: preparation runs without a published plugin generation.
vi.mock("../plugins/runtime/generation-scope.js", () => ({
  runOutsidePluginRuntimeGenerationScope: (run: () => unknown) => run(),
  withPluginRuntimeGenerationScope: (_snapshot: unknown, run: () => unknown) => run(),
}));

vi.mock("./sessions/model-registry-runtime.js", () => ({
  initializeModelRegistryRuntime: vi.fn(),
  getModelRegistryRuntime: () => {
    const apiRegistry = createApiRegistry();
    return {
      apiRegistry,
      llmRuntime: {
        registry: apiRegistry,
        completeSimple: vi.fn(),
        streamSimple: vi.fn(),
      },
    };
  },
}));

// mock-isolation: resolve fixture models without discovering the host catalog.
vi.mock("./embedded-agent-runner/model.js", () => ({
  resolveModelAsync: hoisted.resolveModelAsyncMock,
}));

// mock-isolation: Completion credential binding uses the fixture store without loading host profiles.
vi.mock("./auth-profiles/store-runtime.js", () => ({
  ensureAuthProfileStore: hoisted.ensureAuthProfileStoreMock,
  ensureAuthProfileStoreAsync: hoisted.ensureAuthProfileStoreMock,
}));

// mock-isolation: Keep quota probes and credential-health writes out of the model-preparation fixture.
vi.mock("./auth-profiles/usage.js", () => ({
  reconcileAuthProfileQuotaBlocks: vi.fn(async () => {}),
  markAuthProfileFailure: hoisted.markAuthProfileFailureMock,
}));

vi.mock("../plugins/current-plugin-metadata-snapshot.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../plugins/current-plugin-metadata-snapshot.js")>()),
  getCurrentPluginMetadataSnapshot: hoisted.getCurrentPluginMetadataSnapshotMock,
}));

// mock-isolation: use fixture credentials without reading host profiles or environment keys.
vi.mock("./model-auth.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./model-auth.js")>()),
  formatMissingAuthError: (await import("./model-auth-runtime-shared.js")).formatMissingAuthError,
  getApiKeyForModelCore: hoisted.getApiKeyForModelMock,
  resolveApiKeyForProviderCore: hoisted.getApiKeyForModelMock,
  applyLocalNoAuthHeaderOverride: (model: unknown) => model,
}));

vi.mock("../plugins/provider-runtime.runtime.js", () => ({
  prepareProviderRuntimeAuth: hoisted.prepareProviderRuntimeAuthMock,
}));

import {
  prepareSimpleCompletionModel,
  acquireSimpleCompletionModelForAgent,
} from "./simple-completion-runtime.js";

let preparedModelRuntime: PreparedModelRuntimeSnapshot;

function modelStores() {
  return { authStorage: { setRuntimeApiKey: hoisted.setRuntimeApiKeyMock }, modelRegistry: {} };
}

beforeEach(() => {
  hoisted.acquireRuntimeLeaseMock.mockReset();
  hoisted.resolveModelAsyncMock.mockReset();
  hoisted.getApiKeyForModelMock.mockReset();
  hoisted.setRuntimeApiKeyMock.mockReset();
  hoisted.prepareProviderRuntimeAuthMock.mockReset();
  hoisted.ensureAuthProfileStoreMock.mockReset();
  hoisted.ensureAuthProfileStoreMock.mockReturnValue({ version: 1, profiles: {} });
  hoisted.markAuthProfileFailureMock.mockReset().mockResolvedValue(undefined);
  hoisted.markAuthProfileSuccessMock.mockReset().mockResolvedValue(undefined);
  hoisted.getCurrentPluginMetadataSnapshotMock.mockReset();
  const authStorage = AuthStorage.inMemory({});
  const modelRegistry = ModelRegistry.inMemory(authStorage);
  preparedModelRuntime = {
    ...createEmptyPreparedModelRuntimeFixture({
      agentDir: "/tmp/openclaw-agent",
      config: {},
      metadataSnapshot: createPluginMetadataSnapshotFixture(),
      createStores: () => ({ authStorage, modelRegistry }),
    }),
    workspaceDir: "/tmp/runtime-workspace",
  };
  hoisted.acquireRuntimeLeaseMock.mockResolvedValue({
    run: <T>(run: () => T): T => run(),
    snapshot: preparedModelRuntime,
    [Symbol.asyncDispose]: vi.fn(async () => {}),
  });

  hoisted.resolveModelAsyncMock.mockResolvedValue({
    model: {
      provider: "anthropic",
      id: "claude-opus-4-6",
      api: "anthropic-messages",
    },
    ...modelStores(),
  });
  hoisted.getApiKeyForModelMock.mockResolvedValue({
    apiKey: "sk-test",
    source: "env:TEST_API_KEY",
    mode: "api-key",
  });
  hoisted.getCurrentPluginMetadataSnapshotMock.mockReturnValue(
    createPluginMetadataSnapshotFixture({
      plugins: [
        {
          id: "openai",
          modelCatalog: {
            providers: {
              openai: {
                defaultUtilityModel: "gpt-5.5",
                models: [{ id: "gpt-5.5" }],
              },
            },
          },
        },
      ],
    }),
  );
});

function createOpenAIRouteModelResolver(params: {
  api: "openai-responses" | "openai-chatgpt-responses";
  baseUrl: string;
}) {
  return vi.fn<SimpleCompletionModelResolver>(
    async (provider, modelId, _agentDir, cfg, options) => {
      if (!options?.authStorage || !options.modelRegistry) {
        throw new Error("Prepared model stores were not bound");
      }
      const configured = cfg?.models?.providers?.openai;
      return {
        model: makeProviderModelFixture({
          provider,
          id: modelId,
          api: configured?.api ?? params.api,
          baseUrl: configured?.baseUrl ?? params.baseUrl,
        }),
        authStorage: options.authStorage,
        modelRegistry: options.modelRegistry,
      };
    },
  );
}

describe("prepareSimpleCompletionModel", () => {
  it("blocks helper inference under the admitted required policy", async () => {
    preparedModelRuntime = {
      ...preparedModelRuntime,
      config: { cloudWorkers: { requiredProfile: "required" } },
    };
    const result = await prepareSimpleCompletionModel({
      preparedModelRuntime,
      cfg: {},
      provider: "anthropic",
      modelId: "claude-opus-4-6",
      modelResolver: hoisted.resolveModelAsyncMock as SimpleCompletionModelResolver,
    });
    expect(result).toMatchObject({ error: expect.stringContaining("Sessionless model helpers") });
    expect(hoisted.resolveModelAsyncMock).not.toHaveBeenCalled();
    expect(hoisted.getApiKeyForModelMock).not.toHaveBeenCalled();
  });

  it("captures the exact locked auth owner used by a bound completion", async () => {
    const credential = {
      type: "api_key" as const,
      provider: "anthropic",
      key: "sk-p2",
    };
    const store = { version: 1, profiles: { "anthropic:p2": credential } };
    hoisted.ensureAuthProfileStoreMock.mockReturnValueOnce(store);
    hoisted.getApiKeyForModelMock.mockResolvedValueOnce({
      apiKey: "sk-p2",
      profileId: "anthropic:p2",
      source: "profile:anthropic:p2",
      mode: "api-key",
    });

    const result = await prepareSimpleCompletionModel({
      preparedModelRuntime,
      cfg: {},
      provider: "anthropic",
      modelId: "claude-opus-4-6",
      agentDir: "/tmp/openclaw-agent",
      profileId: "anthropic:p2",
      bindAuthOwner: true,
    });

    assertPrepared(result);
    expect(result.sourceAuthFingerprint).toBe(
      fingerprintResolvedProviderAuth({
        apiKey: "sk-p2",
        profileId: "anthropic:p2",
        source: "profile:anthropic:p2",
        mode: "api-key",
      }),
    );
    expect(hoisted.getApiKeyForModelMock).toHaveBeenCalledWith(
      expect.objectContaining({
        profileId: "anthropic:p2",
        lockedProfile: true,
        store,
      }),
    );
  });

  it("keeps a bound personal OAuth owner stable across token rotation", async () => {
    const profileId =
      "personal:9ee1b53f-13f7-4d21-b0a1-2b539ab4fd1d:5b99e716-6cea-49f2-a79e-ffb6df8ad5e1";
    let credential = {
      type: "oauth" as const,
      provider: "openai",
      access: "access-before-refresh",
      refresh: "refresh-before",
      expires: Date.now() + 60_000,
      accountId: "workspace",
    };
    hoisted.ensureAuthProfileStoreMock.mockImplementation(
      (_agentDir: string, options?: { profileId?: string }) => ({
        version: 1,
        profiles: options?.profileId === profileId ? { [profileId]: credential } : {},
      }),
    );
    hoisted.getApiKeyForModelMock.mockImplementation(async () => ({
      apiKey: credential.access,
      profileId,
      source: `profile:${profileId}`,
      mode: "oauth",
    }));
    const params = {
      cfg: {},
      provider: "openai",
      modelId: "gpt-5.5",
      profileId,
      bindAuthOwner: true,
      modelResolver: createOpenAIRouteModelResolver({
        api: "openai-chatgpt-responses",
        baseUrl: "https://chatgpt.com/backend-api/codex",
      }),
    };

    const before = await prepareSimpleCompletionModel({ ...params, preparedModelRuntime });
    credential = { ...credential, access: "access-after-refresh", refresh: "refresh-after" };
    const after = await prepareSimpleCompletionModel({ ...params, preparedModelRuntime });

    assertPrepared(before);
    assertPrepared(after);
    expect(before.auth.apiKey).toBe("access-before-refresh");
    expect(after.auth.apiKey).toBe("access-after-refresh");
    expect(before.sourceAuthFingerprint).toBe(after.sourceAuthFingerprint);
    expect(after.sourceAuthFingerprint).toBe(
      fingerprintAuthProfileCredential({ profileId, credential }),
    );
  });

  it("returns error when model resolution fails", async () => {
    hoisted.resolveModelAsyncMock.mockResolvedValueOnce({
      error: "Unknown model: anthropic/missing-model",
      ...modelStores(),
    });

    const result = await prepareSimpleCompletionModel({
      preparedModelRuntime,
      cfg: undefined,
      provider: "anthropic",
      modelId: "missing-model",
    });

    expect(result).toEqual({
      error: "Unknown model: anthropic/missing-model",
    });
    expect(hoisted.getApiKeyForModelMock).not.toHaveBeenCalled();
  });

  it("returns error when api key is missing and mode is not allowlisted", async () => {
    hoisted.getApiKeyForModelMock.mockResolvedValueOnce({
      source: "models.providers.anthropic",
      mode: "api-key",
    });

    const result = await prepareSimpleCompletionModel({
      preparedModelRuntime,
      cfg: undefined,
      provider: "anthropic",
      modelId: "claude-opus-4-6",
    });

    expect(result).toEqual({
      error:
        'No API key resolved for provider "anthropic" (auth mode: api-key, checked: models.providers.anthropic).',
      auth: {
        source: "models.providers.anthropic",
        mode: "api-key",
      },
    });
    expect(hoisted.setRuntimeApiKeyMock).not.toHaveBeenCalled();
  });

  it("continues without api key when auth mode is allowlisted", async () => {
    hoisted.resolveModelAsyncMock.mockResolvedValueOnce({
      model: {
        provider: "amazon-bedrock",
        id: "anthropic.claude-sonnet-4-6",
        api: "bedrock-converse-stream",
      },
      ...modelStores(),
    });
    hoisted.getApiKeyForModelMock.mockResolvedValueOnce({
      source: "aws-sdk default chain",
      mode: "aws-sdk",
    });

    const result = await prepareSimpleCompletionModel({
      preparedModelRuntime,
      cfg: undefined,
      provider: "amazon-bedrock",
      modelId: "anthropic.claude-sonnet-4-6",
      allowMissingApiKeyModes: ["aws-sdk"],
    });

    assertPrepared(result);
    expect(result.model.provider).toBe("amazon-bedrock");
    expect(result.model.id).toBe("anthropic.claude-sonnet-4-6");
    expect(result.auth).toEqual({
      source: "aws-sdk default chain",
      mode: "aws-sdk",
    });
    expect(hoisted.setRuntimeApiKeyMock).not.toHaveBeenCalled();
  });

  it("applies provider runtime auth before storing simple-completion credentials", async () => {
    hoisted.resolveModelAsyncMock.mockResolvedValueOnce({
      model: {
        provider: "amazon-bedrock-mantle",
        id: "anthropic.claude-opus-4-7",
        api: "anthropic-messages",
        baseUrl: "https://bedrock-mantle.us-east-1.api.aws/anthropic",
      },
      ...modelStores(),
    });
    hoisted.getApiKeyForModelMock.mockResolvedValueOnce({
      apiKey: "__amazon_bedrock_mantle_iam__",
      source: "models.providers.amazon-bedrock-mantle.apiKey",
      mode: "api-key",
      profileId: "mantle",
    });
    hoisted.prepareProviderRuntimeAuthMock.mockResolvedValueOnce({
      apiKey: "bedrock-runtime-token",
      baseUrl: "https://bedrock-mantle.us-east-1.api.aws/anthropic",
    });

    const result = await prepareSimpleCompletionModel({
      preparedModelRuntime,
      cfg: undefined,
      provider: "amazon-bedrock-mantle",
      modelId: "anthropic.claude-opus-4-7",
      agentDir: "/tmp/openclaw-agent",
    });

    expect(hoisted.prepareProviderRuntimeAuthMock.mock.calls[0]?.[0]).toMatchObject({
      provider: "amazon-bedrock-mantle",
      workspaceDir: "/tmp/runtime-workspace",
      context: {
        apiKey: "__amazon_bedrock_mantle_iam__",
        authMode: "api-key",
        modelId: "anthropic.claude-opus-4-7",
        profileId: "mantle",
      },
    });
    const [storedProvider, storedKey] = hoisted.setRuntimeApiKeyMock.mock.calls[0] as [
      string,
      string,
    ];
    expect(storedProvider).toBe("amazon-bedrock-mantle");
    expect(looksLikeSecretSentinel(storedKey)).toBe(true);
    expect(storedKey).not.toBe("bedrock-runtime-token");
    expect(resolveSecretSentinel(storedKey)).toBe("bedrock-runtime-token");
    assertPrepared(result);
    expect(result.model.baseUrl).toBe("https://bedrock-mantle.us-east-1.api.aws/anthropic");
    expect(looksLikeSecretSentinel(result.auth.apiKey ?? "")).toBe(true);
    expect(resolveSecretSentinel(result.auth.apiKey ?? "")).toBe("bedrock-runtime-token");
  });

  it.each([
    { exchangedKey: undefined, authorization: "Bearer gateway-token" },
    { exchangedKey: "exchanged-token", authorization: undefined },
  ])("applies the authHeader Bearer header (exchanged: $exchangedKey)", async (testCase) => {
    const baseUrl = "https://gateway.example.test/ai";
    hoisted.resolveModelAsyncMock.mockResolvedValueOnce({
      model: { provider: "gw", id: "claude-haiku-5-5", api: "anthropic-messages", baseUrl },
      ...modelStores(),
    });
    hoisted.getApiKeyForModelMock.mockResolvedValueOnce({
      apiKey: "gateway-token",
      source: "models.providers.gw.apiKey",
      mode: "api-key",
    });
    if (testCase.exchangedKey) {
      hoisted.prepareProviderRuntimeAuthMock.mockResolvedValueOnce({
        apiKey: testCase.exchangedKey,
      });
    }

    const result = await prepareSimpleCompletionModel({
      preparedModelRuntime,
      cfg: {
        models: {
          providers: {
            gw: { baseUrl, api: "anthropic-messages", authHeader: true, models: [] },
          },
        },
      },
      provider: "gw",
      modelId: "claude-haiku-5-5",
      agentDir: "/tmp/openclaw-agent",
    });

    assertPrepared(result);
    const header = result.model.headers?.Authorization;
    const token = header?.replace(/^Bearer /, "") ?? "";
    expect(
      header && `Bearer ${looksLikeSecretSentinel(token) ? resolveSecretSentinel(token) : token}`,
    ).toBe(testCase.authorization);
  });
});

describe("Google Interactions with a Gateway exec key", () => {
  const key = "oc-sent-v2.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA.end";
  const model = makeProviderModelFixture({
    provider: "google",
    api: "google-interactions",
    id: "gemini-3.6-flash",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta",
  });
  const url = model.baseUrl + "/interactions?alt=sse";
  const secretEgress = {
    apiKeyEnv: new Set(["GEMINI_API_KEY", "GOOGLE_API_KEY"]),
    apiKeyHeader: "x-goog-api-key",
  };

  afterEach(restoreMocksAndEnvs);

  const ca = `-----BEGIN CERTIFICATE-----
MIIBpDCCAUmgAwIBAgIURgt46FZtZX4y3WWQA6SE2sD4luwwCgYIKoZIzj0EAwIw
JzElMCMGA1UEAwwcT3BlbkNsYXcgU2VjcmV0IEVncmVzcyBQcm94eTAeFw0yNjEy
MjgwODI4MjNaFw0zNjEyMjUwODI4MjNaMCcxJTAjBgNVBAMMHE9wZW5DbGF3IFNl
Y3JldCBFZ3Jlc3MgUHJveHkwWTATBgcqhkjOPQIBBggqhkjOPQMBBwNCAAT9pUMb
/r9feGlDcrSHRJw86OAzi8caDiGiqnpRWsSW3ovdvLGdMfSh0TUOWpu/iYsk62qT
07PsRc3+SErZicZxo1MwUTAdBgNVHQ4EFgQUwaQVQdndRZBzuwYfTLxs9+K4xTQw
HwYDVR0jBBgwFoAUwaQVQdndRZBzuwYfTLxs9+K4xTQwDwYDVR0TAQH/BAUwAwEB
/zAKBggqhkjOPQQDAgNJADBGAiEAoC7Au+0XpS2o4vh3UqcuoHPIWiLYnAd1/FD4
ae1TcSwCIQDpDUa1U6Q9FcHei4D5eVSkU3T0yMpkujGmXdlMHwYBPA==
-----END CERTIFICATE-----`;
  const proxyUrl = "http://openclaw:fixture@127.0.0.1:9000";

  async function prepare(
    source: "inherited" | "configured" = "inherited",
    compat: ProviderRuntimeModel["compat"] = { secretEgress },
  ) {
    const envName = source === "configured" ? "GOOGLE_API_KEY" : "GEMINI_API_KEY";
    vi.stubEnv("GOOGLE_API_KEY", undefined);
    vi.stubEnv("GEMINI_API_KEY", undefined);
    vi.stubEnv(envName, key);
    hoisted.resolveModelAsyncMock.mockResolvedValue({
      model: { ...model, compat },
      ...modelStores(),
    });
    hoisted.getApiKeyForModelMock.mockImplementation(getApiKeyForModelCore);
    const metadataSnapshot = createPluginMetadataSnapshotFixture({
      plugins: [
        {
          id: "google",
          providers: ["google"],
          setup: { providers: [{ id: "google", envVars: ["GEMINI_API_KEY", "GOOGLE_API_KEY"] }] },
        },
      ],
    });
    hoisted.getCurrentPluginMetadataSnapshotMock.mockReturnValue(metadataSnapshot);
    const prepared = await prepareSimpleCompletionModel({
      preparedModelRuntime: { ...preparedModelRuntime, metadataSnapshot },
      cfg:
        source === "configured"
          ? {
              models: {
                providers: {
                  google: {
                    baseUrl: model.baseUrl,
                    models: [],
                    apiKey: { source: "env", provider: "default", id: envName },
                  },
                },
              },
            }
          : undefined,
      provider: model.provider,
      modelId: model.id,
      transport: "provider-stream",
    });
    assertPrepared(prepared);
    return prepared;
  }

  it("refuses a copied placeholder without printing it or attempting direct inference", async () => {
    vi.stubEnv("HTTPS_PROXY", "http://127.0.0.1:9000");
    const result = prepare();
    await expect(result).rejects.toThrow(/secret egress proxy.*view_image/);
    await expect(result).rejects.not.toThrow(key);
    expect(hoisted.setRuntimeApiKeyMock).not.toHaveBeenCalled();
  });

  function mockProxy() {
    vi.spyOn(tls, "getCACertificates").mockReturnValue([ca]);
    const env = createSecretEgressProxyEnvironment(
      proxyUrl,
      "/secret-egress-proxy/gateway-test/trust-bundle.pem",
    );
    for (const [name, value] of Object.entries(env)) {
      vi.stubEnv(name, value);
    }
    vi.stubEnv("NO_PROXY", "");
    vi.stubEnv("no_proxy", undefined);
    return vi.spyOn(transport, "fetchWithProviderHttpGuard");
  }

  it.each([
    ["no declaration", {}],
    [
      "a different key",
      { secretEgress: { ...secretEgress, apiKeyEnv: new Set(["OTHER_API_KEY"]) } },
    ],
  ] as const)("keeps the original credential with %s on Google Interactions", async (_, compat) => {
    mockProxy();
    const prepared = await prepare("inherited", compat);
    expect(prepared.auth.apiKey).toBe(key);
  });

  it("refuses a protected key when the plugin declares no compatible header", async () => {
    mockProxy();
    await expect(
      prepare("inherited", { secretEgress: { apiKeyEnv: secretEgress.apiKeyEnv } }),
    ).rejects.toThrow(/secret egress proxy.*view_image/);
    expect(hoisted.setRuntimeApiKeyMock).not.toHaveBeenCalled();
  });

  it.each(["inherited", "configured"] as const)(
    "restores the %s key on the authenticated Google request",
    async (source) => {
      const guard = mockProxy().mockResolvedValue({
        response: new Response(
          'data: {"event_type":"interaction.completed","interaction":{"status":"completed"}}\n\n',
          {
            headers: { "content-type": "text/event-stream" },
          },
        ),
        finalUrl: url,
        release: async () => {},
      });
      const prepared = await prepare(source);
      const marker = prepared.auth.apiKey;
      const reply = await streamGoogleInteractions(
        { ...prepared.model, api: "google-interactions", compat: undefined },
        { messages: [{ role: "user", content: "Hello", timestamp: 0 }] },
        { apiKey: marker },
      ).result();
      expect(reply.errorMessage).toBeUndefined();
      expect(marker).toBeTruthy();
      expect(marker).not.toBe(key);
      expect(guard).toHaveBeenCalledWith(
        expect.objectContaining({
          url,
          mode: "trusted_explicit_proxy",
          maxRedirects: 0,
          dispatcherPolicy: {
            mode: "explicit-proxy",
            proxyUrl,
            allowPrivateProxy: true,
            proxyTls: { ca, rejectUnauthorized: true },
          },
        }),
      );
      expect(new Headers(guard.mock.calls[0]?.[0].init?.headers).get("x-goog-api-key")).toBe(key);
    },
  );

  it("refuses changes to the origin, key or proxy route before sending", async () => {
    const guard = mockProxy().mockRejectedValue(new Error("unexpected request"));
    const prepared = await prepare();
    const headers = new Headers({ "x-goog-api-key": prepared.auth.apiKey ?? "" });
    const send = buildGuardedModelFetch({ ...prepared.model });
    await expect(send("https://other.test/", { headers })).rejects.toThrow(/secret egress proxy/);
    await expect(send(url, { headers: { "x-goog-api-key": "other" } })).rejects.toThrow(
      /secret egress proxy/,
    );
    const overridden = attachModelProviderRequestTransport(prepared.model, {
      proxy: { mode: "explicit-proxy", url: "http://other.test" },
    });
    await expect(buildGuardedModelFetch(overridden)(url, { headers })).rejects.toThrow(
      /secret egress proxy/,
    );
    vi.stubEnv("NO_PROXY", "googleapis.com");
    await expect(send(url, { headers })).rejects.toThrow(/secret egress proxy/);
    expect(guard).not.toHaveBeenCalled();
  });

  it.each([
    [403, /allowed model.*Gateway operator/],
    [407, /new Gateway exec command/],
  ] as const)("explains a proxy CONNECT refusal with status %i", async (status, advice) => {
    const cause = new Error(`Proxy response (${status}) !== 200 when HTTP Tunneling`);
    const failure = new TypeError("fetch failed", {
      cause: new Error("Request was cancelled.", { cause }),
    });
    mockProxy().mockRejectedValue(failure);
    const prepared = await prepare();
    await expect(
      buildGuardedModelFetch(prepared.model)(url, {
        headers: { "x-goog-api-key": prepared.auth.apiKey ?? "" },
      }),
    ).rejects.toMatchObject({ message: expect.stringMatching(advice), cause: failure });
  });
});

describe("acquireSimpleCompletionModelForAgent", () => {
  it("materializes a derived utility model on the Platform route for API-key auth", async () => {
    const signal = new AbortController().signal;
    hoisted.ensureAuthProfileStoreMock.mockReturnValue({
      version: 1,
      profiles: {
        "openai:platform": { type: "api_key", provider: "openai", key: "placeholder" },
      },
    });
    const cfg = {
      agents: {
        entries: {
          main: {},
          other: {},
        },
        defaults: {
          model: "openai/gpt-5.5",
          models: {
            "openai/gpt-5.5": { agentRuntime: { id: "codex" } },
          },
        },
      },
    } as unknown as OpenClawConfig;
    const modelResolver = createOpenAIRouteModelResolver({
      api: "openai-chatgpt-responses",
      baseUrl: "https://chatgpt.com/backend-api/codex",
    });
    hoisted.getApiKeyForModelMock.mockResolvedValue({
      apiKey: "placeholder",
      profileId: "openai:platform",
      source: "profile:openai:platform",
      mode: "api-key",
    });

    const result = await acquireSimpleCompletionModelForAgent({
      cfg,
      agentId: "main",
      useUtilityModel: true,
      skipAgentDiscovery: true,
      modelResolver,
      signal,
    });

    try {
      assertPrepared(result);
      expect(result.selection.provider).toBe("openai");
      expect(result.selection.modelId).toBe("gpt-5.5");
      expect(result.model).toMatchObject({
        id: "gpt-5.5",
        api: "openai-responses",
        baseUrl: "https://api.openai.com/v1",
      });
      expect(modelResolver).toHaveBeenCalledTimes(2);
      expect(hoisted.getApiKeyForModelMock.mock.calls[0]?.[0]).toMatchObject({
        model: { api: "openai-responses" },
      });
      expect(modelResolver.mock.calls[0]?.[4]).toMatchObject({ agentId: "main" });
      expect(modelResolver.mock.calls[1]?.[4]).toMatchObject({ agentId: "main" });
      expect(modelResolver.mock.calls[0]?.[4]?.abortSignal).toBe(signal);
      expect(modelResolver.mock.calls[1]?.[4]?.abortSignal).toBe(signal);
      const firstStores = modelResolver.mock.calls[0]?.[4];
      const nextStores = modelResolver.mock.calls[1]?.[4];
      expect(nextStores?.modelRegistry).toBe(firstStores?.modelRegistry);
      expect(nextStores?.authStorage).toBe(firstStores?.authStorage);
    } finally {
      if (!("error" in result)) {
        await result[Symbol.asyncDispose]();
      }
    }
  });

  it.each(["mixed credentials", "same-route fallback", "pinned profile"])(
    "preserves subscription selection with %s",
    async (scenario) => {
      const authLookup = hoisted.getApiKeyForModelMock;
      const mixed = scenario === "mixed credentials";
      const pinned = scenario === "pinned profile";
      const oauth = {
        type: "oauth",
        provider: "openai",
        access: "fixture-access",
        refresh: "fixture-refresh",
        expires: Date.now() + 60_000,
      };
      hoisted.ensureAuthProfileStoreMock.mockReturnValue({
        version: 1,
        profiles: {
          "openai:ready": oauth,
          ...((mixed || pinned) && {
            "openai:platform": { type: "api_key", provider: "openai", key: "placeholder" },
          }),
          ...(!mixed && { "openai:expired": { ...oauth, expires: Date.now() - 60_000 } }),
        },
      });
      const cfg: OpenClawConfig = {
        agents: { defaults: { model: "openai/gpt-5.5" } },
        ...(!mixed && !pinned
          ? { auth: { order: { openai: ["openai:expired", "openai:ready"] } } }
          : {}),
      };
      authLookup.mockImplementation(({ profileId }: { profileId?: string }) => {
        if (profileId === "openai:expired") {
          const failure = { provider: "openai", message: "Fixture refresh rejected" };
          throw pinned ? new Error(failure.message) : new OAuthRefreshFailureError(failure);
        }
        return {
          apiKey: "fixture-access",
          profileId: profileId ?? "openai:platform",
          source: `profile:${profileId ?? "openai:platform"}`,
          mode: profileId === "openai:ready" ? "oauth" : "api-key",
        };
      });
      const modelResolver = createOpenAIRouteModelResolver({
        api: "openai-chatgpt-responses",
        baseUrl: "https://chatgpt.com/backend-api/codex",
      });
      const result = await acquireSimpleCompletionModelForAgent({
        cfg,
        agentId: "main",
        modelRef: `openai/gpt-5.5${pinned ? "@openai:expired" : ""}`,
        bindAuthOwner: pinned,
        skipAgentDiscovery: true,
        modelResolver,
      });
      try {
        if (pinned) {
          expect(result).toMatchObject({
            error: expect.stringContaining("Fixture refresh rejected"),
          });
        } else {
          assertPrepared(result);
          expect(result.selection.modelId).toBe("gpt-5.5");
          expect(result.auth.profileId).toBe("openai:ready");
          expect(result.model).toMatchObject({
            api: "openai-chatgpt-responses",
            baseUrl: "https://chatgpt.com/backend-api/codex",
          });
        }
        expect(authLookup).toHaveBeenCalledTimes(mixed || pinned ? 1 : 2);
        expect(authLookup).toHaveBeenNthCalledWith(
          1,
          expect.objectContaining({ profileId: mixed ? "openai:ready" : "openai:expired" }),
        );
        if (!mixed && !pinned) {
          expect(authLookup).toHaveBeenNthCalledWith(
            2,
            expect.objectContaining({ profileId: "openai:ready" }),
          );
        }
      } finally {
        if (!("error" in result)) {
          await result[Symbol.asyncDispose]();
        }
      }
    },
  );

  it("keeps an authored custom OpenAI route untouched", async () => {
    const cfg = {
      models: {
        providers: {
          openai: {
            api: "openai-responses",
            apiKey: "fixture-api-key",
            baseUrl: "https://relay.example/v1",
            models: [{ id: "gpt-5.5" }],
          },
        },
      },
      agents: { defaults: { model: "openai/gpt-5.5" } },
    } as unknown as OpenClawConfig;
    const modelResolver = createOpenAIRouteModelResolver({
      api: "openai-responses",
      baseUrl: "https://relay.example/v1",
    });
    hoisted.getApiKeyForModelMock.mockResolvedValue({
      apiKey: "placeholder",
      source: "models.providers.openai",
      mode: "api-key",
    });

    const result = await acquireSimpleCompletionModelForAgent({
      cfg,
      agentId: "main",
      skipAgentDiscovery: true,
      modelResolver,
    });

    try {
      assertPrepared(result);
      expect(result.model).toMatchObject({
        api: "openai-responses",
        baseUrl: "https://relay.example/v1",
      });
      expect(modelResolver).toHaveBeenCalledTimes(1);
    } finally {
      if (!("error" in result)) {
        await result[Symbol.asyncDispose]();
      }
    }
  });
});

describe("acquired simple completion profile failover", () => {
  beforeEach(() => {
    vi.spyOn(authProfileRecords, "markAuthProfileSuccess").mockImplementation(
      hoisted.markAuthProfileSuccessMock,
    );
  });
  afterEach(() => {
    vi.mocked(authProfileRecords.markAuthProfileSuccess).mockRestore();
  });

  async function acquireProfiles(pinned = false) {
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        "openai:p1": { type: "api_key", provider: "openai", key: "fixture-p1" },
        "openai:p2": { type: "api_key", provider: "openai", key: "fixture-p2" },
      },
    };
    const cfg: OpenClawConfig = {
      agents: { defaults: { model: "openai/gpt-5.5" } },
      auth: { order: { openai: ["openai:p1", "openai:p2"] } },
    };
    hoisted.ensureAuthProfileStoreMock.mockReturnValue(store);
    hoisted.getApiKeyForModelMock.mockImplementation(({ profileId }: { profileId?: string }) => {
      const credential = profileId ? store.profiles[profileId] : undefined;
      if (!profileId || credential?.type !== "api_key") {
        throw new Error("The auth planner must select a configured fixture profile.");
      }
      return {
        apiKey: credential.key,
        profileId,
        source: `profile:${profileId}`,
        mode: "api-key",
      };
    });
    const prepared = await acquireSimpleCompletionModelForAgent({
      cfg,
      agentId: "main",
      profileFailover: true,
      preferredProfile: "openai:p1",
      ...(pinned ? { modelRef: "openai/gpt-5.5@openai:p1", bindAuthOwner: true } : {}),
      modelResolver: createOpenAIRouteModelResolver({
        api: "openai-responses",
        baseUrl: "https://api.openai.com/v1",
      }),
    });
    assertPrepared(prepared);
    return { cfg, store, prepared };
  }

  async function expectBackupReply(
    fixture: Awaited<ReturnType<typeof acquireProfiles>>,
    failure: ReturnType<typeof makeAssistantMessageFixture>,
  ) {
    await using prepared = fixture.prepared;
    const success = makeAssistantMessageFixture({
      stopReason: "stop",
      errorMessage: undefined,
      content: [{ type: "text", text: "backup reply" }],
    });
    const complete = vi.fn<Parameters<typeof completeWithAuthProfileFailover>[0]["complete"]>(
      async ({ auth }) => (auth.profileId === "openai:p1" ? failure : success),
    );

    const result = await completeWithAuthProfileFailover({
      prepared,
      cfg: fixture.cfg,
      agentDir: prepared.selection.agentDir,
      assertCurrent: () => {},
      complete,
      warn: vi.fn(),
    });

    expect(result).toBe(success);
    expect(complete.mock.calls.map(([{ auth }]) => auth.profileId)).toEqual([
      "openai:p1",
      "openai:p2",
    ]);
  }

  it.each([
    ["rate_limit", "429: rate limit exceeded", "rate_limit_exceeded"],
    ["auth", "401: invalid API key", "invalid_api_key"],
    ["billing", "402: account balance exhausted", "insufficient_quota"],
  ])(
    "rotates and records %s failures before completing on the backup",
    async (reason, errorMessage, errorCode) => {
      const fixture = await acquireProfiles();
      const failure = makeAssistantMessageFixture({ errorMessage, errorCode, content: [] });
      await expectBackupReply(fixture, failure);
      expect(hoisted.markAuthProfileFailureMock).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          store: fixture.store,
          profileId: "openai:p1",
          modelId: "gpt-5.5",
          reason,
        }),
      );
      expect(hoisted.markAuthProfileSuccessMock).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          store: fixture.store,
          profileId: "openai:p2",
          modelId: "gpt-5.5",
        }),
      );
      expect(hoisted.acquireRuntimeLeaseMock).toHaveBeenCalledOnce();
    },
  );

  it.each([
    {
      pinned: false,
      aborted: false,
      name: "exhausted pool despite failed bookkeeping",
      attempted: ["openai:p1", "openai:p2"],
    },
    { pinned: true, aborted: false, name: "explicitly pinned profile", attempted: ["openai:p1"] },
    { pinned: false, aborted: true, name: "aborted request", attempted: ["openai:p1"] },
  ])("returns the provider failure for an $name", async ({ pinned, aborted, attempted }) => {
    const fixture = await acquireProfiles(pinned);
    await using prepared = fixture.prepared;
    const bookkeepingFails = !pinned && !aborted;
    if (bookkeepingFails) {
      hoisted.markAuthProfileFailureMock.mockRejectedValue(new Error("Fixture write rejected"));
    }
    const failure = makeAssistantMessageFixture({
      errorMessage: "429: rate limit exceeded",
      content: [],
    });
    const controller = new AbortController();
    const complete = vi.fn<Parameters<typeof completeWithAuthProfileFailover>[0]["complete"]>(
      async () => {
        if (aborted) {
          controller.abort();
        }
        return failure;
      },
    );
    const warn = vi.fn();

    const result = await completeWithAuthProfileFailover({
      prepared,
      cfg: fixture.cfg,
      agentDir: prepared.selection.agentDir,
      signal: controller.signal,
      assertCurrent: () => {},
      complete,
      warn,
    });

    expect(result).toBe(failure);
    expect(complete.mock.calls.map(([{ auth }]) => auth.profileId)).toEqual(attempted);
    expect(hoisted.markAuthProfileFailureMock.mock.calls.map(([input]) => input.profileId)).toEqual(
      aborted ? [] : attempted,
    );
    expect(hoisted.markAuthProfileSuccessMock).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(bookkeepingFails ? 2 : 0);
  });

  it("rotates past a connection dropped before any response without cooling the profile", async () => {
    const fixture = await acquireProfiles();
    const socketClosed = Object.assign(new Error("other side closed"), {
      name: "SocketError",
      code: "UND_ERR_SOCKET",
    });
    const failure = makeAssistantMessageFixture({ content: [], errorMessage: undefined });
    assignTransportErrorDetails(failure, new TypeError("fetch failed", { cause: socketClosed }));
    await expectBackupReply(fixture, failure);
    expect(failure.diagnostics?.map((entry) => entry.type)).toContain("provider_transport_failure");
    expect(hoisted.markAuthProfileFailureMock).not.toHaveBeenCalled();
    expect(hoisted.markAuthProfileSuccessMock).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ profileId: "openai:p2" }),
    );
  });

  it.each([
    { name: "after provider events", eventsEmitted: true, responseId: undefined },
    { name: "after the response was created", eventsEmitted: false, responseId: "resp_fixture" },
    {
      name: "after a WebSocket leg fell back to SSE",
      eventsEmitted: false,
      responseId: undefined,
      fallbackTransport: "sse",
    },
    { name: "after partial output", eventsEmitted: false, responseId: undefined, partial: true },
  ])(
    "still records a transport timeout $name",
    async ({ eventsEmitted, responseId, fallbackTransport, partial }) => {
      const fixture = await acquireProfiles(true);
      await using prepared = fixture.prepared;
      const failure = makeAssistantMessageFixture({
        content: partial ? [{ type: "text", text: "partial" }] : [],
        errorMessage: "fetch failed",
        responseId,
        diagnostics: [
          {
            type: "provider_transport_failure",
            timestamp: 0,
            details: {
              eventsEmitted,
              phase: eventsEmitted ? "after_message_stream_start" : "before_message_stream_start",
              ...(fallbackTransport ? { fallbackTransport } : {}),
            },
          },
        ],
      });

      await completeWithAuthProfileFailover({
        prepared,
        cfg: fixture.cfg,
        agentDir: prepared.selection.agentDir,
        assertCurrent: () => {},
        complete: async () => failure,
        warn: vi.fn(),
      });

      expect(hoisted.markAuthProfileFailureMock).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ profileId: "openai:p1", reason: "timeout" }),
      );
    },
  );

  it("stops before preparing a backup when authority expires during bookkeeping", async () => {
    const fixture = await acquireProfiles();
    await using prepared = fixture.prepared;
    let current = true;
    hoisted.markAuthProfileFailureMock.mockImplementation(async () => {
      current = false;
    });
    const complete = vi.fn(async () =>
      makeAssistantMessageFixture({ errorMessage: "429: rate limit exceeded", content: [] }),
    );

    await expect(
      completeWithAuthProfileFailover({
        prepared,
        cfg: fixture.cfg,
        agentDir: prepared.selection.agentDir,
        assertCurrent: () => {
          if (!current) {
            throw new Error("Fixture completion authority expired");
          }
        },
        complete,
        warn: vi.fn(),
      }),
    ).rejects.toThrow("Fixture completion authority expired");

    expect(complete).toHaveBeenCalledOnce();
    expect(hoisted.getApiKeyForModelMock).toHaveBeenCalledOnce();
    expect(hoisted.markAuthProfileSuccessMock).not.toHaveBeenCalled();
  });
});
