import { afterEach, beforeEach, expect, it } from "vitest";
import type { CliSessionBinding } from "../config/sessions/types.js";
import { createApiKeyCredential } from "./auth-profiles/credential-fixtures.test-support.js";
import type {
  AuthProfileCredential,
  AuthProfileStore,
  ProfileUsageStats,
} from "./auth-profiles/types.js";
import { testing as cliBackendsTesting } from "./cli-backends.test-support.js";
import { resolveCliExecutionAuthProfileId } from "./cli-execution-auth.js";

let store: AuthProfileStore;

const C = "claude-cli";
const G = "google-gemini-cli";
const claude = {
  id: C,
  modelProvider: "anthropic",
  pluginId: "anthropic",
  config: { command: "claude" },
};
function credential(
  provider: string,
  type: "api_key" | "token" | "oauth" = "api_key",
  expires = Date.now() + 60_000,
): AuthProfileCredential {
  if (type === "api_key") {
    return createApiKeyCredential(provider, "test-key");
  }
  if (type === "token") {
    return { type, provider, token: "test-token" };
  }
  return { type, provider, access: "test-access", refresh: "test-refresh", expires };
}
function resolve(
  cliExecutionProvider: string,
  authProfileProvider: string,
  authProfileId: string,
  overrides: Partial<Parameters<typeof resolveCliExecutionAuthProfileId>[0]> = {},
) {
  return resolveCliExecutionAuthProfileId({
    cliExecutionProvider,
    authProfileProvider,
    config: {},
    agentDir: "unused-agent",
    loadAuthProfileStoreForRuntimeAsync: async () => store,
    selected: { authProfileId, authProfileIdSource: "user" },
    ...overrides,
  });
}
beforeEach(() => {
  store = { version: 1, profiles: {} };
  cliBackendsTesting.setDepsForTest({
    resolveRuntimeCliBackends: () => [
      claude,
      { id: G, modelProvider: "google", pluginId: G, config: { command: "gemini" } },
    ],
    resolvePluginSetupCliBackend: () => undefined,
  });
});
afterEach(() => cliBackendsTesting.resetDepsForTest());

it.each([
  [C, C, C, "oauth", C, true],
  [G, G, G, "oauth", G, true],
  [G, "google", G, "oauth", G, true],
  [C, "anthropic", "anthropic", "api_key", "anthropic", true],
  [C, "anthropic", "anthropic", "token", "anthropic", true],
  [C, "anthropic", "anthropic", "oauth", "anthropic", true],
  [C, "openai", "openai", "api_key", "openai", false],
  [G, "openai", "openai", "api_key", "openai", false],
  [G, G, "openai", "api_key", G, false],
  [G, "google", "google", "api_key", "google", true],
  [G, "google", "google", "oauth", "google", false],
] satisfies Array<[string, string, string, "api_key" | "token" | "oauth", string, boolean]>)(
  "%s selection %s with %s %s in %s profile: accepted=%s",
  async (cli, provider, owner, type, prefix, accepted) => {
    const id = prefix + ":work";
    store.profiles[id] = credential(owner, type);
    const pending = resolve(cli, provider, id);
    if (accepted) {
      await expect(pending).resolves.toBe(id);
    } else {
      await expect(pending).rejects.toThrow('cannot use auth profile "' + id + '"');
    }
  },
);
it.each(["auto", "user"] as const)(
  "ignores retired native Claude credentials selected by %s",
  async (authProfileIdSource) => {
    const id = "anthropic:claude-cli";
    store.profiles[id] = credential(C, "oauth", Date.now() - 60_000);
    await expect(
      resolve(C, C, id, { selected: { authProfileId: id, authProfileIdSource } }),
    ).resolves.toBeUndefined();
  },
);
it("resolves canonical Anthropic credentials through the setup registry", async () => {
  cliBackendsTesting.setDepsForTest({
    resolveRuntimeCliBackends: () => [],
    resolvePluginSetupCliBackend: ({ backend }) =>
      backend === C ? { pluginId: "anthropic", backend: claude } : undefined,
  });
  store.profiles["anthropic:work"] = credential("anthropic", "token");
  await expect(resolve(C, "anthropic", "anthropic:work")).resolves.toBe("anthropic:work");
});
it("loads a selected personal profile without falling back to ambient Claude", async () => {
  const id = "personal:11111111-1111-4111-8111-111111111111:22222222-2222-4222-8222-222222222222";
  store.profiles["claude-cli:ambient"] = credential(C);
  await expect(
    resolve(C, "anthropic", id, {
      loadAuthProfileStoreForRuntimeAsync: async (_agentDir, options) => ({
        version: 1,
        profiles: {
          ...store.profiles,
          ...(options?.profileId === id ? { [id]: credential("anthropic", "token") } : {}),
        },
      }),
    }),
  ).resolves.toBe(id);
});
it.each(["absent", "auto"] as const)(
  "auto-selects only CLI-owned Claude credentials: %s",
  async (selection) => {
    const selected =
      selection === "auto"
        ? { authProfileId: "anthropic:default", authProfileIdSource: "auto" as const }
        : undefined;
    store.profiles["anthropic:default"] = credential("anthropic");
    await expect(
      resolve(C, "anthropic", "anthropic:default", { selected }),
    ).resolves.toBeUndefined();
    store.profiles["claude-cli:work"] = credential(C);
    await expect(resolve(C, "anthropic", "anthropic:default", { selected })).resolves.toBe(
      "claude-cli:work",
    );
  },
);
it("rejects a missing explicit profile instead of changing identities", async () => {
  await expect(resolve(G, G, G + ":missing")).rejects.toThrow(
    'No credentials found for profile "' + G + ':missing"',
  );
});
it.each([
  ["native binding", { sessionId: "native-cli-session" }, undefined, undefined],
  ["native binding ignores auto", { sessionId: "native-cli-session" }, "auto", undefined],
  [
    "stored binding continues",
    { sessionId: "token-cli-session", authProfileId: "claude-cli:work" },
    undefined,
    "claude-cli:work",
  ],
  [
    "explicit pick wins over native",
    { sessionId: "native-cli-session" },
    "user",
    "claude-cli:work",
  ],
] satisfies Array<[string, CliSessionBinding, "auto" | "user" | undefined, string | undefined]>)(
  "session binding: %s",
  async (_name, sessionBinding, source, expected) => {
    store.profiles["claude-cli:other"] = credential(C, "token");
    store.profiles["claude-cli:work"] = credential(C, "token");
    await expect(
      resolve(C, "anthropic", "claude-cli:work", {
        config: { auth: { order: { [C]: ["claude-cli:other", "claude-cli:work"] } } },
        sessionBinding,
        selected: source
          ? { authProfileId: "claude-cli:work", authProfileIdSource: source }
          : undefined,
      }),
    ).resolves.toBe(expected);
  },
);

