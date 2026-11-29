import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApiKeyCredential } from "./auth-profiles/credential-fixtures.test-support.js";
import type { AuthProfileCredential } from "./auth-profiles/types.js";
import { testing as cliBackendsTesting } from "./cli-backends.test-support.js";

const mocks = vi.hoisted(() => ({
  order: [] as string[],
  profiles: {} as Record<string, AuthProfileCredential>,
  usageStats: {} as Record<string, { cooldownUntil?: number; cooldownReason?: "rate_limit" }>,
  loads: [] as Array<string | undefined>,
}));
// mock-isolation: profile selection uses fixture credentials without opening runtime auth stores.
vi.mock("./auth-profiles/store-runtime.js", () => ({
  loadAuthProfileStoreForRuntimeAsync: async (
    _agentDir: string,
    options?: { profileId?: string },
  ) => {
    mocks.loads.push(options?.profileId);
    return { version: 1, profiles: mocks.profiles, usageStats: mocks.usageStats };
  },
}));
// mock-isolation: fixture ordering avoids consulting runtime auth profile state.
vi.mock("./auth-profiles/order.js", () => ({
  // Like the real order, cooling profiles go last and the pin leads only when given.
  resolveAuthProfileOrderWithMetadata: (params: { preferredProfile?: string }) => {
    const cooling = (id: string) => (mocks.usageStats[id]?.cooldownUntil ?? 0) > Date.now();
    const ordered = [...mocks.order.filter((id) => !cooling(id)), ...mocks.order.filter(cooling)];
    const pin = params.preferredProfile;
    return {
      profileIds:
        pin && ordered.includes(pin) ? [pin, ...ordered.filter((id) => id !== pin)] : ordered,
      hasExplicitOrder: false,
    };
  },
}));
import { resolveCliExecutionAuthProfileId } from "./cli-execution-auth.js";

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
    agentDir: "/tmp/unused-agent",
    selected: { authProfileId, authProfileIdSource: "user" },
    ...overrides,
  });
}
beforeEach(() => {
  mocks.order = [];
  mocks.profiles = {};
  mocks.usageStats = {};
  mocks.loads = [];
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
    mocks.profiles[id] = credential(owner, type);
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
    mocks.profiles[id] = credential(C, "oauth", Date.now() - 60_000);
    mocks.order.push(id);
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
  mocks.profiles["anthropic:work"] = credential("anthropic", "token");
  await expect(resolve(C, "anthropic", "anthropic:work")).resolves.toBe("anthropic:work");
});
it("loads a selected personal profile without falling back to ambient Claude", async () => {
  const id = "personal:11111111-1111-4111-8111-111111111111:22222222-2222-4222-8222-222222222222";
  mocks.profiles["claude-cli:ambient"] = credential(C);
  mocks.order.push("claude-cli:ambient");
  await expect(
    resolve(C, "anthropic", id, {
      loadAuthProfileStoreForRuntimeAsync: async (_agentDir, options) => ({
        version: 1,
        profiles: {
          ...mocks.profiles,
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
    mocks.profiles["anthropic:default"] = credential("anthropic");
    mocks.order.push("anthropic:default");
    await expect(
      resolve(C, "anthropic", "anthropic:default", { selected }),
    ).resolves.toBeUndefined();
    mocks.profiles["claude-cli:work"] = credential(C);
    mocks.order.push("claude-cli:work");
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

describe("weekly-limited Claude accounts (sc-47081)", () => {
  const exhausted = "anthropic:jarek";
  const next = "anthropic:ryszard";
  const binding = { sessionId: "native-1", authProfileId: exhausted };
  beforeEach(() => {
    mocks.profiles[exhausted] = credential("anthropic", "oauth");
    mocks.profiles[next] = credential("anthropic", "oauth");
    mocks.order.push(exhausted, next);
    mocks.usageStats[exhausted] = {
      cooldownUntil: Date.now() + 4 * 24 * 3_600_000,
      cooldownReason: "rate_limit",
    };
  });

  it("moves a session bound to a cooling account to the next one in order", async () => {
    await expect(
      resolve(C, "anthropic", exhausted, {
        selected: { authProfileId: exhausted, authProfileIdSource: "auto" },
        sessionBinding: binding,
      }),
    ).resolves.toBe(next);
    // The first read is scoped to the bound account; the rotation needs the full store.
    expect(mocks.loads).toEqual([exhausted, undefined]);
  });

  it("drops an automatic pin to a cooling account without a session binding", async () => {
    await expect(
      resolve(C, "anthropic", exhausted, {
        selected: { authProfileId: exhausted, authProfileIdSource: "auto" },
      }),
    ).resolves.toBe(next);
  });

  it("keeps a user-pinned account even while it cools down", async () => {
    await expect(resolve(C, "anthropic", exhausted, { sessionBinding: binding })).resolves.toBe(
      exhausted,
    );
    expect(mocks.loads).toEqual([exhausted]);
  });

  it("keeps the bound account once its cooldown has passed", async () => {
    mocks.usageStats[exhausted] = {
      cooldownUntil: Date.now() - 1_000,
      cooldownReason: "rate_limit",
    };
    await expect(
      resolve(C, "anthropic", exhausted, {
        selected: { authProfileId: exhausted, authProfileIdSource: "auto" },
        sessionBinding: binding,
      }),
    ).resolves.toBe(exhausted);
    expect(mocks.loads).toEqual([exhausted]);
  });
});
