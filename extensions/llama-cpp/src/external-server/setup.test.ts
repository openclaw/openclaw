import type {
  ProviderAuthContext,
  ProviderAuthMethodNonInteractiveContext,
} from "openclaw/plugin-sdk/plugin-entry";
import type { ModelProviderConfig } from "openclaw/plugin-sdk/provider-model-shared";
import { beforeEach, expect, it, vi } from "vitest";
import { LLAMA_CPP_PROVIDER_ID } from "../defaults.js";
import { LLAMA_APP_SERVER } from "./defaults.js";
import { modelConfig, successfulDiscovery } from "./external-server.test-support.js";
import { createLlamaServerAuthMethod } from "./registration.js";
import {
  configureLlamaServerNonInteractive as configure,
  detectLlamaServerSetup as detect,
  prepareLlamaServerSetup as prepare,
  runLlamaServerSetup as run,
  validateLlamaServerNonInteractive as validate,
} from "./setup.js";

const LOCAL_ORIGIN = "http://localhost:8080";
const LOCAL_BASE_URL = "http://localhost:8080/v1";
const MODEL_ID = "qwen/model:Q4_K_M";
const MODEL_REF = "llama-cpp/qwen/model:Q4_K_M";
const PROFILE_ID = "llama-cpp:default";
const TENANT = { "X-Tenant": "one" };
const AUTH_HEADERS = { Authorization: "Bearer configured-header", ...TENANT };
const STALE_AUTH = { auth: "api-key", apiKey: "stale-inline-key" } as const;

const removeProfilesMock = vi.hoisted(() => vi.fn());
const upsertProfileMock = vi.hoisted(() => vi.fn());
const discoverMock = vi.hoisted(() => vi.fn());
const runtimeApiKeyMock = vi.hoisted(() => vi.fn());
vi.mock("./discovery.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./discovery.js")>()),
  discoverLlamaServer: discoverMock,
}));
vi.mock("./auth.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./auth.js")>()),
  resolveLlamaServerRuntimeApiKey: runtimeApiKeyMock,
}));

vi.mock("openclaw/plugin-sdk/provider-auth-api-key", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/provider-auth-api-key")>()),
  upsertAuthProfileWithLockOrThrow: upsertProfileMock,
}));

vi.mock("openclaw/plugin-sdk/provider-auth-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/provider-auth-runtime")>()),
  removeProviderAuthProfilesWithLock: removeProfilesMock,
}));

function runtime() {
  return { log: vi.fn(), error: vi.fn(), exit: vi.fn() as never };
}

function prompterFor(url = LOCAL_ORIGIN, usesApiKey = false, key?: string) {
  const text = vi.fn<ProviderAuthContext["prompter"]["text"]>().mockResolvedValueOnce(url);
  if (key !== undefined) {
    text.mockResolvedValueOnce(key);
  }
  return { text, confirm: vi.fn(async () => usesApiKey) };
}

function expectDiscovery(params: Record<string, unknown>) {
  expect(discoverMock).toHaveBeenCalledWith(expect.objectContaining(params));
}
function expectProfileRemoved(agentDir?: string) {
  expect(removeProfilesMock.mock.lastCall?.[0]).toMatchObject({
    agentDir,
    provider: LLAMA_CPP_PROVIDER_ID,
    profileIds: [PROFILE_ID],
  });
}

function expectAuthUnchanged() {
  expect(removeProfilesMock).not.toHaveBeenCalled();
  expect(upsertProfileMock).not.toHaveBeenCalled();
}

function configuredProvider(result: Awaited<ReturnType<typeof run>>) {
  return result.configPatch?.models?.providers?.[LLAMA_CPP_PROVIDER_ID];
}

function credential(secret: { key: string } | { keyRef: typeof keyRef }) {
  return { type: "api_key" as const, provider: "llama-cpp", ...secret };
}

function authProfileConfig(): NonNullable<ProviderAuthContext["config"]["auth"]> {
  return {
    profiles: { [PROFILE_ID]: { provider: LLAMA_CPP_PROVIDER_ID, mode: "api_key" } },
    order: { [LLAMA_CPP_PROVIDER_ID]: [PROFILE_ID] },
  };
}

function configWithProvider(
  provider: Partial<ModelProviderConfig>,
  withProfile = false,
): ProviderAuthContext["config"] {
  return {
    ...(withProfile ? { auth: authProfileConfig() } : {}),
    models: { providers: { "llama-cpp": { baseUrl: LOCAL_BASE_URL, models: [], ...provider } } },
  };
}

