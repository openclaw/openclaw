import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanupTempDirs } from "../../test/helpers/temp-dir.js";
import { createPluginSecretProviderFixture } from "./plugin-secret-provider.test-support.js";

const mocks = vi.hoisted(() => ({
  select: vi.fn(),
  text: vi.fn(),
  confirm: vi.fn(),
  io: vi.fn(),
  auth: vi.fn(),
  plugins: vi.fn(),
  apply: vi.fn(),
}));
const tempDirs: string[] = [];
afterEach(() => cleanupTempDirs(tempDirs));

vi.mock("@clack/prompts", () => ({
  confirm: mocks.confirm,
  select: mocks.select,
  text: mocks.text,
  log: { warn: vi.fn() },
}));

// mock-isolation: Interactive configuration reads a synthetic snapshot, never the operator's config.
vi.mock("./config-io.js", () => ({ createSecretsConfigIO: mocks.io }));
// mock-isolation: Providers-only cases must not read real persisted auth profiles.
vi.mock("../agents/auth-profiles/persisted.js", () => ({
  loadPersistedAuthProfileStore: mocks.auth,
}));

// mock-isolation: Preset discovery uses only the fixture manifest registry.
vi.mock("../plugins/manifest-registry.js", () => ({
  loadPluginManifestRegistryCore: mocks.plugins,
}));

// mock-isolation: Plan construction records apply options without writing config or executing providers.
vi.mock("./apply.js", () => ({ runSecretsApply: mocks.apply }));

const { runSecretsConfigureInteractive } = await import("./configure.js");

beforeEach(() => {
  Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
  for (const mock of Object.values(mocks)) {
    mock.mockReset();
  }
  mocks.io.mockReturnValue({
    readConfigFileSnapshotForWrite: async () => ({
      snapshot: { valid: true, config: {}, resolved: {} },
    }),
  });
  mocks.plugins.mockReturnValue({ diagnostics: [], plugins: [] });
  mocks.apply.mockResolvedValue({});
});

it("does not load auth-profiles when running providers-only", async () => {
  mocks.select.mockResolvedValue("continue");
  await expect(runSecretsConfigureInteractive({ providersOnly: true })).rejects.toThrow(
    "No secrets changes were selected.",
  );
});

it.each(["", "ops 中文"])(
  "rejects --agent %j instead of configuring another agent's credentials",
  async (agentId) => {
    mocks.io.mockReturnValue({
      readConfigFileSnapshotForWrite: async () => ({
        snapshot: { valid: true, config: { agents: { entries: { ops: {} } } }, resolved: {} },
      }),
    });
    await expect(
      runSecretsConfigureInteractive({ skipProviderSetup: true, agentId }),
    ).rejects.toThrow(`Unknown agent id "${agentId}". Known agents: ops.`);
    expect(mocks.auth).not.toHaveBeenCalled();
  },
);

it("adds a plugin preset provider through providers-only configure", async () => {
  const { rootDir, manifestRegistry } = createPluginSecretProviderFixture();
  tempDirs.push(rootDir);
  mocks.select.mockResolvedValueOnce("preset");
  mocks.select.mockImplementationOnce(({ options }) => options[0].value);
  mocks.select.mockResolvedValueOnce("continue");
  mocks.plugins.mockReturnValue(manifestRegistry);

  const vault = {
    source: "exec",
    pluginIntegration: { pluginId: "vault-secrets", integrationId: "vault" },
  };
  const result = await runSecretsConfigureInteractive({ providersOnly: true });
  expect([result.plan.targets, result.plan.providerUpserts?.vault]).toEqual([[], vault]);
  expect(mocks.apply).toHaveBeenCalledWith(
    expect.objectContaining({ write: false, allowExec: false }),
  );
  expect(mocks.auth).not.toHaveBeenCalled();
});

function selectField(path: string) {
  mocks.select.mockImplementationOnce(
    ({ options }) =>
      options.find(({ value }: { value: { path?: string } }) => value.path === path).value,
  );
}

it.each([
  { provider: "mistral", offered: true },
  { provider: "mistral", offered: true, recreateAs: "Mistral" },
  { provider: "mistral", offered: true, pending: true, modelKey: "Mistral" },
  {
    provider: "acme.chat",
    offered: true,
    pending: true,
    modelKey: "acme.chat",
    modelPath: 'models.providers["acme.chat"].apiKey',
  },
  { provider: "other", offered: false },
  { provider: "mistral", auth: "oauth", offered: false },
  { provider: "mistral", literal: true, offered: false },
])(
  "offers a matching Models reference only for API keys: %o",
  async ({
    provider,
    auth = "api-key",
    literal,
    recreateAs,
    offered,
    pending,
    modelKey = "mistral",
    modelPath = `models.providers.${modelKey}.apiKey`,
  }) => {
    const ref = { source: "env", provider: "default", id: "TEST_MODEL_KEY" };
    const providers = { [modelKey]: { auth, apiKey: literal ? "literal" : ref } };
    if (recreateAs) {
      providers[recreateAs] = { auth, apiKey: { ...ref, id: "OTHER_MODEL_KEY" } };
      mocks.select
        .mockResolvedValueOnce("__create_auth_profile__")
        .mockResolvedValueOnce("api_key");
      mocks.text.mockResolvedValueOnce("work").mockResolvedValueOnce(recreateAs);
    }
    const config = { models: { providers } };
    mocks.io.mockReturnValue({
      readConfigFileSnapshotForWrite: async () => ({
        snapshot: { valid: true, config, resolved: config },
      }),
    });
    mocks.auth.mockReturnValue({
      version: 1,
      profiles: { work: { type: "api_key", provider, key: "old" } },
    });
    const next = { ...ref, id: "TEST_NEW_KEY" };
    if (pending) {
      selectField(modelPath);
      mocks.select.mockResolvedValueOnce("env");
      mocks.text.mockResolvedValueOnce(next.provider).mockResolvedValueOnce(next.id);
      mocks.confirm.mockResolvedValueOnce(true);
    }
    selectField("profiles.work.key");
    mocks.select.mockImplementationOnce(({ options }) => {
      const reuse = options.find(({ label }: { label: string }) => label.includes(modelPath));
      expect(Boolean(reuse)).toBe(offered);
      return reuse?.value ?? Symbol("cancel");
    });
    vi.stubEnv(ref.id, "synthetic");
    vi.stubEnv(next.id, "new");
    try {
      const result = runSecretsConfigureInteractive({ skipProviderSetup: true });
      if (!offered) {
        await expect(result).rejects.toThrow("Secrets configure cancelled");
        return;
      }
      const { plan } = await result;
      expect(plan.targets).toMatchObject(
        pending
          ? [
              { path: modelPath, ref: next },
              { path: "profiles.work.key", ref: next },
            ]
          : [{ path: "profiles.work.key", ref }],
      );
    } finally {
      vi.unstubAllEnvs();
    }
  },
);

it("rejects a provider change when creating a mapping for a stored profile", async () => {
  mocks.auth.mockReturnValue({
    version: 1,
    profiles: { work: { type: "api_key", provider: "other", key: "old" } },
  });
  mocks.select
    .mockResolvedValueOnce("__create_auth_profile__")
    .mockResolvedValueOnce("api_key")
    .mockResolvedValue(Symbol("cancel"));
  mocks.text.mockResolvedValueOnce("work").mockResolvedValueOnce("mistral");
  await expect(runSecretsConfigureInteractive({ skipProviderSetup: true })).rejects.toThrow(
    "provider mismatch",
  );
  expect(mocks.apply).not.toHaveBeenCalled();
});