const first = "anthropic:first";
const next = "anthropic:next";
const model = "claude-sonnet-4-6";
const other = "claude-opus-4-7";

function boundAccount(
  usage: ProfileUsageStats,
  options: {
    replacement?: ProfileUsageStats;
    order?: string[];
    source?: "auto" | "user";
    binding?: Partial<CliSessionBinding>;
  } = {},
) {
  store.profiles[first] = credential("anthropic", "token");
  store.profiles[next] = credential("anthropic", "token");
  store.usageStats = { [first]: usage, [next]: options.replacement ?? {} };
  return resolve(C, "anthropic", first, {
    forModel: model,
    config: { auth: { order: { anthropic: options.order ?? [first, next] } } },
    selected: options.source
      ? { authProfileId: first, authProfileIdSource: options.source }
      : undefined,
    sessionBinding: { sessionId: "existing", authProfileId: first, ...options.binding },
  });
}

function limit(): ProfileUsageStats {
  return { cooldownUntil: Date.now() + 60_000, cooldownReason: "rate_limit", cooldownModel: model };
}

it("moves a rate-limited automatic binding only for the affected model", async () => {
  const differentModel = { ...limit(), cooldownModel: other };
  await expect(boundAccount(differentModel)).resolves.toBe(first);
  await expect(
    boundAccount(limit(), { source: "auto", replacement: differentModel }),
  ).resolves.toBe(next);
  await expect(boundAccount({ ...limit(), cooldownModel: undefined })).resolves.toBe(next);
});

it("uses the requested model's window when multiple models are cooling", async () => {
  const usage: ProfileUsageStats = {
    ...limit(),
    cooldownModel: other,
    cooldownReason: "timeout",
    otherModelCooldowns: [{ model, at: Date.now() + 60_000, reason: "rate_limit" }],
  };
  await expect(boundAccount(usage)).resolves.toBe(next);
  await expect(boundAccount(limit(), { replacement: usage })).resolves.toBe(first);
});

it("retains the original binding without an eligible replacement", async () => {
  await expect(boundAccount(limit(), { order: [] })).resolves.toBe(first);
  await expect(boundAccount(limit(), { replacement: limit() })).resolves.toBe(first);
  await expect(boundAccount(limit(), { order: [first] })).resolves.toBe(first);
});

it("keeps pinned and native continuation accounts despite a rate limit", async () => {
  await expect(boundAccount(limit(), { source: "user" })).resolves.toBe(first);
  await expect(boundAccount(limit(), { binding: { forceReuse: true } })).resolves.toBe(first);
  await expect(boundAccount(limit(), { binding: { forkNextResume: true } })).resolves.toBe(first);
});

it("keeps healthy, expired, disabled and blocked accounts", async () => {
  const until = Date.now() + 60_000;
  await expect(boundAccount({})).resolves.toBe(first);
  await expect(boundAccount({ ...limit(), cooldownUntil: Date.now() - 1 })).resolves.toBe(first);
  await expect(boundAccount({ ...limit(), disabledUntil: until })).resolves.toBe(first);
  await expect(boundAccount({ ...limit(), blockedUntil: until })).resolves.toBe(first);
  await expect(boundAccount({ ...limit(), cooldownReason: "billing" })).resolves.toBe(first);
});