function runSetup(
  prompter: Pick<ProviderAuthContext["prompter"], "text" | "confirm">,
  config: ProviderAuthContext["config"] = {},
  env: ProviderAuthContext["env"] = {},
  secretInputMode?: ProviderAuthContext["secretInputMode"],
) {
  const unexpectedInteraction = (): never => {
    throw new Error("Unexpected setup interaction");
  };
  return run({
    config,
    env,
    secretInputMode,
    prompter: {
      intro: unexpectedInteraction,
      outro: unexpectedInteraction,
      note: unexpectedInteraction,
      select: unexpectedInteraction,
      multiselect: unexpectedInteraction,
      progress: unexpectedInteraction,
      ...prompter,
    },
    runtime: runtime(),
    isRemote: false,
    openUrl: unexpectedInteraction,
    oauth: { createVpsAwareHandlers: unexpectedInteraction },
  });
}

function nonInteractiveContext(
  opts: Record<string, unknown> = {},
): ProviderAuthMethodNonInteractiveContext {
  return {
    authChoice: "llama-cpp-existing-server",
    config: {},
    baseConfig: {},
    opts,
    runtime: runtime(),
    resolveApiKey: vi.fn(async () => null),
    toApiKeyCredential: vi.fn(() => null),
  };
}

const keyRef = { source: "env", provider: "default", id: "LLAMA_SERVER_API_KEY" } as const;
type AuthInput = {
  replacement?: boolean;
  authorization?: boolean;
  opts?: Partial<Record<"llamaServerApiKey" | "customApiKey", string>>;
  secretRef?: boolean;
};
type AuthExpectation = [
  string | undefined,
  Record<string, string> | undefined,
  "upsert" | "preserve" | "remove",
];
const RESOLVED_KEY = "resolved-key";
const authPolicyCases: [string, AuthInput, "flag" | "env" | "profile", AuthExpectation][] = [
  [
    "authored key replaces Authorization",
    {
      authorization: true,
      opts: { llamaServerApiKey: "authored-key" },
    },
    "flag",
    [RESOLVED_KEY, TENANT, "upsert"],
  ],
  [
    "authored SecretRef survives replacement and resolver source change",
    {
      replacement: true,
      opts: { customApiKey: "${LLAMA_SERVER_API_KEY}" },
      secretRef: true,
    },
    "env",
    [RESOLVED_KEY, undefined, "upsert"],
  ],
  ["profile is preserved", {}, "profile", [RESOLVED_KEY, TENANT, "preserve"]],
  [
    "Authorization beats implicit profile",
    { authorization: true },
    "profile",
    [undefined, AUTH_HEADERS, "remove"],
  ],
  ["ambient key is persisted", {}, "env", [RESOLVED_KEY, TENANT, "upsert"]],
  [
    "replacement ignores implicit auth",
    { replacement: true, authorization: true },
    "env",
    [undefined, undefined, "remove"],
  ],
];

beforeEach(() => {
  discoverMock.mockReset().mockResolvedValue(successfulDiscovery());
  runtimeApiKeyMock.mockReset().mockResolvedValue(undefined);
  removeProfilesMock.mockReset().mockResolvedValue({ version: 1, profiles: {} });
  upsertProfileMock.mockReset().mockResolvedValue(undefined);
});

it("does not present a managed localService as an existing-server candidate", async () => {
  const config = configWithProvider({ localService: { command: "/runtime/llama-server" } });
  await expect(detect({ config, env: {} })).resolves.toBeNull();
  await expect(prepare({ config, env: {}, modelRef: "llama-cpp/model" })).resolves.toBeNull();
  expect(discoverMock).not.toHaveBeenCalled();
});

it("prefers a loaded model over an unloaded higher-ranked family", async () => {
  const discovery = successfulDiscovery();
  discovery.models = [
    { id: "meta-llama/Llama-3.3-8B", status: "loaded" as const },
    { id: "google/gemma-4-27b", status: "unloaded" as const },
  ].map(({ id, status }) => ({
    config: modelConfig({ contextTokens: 32768, id, name: id }),
    status,
    failed: false,
  }));
  discoverMock.mockResolvedValue(discovery);
  const result = await detect({ config: {}, env: {} });
  expect(result?.modelRef).toBe("llama-cpp/meta-llama/Llama-3.3-8B");
});

