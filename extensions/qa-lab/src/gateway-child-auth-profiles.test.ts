import { lstat, mkdir, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { loadAuthProfileStoreForRuntimeAsync } from "openclaw/plugin-sdk/provider-auth";
import { resolveSecretRefValues, type SecretRef } from "openclaw/plugin-sdk/secret-ref-runtime";
import {
  closeOpenClawAgentDatabasesAsync,
  closeOpenClawStateDatabaseAsync,
} from "openclaw/plugin-sdk/sqlite-runtime-testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createQaGatewaySetupHarness } from "./gateway-child-setup.test-support.js";
import {
  assertQaLiveCodexAuthAvailable,
  stageQaLiveAnthropicSetupToken,
  stageQaLiveApiKeyProfiles,
} from "./providers/live-frontier/auth.js";
import { readQaAuthProfiles } from "./providers/shared/auth-store.js";
import { stageQaMockAuthProfiles } from "./providers/shared/mock-auth.js";
import { createTempDirHarness } from "./temp-dir.test-helper.js";

const tempDirs = createTempDirHarness();
const setup = createQaGatewaySetupHarness();
let stateDir: string;

beforeEach(async () => {
  stateDir = await tempDirs.makeTempDir("qa-auth-");
  vi.stubEnv("OPENCLAW_QA_LIVE_ANTHROPIC_SETUP_TOKEN", undefined);
  vi.stubEnv("OPENCLAW_LIVE_SETUP_TOKEN_VALUE", undefined);
  vi.stubEnv("OPENCLAW_QA_LIVE_ANTHROPIC_SETUP_TOKEN_PROFILE", undefined);
});

afterEach(async () => {
  await setup.cleanup();
  await closeOpenClawAgentDatabasesAsync();
  await closeOpenClawStateDatabaseAsync();
  await tempDirs.cleanup();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

async function readProfiles(root: string, agentId: string) {
  return (await readQaAuthProfiles(path.join(root, "agents", agentId, "agent"))).profiles;
}

async function expectStaged(
  cfg: OpenClawConfig,
  root: string,
  id: string,
  credential: { provider: string; type: string; [key: string]: unknown },
  agents = ["main", "qa"],
  displayName?: string,
) {
  expect(cfg.auth?.profiles).toEqual({
    [id]: expect.objectContaining({
      provider: credential.provider,
      mode: credential.type,
      ...(displayName ? { displayName } : {}),
    }),
  });
  for (const agent of agents) {
    expect(await readProfiles(root, agent)).toEqual({ [id]: expect.objectContaining(credential) });
  }
}

function assertCodexAuth(cfg: OpenClawConfig, env: NodeJS.ProcessEnv = {}) {
  return assertQaLiveCodexAuthAvailable({
    cfg,
    env,
    providerIds: ["openai"],
    readCodexCredentials: () => null,
  });
}

function stageLive(env: NodeJS.ProcessEnv, cfg: OpenClawConfig = {}) {
  return stageQaLiveApiKeyProfiles({ cfg, stateDir, providerIds: ["openai"], env });
}

describe("QA Gateway auth profile staging", () => {
  it.each(["explicit", "default"])(
    "prepares selected providers and auth from the %s JSON5 config",
    async (source) => {
      const home = await tempDirs.makeTempDir("qa-json5-home-");
      const configPath = path.join(home, ".openclaw", "openclaw.json");
      await mkdir(path.dirname(configPath));
      await writeFile(
        configPath,
        // Comments, single quotes, unquoted keys and a trailing comma exercise JSON5.
        "// JSON5 provider config\n{models:{providers:{'custom-openai':{baseUrl:'https://proxy.example.test/v1'," +
          "api:'openai-responses',apiKey:'qa-json5-key',models:[]}," +
          "ignored:{baseUrl:'https://ignored.example.test',models:[]},}}}",
      );
      vi.spyOn(os, "homedir").mockReturnValue(home);
      const {
        cfg,
        stateDir: customStateDir,
        configPath: childConfigPath,
      } = await setup.prepare(
        {
          providerMode: "live-frontier",
          primaryModel: "custom-openai/fixture",
          alternateModel: "custom-openai/fixture",
        },
        {
          OPENCLAW_CONFIG_PATH: undefined,
          OPENCLAW_QA_LIVE_PROVIDER_CONFIG_PATH: source === "explicit" ? configPath : undefined,
        },
      );
      expect(JSON.parse(await readFile(childConfigPath, "utf8")).models.providers).toEqual({
        "custom-openai": {
          baseUrl: "https://proxy.example.test/v1",
          api: "openai-responses",
          apiKey: "qa-json5-key",
          models: [],
        },
      });
      expect(cfg.plugins?.allow).toContain("openai");
      await expectStaged(cfg, customStateDir, "qa-live-custom-openai-env", {
        type: "api_key",
        provider: "custom-openai",
        key: "qa-json5-key",
      });
    },
  );

  it("stages a live Anthropic setup-token profile for isolated QA workers", async () => {
    const token = `sk-ant-oat01-${"c".repeat(80)}`;
    vi.stubEnv("OPENCLAW_LIVE_SETUP_TOKEN_VALUE", token);

    const cfg = await stageQaLiveAnthropicSetupToken({ cfg: {}, stateDir });

    await expectStaged(
      cfg,
      stateDir,
      "anthropic:qa-setup-token",
      { type: "token", provider: "anthropic", token },
      ["main"],
    );
  });

  it.each([
    { source: "provider env", apiKey: undefined, env: { OPENAI_API_KEY: "qa-live-key" } },
    { source: "config literal", apiKey: "qa-live-key", env: {} },
  ])("stages $source API-key auth for isolated live QA workers", async ({ apiKey, env }) => {
    const cfg = await stageLive(
      env,
      apiKey === undefined
        ? {}
        : { models: { providers: { openai: { baseUrl: "", models: [], apiKey } } } },
    );
    await expectStaged(
      cfg,
      stateDir,
      "qa-live-openai-env",
      { type: "api_key", provider: "openai", key: "qa-live-key" },
      undefined,
      "QA live openai env credential",
    );
    expect(() => assertCodexAuth(cfg)).not.toThrow();
  });

  it.each(["default", "custom owner", "setup token"] as const)(
    "preserves the %s credential scope for a runtime comparison",
    async (scope) => {
      const hostAgent = path.join(stateDir, "relocated-host-agent");
      const key = "qa-isolated-comparison-key";
      const staged = await setup.prepare(
        {
          providerMode: "live-frontier",
          primaryModel: "openai/fixture",
          runtimePairCell: true,
          mutateConfig:
            scope === "custom owner"
              ? (cfg) => ({
                  ...cfg,
                  agents: { defaults: { authInheritance: { agentId: "other" } } },
                })
              : undefined,
        },
        {
          OPENCLAW_AGENT_DIR: hostAgent,
          OPENAI_API_KEY: key,
          OPENCLAW_LIVE_SETUP_TOKEN_VALUE:
            scope === "setup token" ? `sk-ant-oat01-${"c".repeat(80)}` : undefined,
        },
      );
      expect(staged.env.OPENCLAW_AGENT_DIR).toBeUndefined();
      await expect(lstat(hostAgent)).rejects.toMatchObject({ code: "ENOENT" });
      const localDir = (id: string) => path.join(staged.stateDir, "agents", id, "agent");
      const localKey = "qa-live-openai-env";
      for (const id of ["main", "qa"]) {
        const { profiles } = await loadAuthProfileStoreForRuntimeAsync(
          localDir(id),
          { readOnly: true, externalCli: { mode: "none" } },
          staged.env,
        );
        expect(profiles[localKey]).toMatchObject({ key });
        const local = await readProfiles(staged.stateDir, id);
        expect(local[localKey]?.type).toBe(scope === "default" ? undefined : "api_key");
        expect(local["anthropic:qa-setup-token"]?.type).toBe(
          scope === "setup token" && id === "main" ? "token" : undefined,
        );
      }
    },
  );

  it("keeps the Codex API-key handoff out of profiles and maps it only into the gateway env", async () => {
    const baseEnv = { OPENCLAW_QA_CODEX_API_KEY_HANDOFF: "  synthetic-qa-api-key  " };
    const cfg = await stageLive(baseEnv);

    expect(cfg.auth?.profiles).toBeUndefined();
    for (const agent of ["main", "qa"]) {
      expect(await readProfiles(stateDir, agent)).toEqual({});
    }
    const { env } = await setup.prepare({ providerMode: "live-frontier" }, baseEnv);
    expect(env.CODEX_API_KEY).toBe("synthetic-qa-api-key");
    expect("OPENCLAW_QA_CODEX_API_KEY_HANDOFF" in env).toBe(false);
  });

  it.each([
    {
      name: "custom OpenAI-compatible provider",
      cfg: {
        models: { providers: { openai: { baseUrl: "https://proxy.example.test/v1", models: [] } } },
      },
      env: { CODEX_HOME: path.join(os.tmpdir(), "missing-openclaw-codex-home") },
    },
    {
      name: "forced Codex API-key fallback",
      cfg: {},
      env: {
        OPENCLAW_LIVE_OPENAI_KEY: "qa-live-codex-fallback-key",
        OPENCLAW_QA_FORCE_RUNTIME: "codex",
      },
    },
  ])("accepts $name without Codex credentials", ({ cfg, env }) => {
    expect(() => assertCodexAuth(cfg, env)).not.toThrow();
  });

  it("stages mock profiles only for the requested agents and providers when callers override the defaults", async () => {
    const cfg = await stageQaMockAuthProfiles({
      cfg: {},
      stateDir,
      agentIds: ["qa"],
      providers: ["openai"],
    });

    await expectStaged(cfg, stateDir, "qa-mock-openai", { provider: "openai", type: "api_key" }, [
      "qa",
    ]);

    await expect(
      lstat(path.join(stateDir, "agents", "main", "agent", "openclaw-agent.sqlite")),
    ).rejects.toThrow(/ENOENT/);
  });
});

describe("QA Gateway SecretRef provider policy", () => {
  it.each(["env", "env-default", "file"] as const)(
    "retains the selected %s SecretRef's resolution contract",
    async (source) => {
      const root = await tempDirs.makeTempDir("qa-secretref-source-");
      const sourcePath = path.join(root, "source.json");
      const secretPath = path.join(root, "fixture-key.json");
      const fixtureKey = "qa-synthetic-credential-not-for-network";
      await writeFile(secretPath, JSON.stringify({ key: fixtureKey }), { mode: 0o600 });
      const ref: SecretRef = {
        source: source === "file" ? "file" : "env",
        provider: "qa_fixture",
        id: source === "file" ? "/key" : "QA_FIXTURE_API_KEY",
      };
      const secretProviders: NonNullable<NonNullable<OpenClawConfig["secrets"]>["providers"]> = {
        unused: { source: "env", allowlist: ["UNRELATED_SECRET"] },
      };
      if (source !== "env-default") {
        secretProviders.qa_fixture =
          source === "env"
            ? { source: "env", allowlist: [ref.id] }
            : { source: "file", path: path.relative(process.cwd(), secretPath), mode: "json" };
      }
      const sourceConfig: OpenClawConfig = {
        secrets: {
          defaults: { env: "qa_fixture" },
          providers: secretProviders,
        },
        models: {
          providers: {
            "custom-openai": {
              baseUrl: "http://127.0.0.1:9/v1",
              api: "openai-responses",
              apiKey: ref,
              models: [],
            },
          },
        },
      };
      const fixtureEnv: NodeJS.ProcessEnv =
        source === "file" ? {} : { QA_FIXTURE_API_KEY: fixtureKey };
      // The real resolver establishes valid source input without using live credentials.
      const sourceValues = await resolveSecretRefValues([ref], {
        config: sourceConfig,
        env: fixtureEnv,
      });
      expect([...sourceValues.values()]).toEqual([fixtureKey]);
      await writeFile(sourcePath, JSON.stringify(sourceConfig), { mode: 0o600 });
      const { cfg } = await setup.prepare(
        {
          providerMode: "live-frontier",
          primaryModel: "custom-openai/fixture",
          alternateModel: "custom-openai/fixture",
          controlUiEnabled: false,
        },
        {
          OPENCLAW_CONFIG_PATH: sourcePath,
          OPENCLAW_QA_LIVE_PROVIDER_CONFIG_PATH: sourcePath,
          ...fixtureEnv,
        },
      );
      expect(cfg.models?.providers?.["custom-openai"]?.apiKey).toEqual(ref);
      const childValues = await resolveSecretRefValues([ref], { config: cfg, env: fixtureEnv });
      expect([...childValues.values()]).toEqual([fixtureKey]);
      expect(cfg.secrets?.providers?.unused).toBeUndefined();
      expect(cfg.secrets?.defaults).toEqual({ env: "qa_fixture" });
      if (source === "file") {
        expect(cfg.secrets?.providers?.qa_fixture).toMatchObject({ path: secretPath });
      }
      expect(JSON.stringify(cfg)).not.toContain(fixtureKey);
    },
  );

  it("retains request-header dependencies and an explicit env deny policy", async () => {
    const root = await tempDirs.makeTempDir("qa-secretref-policy-");
    const sourcePath = path.join(root, "source.json");
    const ref: SecretRef = { source: "env", provider: "headers", id: "QA_HEADER_API_KEY" };
    const sourceConfig: OpenClawConfig = {
      secrets: { providers: { headers: { source: "env", allowlist: [] } } },
      models: {
        providers: {
          "custom-openai": {
            baseUrl: "http://127.0.0.1:9/v1",
            api: "openai-responses",
            request: { headers: { "X.Qa.Auth": ref } },
            models: [],
          },
        },
      },
    };
    const env = { QA_HEADER_API_KEY: "qa-synthetic-denied-key" };
    await expect(
      resolveSecretRefValues([ref], { config: sourceConfig, env }),
    ).rejects.toMatchObject({
      code: "SECRET_REF_POLICY_DENIED",
    });
    await writeFile(sourcePath, JSON.stringify(sourceConfig), { mode: 0o600 });
    const { cfg } = await setup.prepare(
      {
        providerMode: "live-frontier",
        primaryModel: "custom-openai/fixture",
        alternateModel: "custom-openai/fixture",
        controlUiEnabled: false,
      },
      { OPENCLAW_QA_LIVE_PROVIDER_CONFIG_PATH: sourcePath, ...env },
    );
    await expect(resolveSecretRefValues([ref], { config: cfg, env })).rejects.toMatchObject({
      code: "SECRET_REF_POLICY_DENIED",
    });
  });
});