it.each([
  [false, ["meta-llama/Llama-3.3-8B", "google/gemma-4-27b"], "llama-cpp/google/gemma-4-27b"],
  [true, ["google/gemma-4-27b"], null],
] as const)("selects preferred unloaded models unless failed=%s", async (failed, ids, expected) => {
  const discovery = successfulDiscovery();
  discovery.models = ids.map((id) => ({
    config: modelConfig({ contextTokens: 32768, id, name: id }),
    status: "unloaded",
    failed,
  }));
  discoverMock.mockResolvedValue(discovery);
  const result = await detect({ config: {}, env: {} });
  expect(result?.modelRef ?? null).toBe(expected);
  if (failed) {
    const diagnostic =
      "llama-server reported a model load failure at http://localhost:8080. Check the server logs, then retry setup.";
    await expect(runSetup(prompterFor())).rejects.toThrow(diagnostic);
    await expect(validate(nonInteractiveContext())).rejects.toThrow(diagnostic);
    expectAuthUnchanged();
    await expect(validate(nonInteractiveContext({ customModelId: ids[0] }))).resolves.toBe(true);
  }
});

it("prefers configured Authorization over ambient auth during guided detection", async () => {
  runtimeApiKeyMock.mockResolvedValue("ambient-key");
  await detect({
    config: configWithProvider({ headers: { Authorization: "Bearer proxy-key" } }),
    env: {},
  });
  expect(runtimeApiKeyMock).not.toHaveBeenCalled();
  expectDiscovery({
    apiKey: undefined,
    headers: { Authorization: "Bearer proxy-key" },
  });
});

it("skips guided detection when configured auth cannot be resolved", async () => {
  runtimeApiKeyMock.mockRejectedValue(new Error("unresolved SecretRef"));
  await expect(detect({ config: {}, env: {} })).resolves.toBeNull();
  expect(discoverMock).not.toHaveBeenCalled();
});

it("prepares only the exact discovered model", async () => {
  const result = await prepare({ config: {}, env: {}, modelRef: MODEL_REF });
  expect(result).toMatchObject({ profiles: [], defaultModel: MODEL_REF });
  expect(result && configuredProvider(result)).toMatchObject({
    baseUrl: LOCAL_BASE_URL,
    api: "openai-completions",
  });
  await expect(prepare({ config: {}, env: {}, modelRef: "llama-cpp/missing" })).resolves.toBeNull();
});

it("validates the server URL before discovery and accepts a corrected host shorthand", async () => {
  const text: ProviderAuthContext["prompter"]["text"] = vi.fn(async (prompt) => {
    for (const invalid of ["bad url", "ftp://localhost:8080", "http://operator@localhost:8080"]) {
      expect(prompt.validate?.(invalid)).toMatch(/HTTP.*URL/i);
    }
    expect(discoverMock).not.toHaveBeenCalled();
    expect(prompt.validate?.("localhost:8080/v1/")).toBeUndefined();
    return "localhost:8080/v1/";
  });
  const result = await runSetup({ ...prompterFor(), text });
  expect(configuredProvider(result)?.baseUrl).toBe(LOCAL_BASE_URL);
});

it.each([
  [undefined, undefined, "http://127.0.0.1:9931/v1"],
  ["http://gpu-box:8080/v1", "http://gpu-box:8080", "http://gpu-box:8080/v1"],
])(
  "blank input with saved URL %s uses the default or prefilled origin",
  async (saved, initialValue, baseUrl) => {
    const prompter = prompterFor("");
    await runSetup(prompter, saved ? configWithProvider({ baseUrl: saved }) : {});
    expect(prompter.text.mock.calls[0]?.[0]).toMatchObject({
      initialValue,
      placeholder: "http://127.0.0.1:9931",
    });
    expectDiscovery({ baseUrl });
  },
);

it.each([false, true, undefined])(
  "forwards private-network=%s to interactive and non-interactive discovery",
  async (saved) => {
    const config = configWithProvider({
      request: saved === undefined ? {} : { allowPrivateNetwork: saved },
    });
    await runSetup(prompterFor(LOCAL_BASE_URL), config);
    const nonInteractive = nonInteractiveContext({ customBaseUrl: LOCAL_BASE_URL });
    nonInteractive.config = config;
    await validate(nonInteractive);
    expect(discoverMock).toHaveBeenCalledTimes(2);
    for (const [call] of discoverMock.mock.calls) {
      expect(call.allowPrivateNetwork).toBe(saved);
    }
  },
);

it.each([false, true])(
  "isolates credentials when replacing a managed=%s endpoint",
  async (managed) => {
    runtimeApiKeyMock.mockResolvedValue("stored-profile-key");
    const baseUrl = "http://replacement.example:8080/v1";
    const provider = {
      apiKey: "stored-provider-key",
      headers: AUTH_HEADERS,
      ...(managed
        ? {
            baseUrl: "http://127.0.0.1:19432/v1",
            timeoutSeconds: 600,
            params: { modelCacheDir: "/managed/cache" },
            localService: { command: "/runtime/llama-server" },
            models: [
              modelConfig({ id: "managed-model", params: { modelPath: "/managed/model.gguf" } }),
            ],
          }
        : {}),
    };
    const result = await runSetup(prompterFor(baseUrl), configWithProvider(provider, managed), {
      LLAMA_SERVER_API_KEY: "ambient-key",
    });
    expect(runtimeApiKeyMock).not.toHaveBeenCalled();
    expectDiscovery({ baseUrl, apiKey: undefined, headers: undefined });
    const configured = configuredProvider(result);
    expect([configured?.apiKey, configured?.headers]).toEqual([undefined, undefined]);
    if (managed) {
      for (const field of ["localService", "timeoutSeconds", "headers"]) {
        expect(configured).not.toHaveProperty(field);
      }
      expect(configured?.params).toBeUndefined();
      expect(configured?.models).toEqual([]);
      expect(result.defaultModel).toBe(MODEL_REF);
      expect(result.configPatch?.auth).toEqual({
        profiles: { "llama-cpp:default": undefined },
        order: { "llama-cpp": undefined },
      });
      expectProfileRemoved();
    }
  },
);

it.each([
  ["profile", true, TENANT, "stored-profile-key"],
  ["Authorization", false, AUTH_HEADERS, undefined],
] as const)("preserves unchanged endpoint %s auth", async (_name, useProfile, headers, apiKey) => {
  runtimeApiKeyMock.mockResolvedValue("stored-profile-key");
  const result = await runSetup(
    prompterFor(LOCAL_ORIGIN, useProfile),
    configWithProvider({ headers }, useProfile),
    { LLAMA_SERVER_API_KEY: "ambient-key" },
  );
  expectDiscovery({ apiKey, headers });
  expect(configuredProvider(result)?.headers).toEqual(headers);
  expect(result.profiles).toEqual([]);
  if (useProfile) {
    expect(runtimeApiKeyMock).toHaveBeenCalledWith(
      expect.objectContaining({ profileId: PROFILE_ID }),
    );
    expectAuthUnchanged();
  } else {
    expect(runtimeApiKeyMock).not.toHaveBeenCalled();
    expectProfileRemoved();
  }
});

it.each([false, true])(
  "prompts for and persists a key with replacement=%s",
  async (replacement) => {
    const url = replacement ? "http://replacement.example:8080" : LOCAL_ORIGIN;
    const key = "new-secret-key";
    const config = configWithProvider(
      {
        ...STALE_AUTH,
        headers: replacement ? AUTH_HEADERS : { authorization: "Bearer stale-key", ...TENANT },
      },
      replacement,
    );
    const env = replacement ? { LLAMA_SERVER_API_KEY: "old-endpoint-key" } : {};
    const result = await runSetup(prompterFor(url, true, key), config, env, "plaintext");
    expectDiscovery({ baseUrl: url + "/v1", apiKey: key });
    expect(result.profiles).toEqual([{ profileId: PROFILE_ID, credential: credential({ key }) }]);
    if (!replacement) {
      const provider = configuredProvider(result);
      expect(provider).toMatchObject({ auth: undefined, apiKey: undefined, headers: TENANT });
    }
  },
);

it.each(authPolicyCases)(
  "%s",
  async (_name, testCase, source, [expectedApiKey, expectedHeaders, action]) => {
    const origin = testCase.replacement ? "http://replacement.example:8080" : LOCAL_ORIGIN;
    discoverMock.mockResolvedValue(successfulDiscovery(origin));
    const ctx = nonInteractiveContext({
      customBaseUrl: `${origin}/v1`,
      ...testCase.opts,
    });
    ctx.agentDir = "/test/agent";
    ctx.config = configWithProvider(
      {
        ...(action === "preserve" ? {} : STALE_AUTH),
        headers: testCase.authorization ? AUTH_HEADERS : TENANT,
      },
      true,
    );
    ctx.resolveApiKey = vi.fn(async () => ({
      key: RESOLVED_KEY,
      source,
      ...(testCase.secretRef ? { envVarName: keyRef.id } : {}),
    }));
    ctx.toApiKeyCredential = vi.fn(({ resolved }) =>
      credential(testCase.secretRef ? { keyRef } : { key: resolved.key }),
    );
    const configured = await configure(ctx);
    const provider = configured?.models?.providers?.[LLAMA_CPP_PROVIDER_ID];
    expectDiscovery({ apiKey: expectedApiKey, headers: expectedHeaders });
    expect(provider?.headers).toEqual(expectedHeaders);
    if (action !== "preserve") {
      expect(provider).toMatchObject({
        auth: action === "remove" && !expectedHeaders ? "none" : undefined,
        apiKey: undefined,
      });
    }
    if (action === "upsert") {
      expect(upsertProfileMock.mock.lastCall?.[0]).toMatchObject({
        profileId: PROFILE_ID,
        agentDir: "/test/agent",
        credential: testCase.secretRef ? { keyRef } : { key: RESOLVED_KEY },
      });
      expect(removeProfilesMock).not.toHaveBeenCalled();
    } else if (action === "preserve") {
      expectAuthUnchanged();
      expect(configured?.auth).toEqual(ctx.config.auth);
    } else {
      expect(upsertProfileMock).not.toHaveBeenCalled();
      expectProfileRemoved("/test/agent");
      expect(configured?.auth).toEqual({ profiles: {} });
    }
  },
);

it.each([
  [
    "llama-server unreachable",
    undefined,
    { kind: "unreachable", error: new Error("connect ECONNREFUSED") },
    "llama-server could not be reached at http://localhost:8080. " +
      "Start llama-server or check the URL, then retry setup.",
  ],
  [
    "llama-server http-error",
    undefined,
    { kind: "http-error", status: 503, path: "/health" },
    "llama-server returned HTTP 503 for /health at http://localhost:8080.",
  ],
  [
    "llama-server invalid-response",
    undefined,
    { kind: "invalid-response", path: "/v1/models" },
    "llama-server returned an invalid response from /v1/models at http://localhost:8080.",
  ],
  [
    "Llama app unreachable",
    LLAMA_APP_SERVER,
    { kind: "unreachable", error: new Error("connect ECONNREFUSED") },
    "Llama could not be reached at http://localhost:8080. " +
      "Make sure Llama is open and the server address is correct.",
  ],
  [
    "Llama app http-error",
    LLAMA_APP_SERVER,
    { kind: "http-error", status: 503, path: "/health" },
    "Llama returned HTTP 503 for /health at http://localhost:8080. " +
      "Wait for Llama to be ready, then try again.",
  ],
  [
    "Llama app invalid-response",
    LLAMA_APP_SERVER,
    { kind: "invalid-response", path: "/v1/models" },
    "Llama returned an invalid response from /v1/models at http://localhost:8080. " +
      "Check the Llama server address and try again.",
  ],
] as const)("reports %s without changing auth", async (_name, server, failure, expected) => {
  discoverMock.mockResolvedValue({ ...failure, endpoint: successfulDiscovery().endpoint });
  const ctx = nonInteractiveContext({ customBaseUrl: LOCAL_BASE_URL });
  ctx.authChoice = server?.id ?? ctx.authChoice;
  await expect(configure(ctx, server)).rejects.toHaveProperty("message", expected);
  expect(ctx.runtime.error).not.toHaveBeenCalled();
  expect(ctx.runtime.exit).not.toHaveBeenCalled();
  expectAuthUnchanged();
});

it.each([undefined, LLAMA_APP_SERVER])(
  "saves an explicit keyless connection with a live catalog",
  async (server) => {
    const ctx = nonInteractiveContext();
    const result = await configure(ctx, server);
    expect(result?.models?.providers?.[server?.id ?? LLAMA_CPP_PROVIDER_ID]).toMatchObject({
      auth: "none",
      models: [],
    });
  },
);

it("rejects a requested model absent from discovery", async () => {
  const ctx = nonInteractiveContext({ customModelId: "missing" });
  await expect(validate(ctx)).rejects.toThrow(
    "llama-server model missing was not found. Available models: qwen/model:Q4_K_M",
  );
  expect(ctx.runtime.exit).not.toHaveBeenCalled();
});

it.each(["merge", "replace"] as const)(
  "saves connection only except explicit %s catalog ownership",
  async (mode) => {
    const authored = modelConfig({ name: "My model", contextWindow: 16384 });
    const config = {
      models: { mode, providers: { "llama-cpp": { baseUrl: LOCAL_BASE_URL, models: [authored] } } },
    };
    const extra = modelConfig({ id: "discovered/extra", name: "Live extra" });
    const discovery = successfulDiscovery();
    discovery.models.push({ config: extra, status: "loaded", failed: false });
    discoverMock.mockResolvedValue(discovery);
    const prepared = await prepare({ config, env: {}, modelRef: MODEL_REF });
    expect(prepared && configuredProvider(prepared)?.models).toEqual(
      mode === "replace" ? [authored, extra] : [authored],
    );
    expect(config.models.providers["llama-cpp"].models).toEqual([authored]);
    const fresh = await prepare({ config: {}, env: {}, modelRef: MODEL_REF });
    expect(fresh && configuredProvider(fresh)?.models).toEqual([]);
  },
);

it("does not save discovered reasoning efforts in replace mode", async () => {
  const discovery = successfulDiscovery();
  const compat = { supportsTools: true, supportsReasoningEffort: true };
  discovery.models[0]!.config.compat = { ...compat, supportedReasoningEfforts: ["low", "high"] };
  const authored = modelConfig({
    id: "authored",
    compat: { supportedReasoningEfforts: ["medium"] },
  });
  discoverMock.mockResolvedValue(discovery);
  const config = {
    models: {
      mode: "replace" as const,
      providers: { "llama-cpp": { baseUrl: LOCAL_BASE_URL, models: [authored] } },
    },
  };
  const guided = await prepare({ config, env: {}, modelRef: MODEL_REF });
  const ctx = nonInteractiveContext({ customModelId: MODEL_ID });
  ctx.config = config;
  const scripted = await configure(ctx);
  for (const saved of [
    guided && configuredProvider(guided),
    scripted?.models?.providers?.["llama-cpp"],
  ]) {
    expect(saved?.models?.map((model) => model.compat)).toEqual([authored.compat, compat]);
  }
  expect(discovery.models[0]?.config.compat?.supportedReasoningEfforts).toEqual(["low", "high"]);
});

it.each([undefined, LLAMA_APP_SERVER])(
  "seeds only writable chat rows and the explicit weak match for %j",
  async (server) => {
    const discovery = successfulDiscovery();
    const manual = modelConfig({ id: "text-embedding-custom" });
    discovery.models.push(
      {
        config: modelConfig({ id: "embed", inference: { chat: false } }),
        status: "loaded",
        failed: false,
      },
      {
        config: { ...manual, inference: { chat: true, chatEvidence: "unlikely" } },
        status: "loaded",
        failed: false,
      },
    );
    discoverMock.mockResolvedValue(discovery);
    const id = server?.id ?? LLAMA_CPP_PROVIDER_ID;
    const config = { models: { mode: "replace" as const } };
    const guided = await prepare({ config, env: {}, modelRef: `${id}/${MODEL_ID}` }, server);
    expect(guided?.configPatch?.models?.providers?.[id]?.models).toStrictEqual([
      discovery.models[0]?.config,
    ]);
    const ctx = nonInteractiveContext({ customModelId: manual.id });
    ctx.config = config;
    const cli = await configure(ctx, server);
    expect(cli?.models?.providers?.[id]?.models).toStrictEqual([
      discovery.models[0]?.config,
      manual,
    ]);
    expect(discovery.models.at(-1)?.config.inference?.chatEvidence).toBe("unlikely");
  },
);

it("detects and rechecks Llama without changing installed llama.cpp or its primary model", async () => {
  const method = createLlamaServerAuthMethod(LLAMA_APP_SERVER);
  const guided = method.appGuidedSetup;
  if (!guided) {
    throw new Error("Missing guided Llama setup");
  }
  discoverMock.mockResolvedValue(successfulDiscovery("http://127.0.0.1:9931"));
  const config: ProviderAuthContext["config"] = {
    agents: { defaults: { model: { primary: "llama-cpp/installed" } } },
    models: {
      providers: {
        "llama-cpp": {
          baseUrl: LOCAL_BASE_URL,
          models: [],
          localService: { command: "/managed/llama-server" },
        },
      },
    },
  };
  const before = JSON.stringify(config);
  const detected = await guided.detect({ config, env: {} });
  expect(detected?.modelRef).toBe("llama-app/" + MODEL_ID);
  const prepared = await guided.prepare({ config, env: {}, modelRef: "llama-app/" + MODEL_ID });
  expect(prepared?.configPatch?.models?.providers?.["llama-app"]).toMatchObject({
    auth: "none",
    baseUrl: "http://127.0.0.1:9931/v1",
    models: [],
  });
  expect(prepared?.configPatch?.models?.providers?.["llama-cpp"]).toBeUndefined();
  expect(prepared?.configPatch?.agents).toBeUndefined();
  expect(JSON.stringify(config)).toBe(before);
  await expect(
    guided.prepare({ config, env: {}, modelRef: "llama-app/missing" }),
  ).resolves.toBeNull();
  expect(discoverMock).toHaveBeenCalledTimes(3);
  expectDiscovery({
    server: LLAMA_APP_SERVER,
    requireAppListener: true,
    baseUrl: "http://127.0.0.1:9931",
    useRuntimeDefaults: false,
  });
  expectAuthUnchanged();
});

function appSetupContext() {
  const unexpected = (): never => {
    throw new Error("Unexpected setup interaction");
  };
  const prompter = {
    ...prompterFor(""),
    note: vi.fn(),
    intro: unexpected,
    outro: unexpected,
    select: vi.fn(),
    multiselect: unexpected,
    progress: unexpected,
  };
  const ctx: ProviderAuthContext = {
    config: {},
    env: {},
    runtime: runtime(),
    isRemote: true,
    prompter,
    openUrl: unexpected,
    oauth: { createVpsAwareHandlers: unexpected },
  };
  return { ctx, prompter };
}

const idleApp = {
  ...successfulDiscovery(LLAMA_APP_SERVER.defaultOrigin),
  models: [],
  readyApp: true,
};

it("keeps Llama setup open until a chat model is installed and confirmed", async () => {
  const { ctx, prompter } = appSetupContext();
  const method = createLlamaServerAuthMethod(LLAMA_APP_SERVER);
  const installed = successfulDiscovery(LLAMA_APP_SERVER.defaultOrigin, { name: "Qwen 3" });
  installed.models[0]!.status = "unloaded";
  discoverMock
    .mockResolvedValueOnce({ ...idleApp, readyApp: false })
    .mockResolvedValueOnce(idleApp)
    .mockResolvedValueOnce(idleApp)
    .mockResolvedValueOnce({ ...installed, readyApp: true });
  prompter.select
    .mockResolvedValueOnce("retry")
    .mockResolvedValueOnce("retry")
    .mockResolvedValueOnce("use");
  const result = await method.run(ctx);
  expect(prompter.text).toHaveBeenCalledTimes(1);
  expect(prompter.note).not.toHaveBeenCalledWith(
    expect.stringContaining("Get Llama"),
    expect.anything(),
  );
  expect(prompter.select).toHaveBeenCalledTimes(3);
  expect(prompter.select.mock.calls[0]?.[0]).toMatchObject({
    message: expect.stringContaining("Gateway"),
    options: [
      { value: "retry", label: "Check for models" },
      { value: "cancel", label: "Cancel" },
    ],
    initialValue: "retry",
  });
  expect(prompter.confirm).toHaveBeenCalledTimes(1);
  expect(prompter.select).toHaveBeenLastCalledWith({
    message: expect.stringContaining(MODEL_ID),
    options: [
      { value: "use", label: "Use Qwen 3" },
      { value: "cancel", label: "Cancel" },
    ],
    initialValue: "cancel",
  });
  expect(discoverMock.mock.calls.slice(1).map(([input]) => input.requireAppListener)).toEqual([
    true,
    true,
    true,
  ]);
  expect(result.defaultModel).toBe("llama-app/" + MODEL_ID);
  expect(result.configPatch?.models?.providers?.["llama-app"]?.models).toEqual([]);
  expect(ctx.config).toEqual({});
});

it.each([
  ["cancel", undefined],
  ["use", undefined],
  ["retry", "cancel"],
  ["retry", undefined],
  ["retry", true],
  ["retry", "retry"],
] as const)(
  "leaves Llama credentials alone on %s / %s without model consent",
  async (answer, consent) => {
    const { ctx, prompter } = appSetupContext();
    discoverMock
      .mockResolvedValueOnce(idleApp)
      .mockResolvedValueOnce(idleApp)
      .mockResolvedValueOnce({ ...successfulDiscovery(), readyApp: true });
    prompter.select.mockResolvedValueOnce(answer).mockResolvedValueOnce(consent);
    await expect(createLlamaServerAuthMethod(LLAMA_APP_SERVER).run(ctx)).rejects.toMatchObject({
      name: "WizardCancelledError",
    });
    expect(discoverMock).toHaveBeenCalledTimes(answer === "retry" ? 3 : 2);
    expectAuthUnchanged();
    expect(ctx.config).toEqual({});
  },
);

it.each([
  [{ ...idleApp, download: "incomplete" }, "incomplete"],
  [
    { ...successfulDiscovery(undefined, { inference: { chat: false } }), readyApp: true },
    "None of the available models",
  ],
  [{ ...idleApp, readyApp: false, appLoading: true }, "starting"],
  [{ ...idleApp, models: [{ ...successfulDiscovery().models[0], failed: true }] }, "couldn't load"],
  [{ kind: "unreachable", endpoint: idleApp.endpoint }, "lost its connection"],
] as const)("allows a fresh check after %j without restarting setup", async (interrupted, hint) => {
  const { ctx, prompter } = appSetupContext();
  discoverMock
    .mockResolvedValueOnce(idleApp)
    .mockResolvedValueOnce(idleApp)
    .mockResolvedValueOnce(interrupted)
    .mockResolvedValueOnce({ ...successfulDiscovery(), readyApp: true });
  prompter.select
    .mockResolvedValueOnce("retry")
    .mockResolvedValueOnce("retry")
    .mockResolvedValueOnce("use");
  const result = await run(ctx, LLAMA_APP_SERVER);
  expect(prompter.select.mock.calls[1]?.[0].message).toContain(hint);
  expect(prompter.select.mock.calls[2]?.[0].options[0].label).toBe(`Use ${MODEL_ID}`);
  expect(result.defaultModel).toBe(`llama-app/${MODEL_ID}`);
  expect(prompter.text).toHaveBeenCalledTimes(1);
});

it.each([
  [{ kind: "http-error", status: 401, path: "/models" }, "API key"],
  [{ kind: "http-error", status: 403, path: "/health" }, "API key"],
  [{ kind: "invalid-response", path: "/models" }, "server address"],
] as const)(
  "reports %j instead of offering a download on a failed check",
  async (failure, hint) => {
    const { ctx, prompter } = appSetupContext();
    discoverMock
      .mockResolvedValueOnce(idleApp)
      .mockResolvedValueOnce(idleApp)
      .mockResolvedValueOnce({ ...failure, endpoint: idleApp.endpoint });
    prompter.select.mockResolvedValueOnce("retry");
    const setup = run(ctx, LLAMA_APP_SERVER);
    await expect(setup).rejects.toThrow(hint);
    if (failure.kind === "http-error") {
      await expect(setup).rejects.toMatchObject({ reason: "grant_rejected" });
    } else {
      await expect(setup).rejects.not.toHaveProperty("reason");
    }
    expect(prompter.select).toHaveBeenCalledTimes(1);
    expectAuthUnchanged();
  },
);

it("reports an initial access failure without prompting for a model or changing auth", async () => {
  const { ctx, prompter } = appSetupContext();
  discoverMock.mockResolvedValueOnce({
    kind: "http-error",
    status: 401,
    path: "/models",
    endpoint: idleApp.endpoint,
  });
  await expect(run(ctx, LLAMA_APP_SERVER)).rejects.toMatchObject({
    reason: "grant_rejected",
    message: expect.stringContaining("API key"),
  });
  expect(prompter.select).not.toHaveBeenCalled();
  expectAuthUnchanged();
});

it("does not infer an installed app from an empty compatible server", async () => {
  const { ctx, prompter } = appSetupContext();
  discoverMock.mockResolvedValue({ ...idleApp, readyApp: false });
  await expect(createLlamaServerAuthMethod(LLAMA_APP_SERVER).run(ctx)).rejects.toThrow(
    "No Llama server text models",
  );
  expect(prompter.select).not.toHaveBeenCalled();
  expectAuthUnchanged();
});

it("cancels the Llama connection prompt without discovery or credential mutation", async () => {
  const method = createLlamaServerAuthMethod(LLAMA_APP_SERVER);
  const abort = new Error("Cancelled");
  abort.name = "AbortError";
  const unexpected = (): never => {
    throw new Error("Unexpected setup interaction");
  };
  const config = {};
  await expect(
    method.run({
      config,
      env: {},
      runtime: runtime(),
      isRemote: false,
      prompter: {
        ...prompterFor(""),
        text: vi.fn(async () => {
          throw abort;
        }),
        note: vi.fn(),
        intro: unexpected,
        outro: unexpected,
        select: unexpected,
        multiselect: unexpected,
        progress: unexpected,
      },
      openUrl: unexpected,
      oauth: { createVpsAwareHandlers: unexpected },
    }),
  ).rejects.toMatchObject({ name: "AbortError" });
  expect(config).toEqual({});
  expect(discoverMock).not.toHaveBeenCalled();
  expectAuthUnchanged();
});
