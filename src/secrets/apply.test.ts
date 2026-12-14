import fsNode from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { parse as parseDotEnv } from "dotenv";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { registerResolvedAgentDir } from "../agents/agent-dir-registry.js";
import { captureAuthProfileAuthorization } from "../agents/auth-profiles/authorization.js";
import { createAuthProfileStoreFixture } from "../agents/auth-profiles/credential-fixtures.test-support.js";
import { getRuntimeAuthProfileStoreCredentialMutationToken } from "../agents/auth-profiles/mutation-lineage.js";
import { noteCommittedSharedAuthStoreOwnership } from "../agents/auth-profiles/path-resolve.js";
import { loadPersistedSharedAuthProfileStore } from "../agents/auth-profiles/persisted.js";
import { failNextRuntimeAuthSnapshotPublication } from "../agents/auth-profiles/profile-mutations.test-support.js";
import { upsertAuthProfileAsync } from "../agents/auth-profiles/profiles.js";
import {
  clearRuntimeAuthProfileStoreSnapshots,
  replaceRuntimeAuthProfileStoreSnapshots,
} from "../agents/auth-profiles/runtime-snapshots.js";
import {
  readPersistedAuthProfileStateRaw,
  readPersistedAuthProfileStoreRaw,
  readPersistedSharedAuthProfileStoreRaw,
  resolveAuthProfileDatabasePath,
  writePersistedAuthProfileStateRaw,
  writePersistedAuthProfileStoreRaw,
} from "../agents/auth-profiles/sqlite.js";
import {
  loadAuthProfileStoreWithoutExternalProfiles,
  saveAuthProfileStore,
} from "../agents/auth-profiles/store-runtime.js";
import { getRuntimeAuthProfileStoreSnapshot } from "../agents/auth-profiles/store.js";
import type { AuthProfileStore } from "../agents/auth-profiles/types.js";
import { normalizeCompatibilityConfigValues } from "../commands/doctor/shared/legacy-config-core-migrate.js";
import { migrateLegacyConfigForTest } from "../commands/doctor/shared/legacy-config-migrate.apply.test-support.js";
import { createConfigIO } from "../config/io.js";
import { setRuntimeConfigSnapshotRefreshHandler } from "../config/runtime-snapshot.js";
import { resolveSecretInputRef, type SecretRef } from "../config/types.secrets.js";
import { validateConfigObjectRaw } from "../config/validation-core.js";
import { resolveDatabaseEngineInput } from "../infra/database-engine/config.js";
import { listDirectoryTreeStrict } from "../infra/directory-walk.js";
import * as pluginManifestRegistry from "../plugins/manifest-registry.js";
import {
  closeOpenClawAgentDatabasesAsync,
  closeOpenClawAgentDatabasesForTest,
  openOpenClawAgentDatabase,
} from "../state/openclaw-agent-db.js";
import {
  closeOpenClawStateDatabaseAsync,
  closeOpenClawStateDatabaseForTest,
  openOpenClawStateDatabase,
} from "../state/openclaw-state-db.js";
import {
  createApplyFixture,
  createOpenAiProviderConfig,
  mutateAuthStoreBeforeNextPublication,
  OPENAI_API_KEY_ENV_REF,
  readAuthStore,
  seedDefaultApplyFixture,
  writeJsonFile,
  type ApplyFixture,
} from "./apply.test-support.js";
import { runSecretsAudit } from "./audit.js";
import { buildConfigureCandidatesForScope, buildSecretsConfigurePlan } from "./configure-plan.js";
import type { SecretsApplyPlan } from "./plan.js";
import { createPluginSecretProviderFixture } from "./plugin-secret-provider.test-support.js";
import { resolveSecretRefValue } from "./resolve.js";

const { prepareSecretsRuntimeSnapshotMock } = vi.hoisted(() => ({
  prepareSecretsRuntimeSnapshotMock: vi.fn(
    async (_params: Parameters<typeof import("./runtime.js").prepareSecretsRuntimeSnapshot>[0]) =>
      undefined,
  ),
}));

// mock-isolation: Exercise apply publication without installing a live secrets runtime.
vi.mock("./runtime.js", () => ({
  clearSecretsRuntimeSnapshot: vi.fn(),
  prepareSecretsRuntimeSnapshot: prepareSecretsRuntimeSnapshotMock,
}));

let runSecretsApply: typeof import("./apply.js").runSecretsApply;
let applyTesting: typeof import("./apply.js").testing;
const tempDirs = useAutoCleanupTempDirTracker(afterEach);

function stripVolatileConfigMeta(input: string): Record<string, unknown> {
  const parsed = JSON.parse(input) as Record<string, unknown> & { meta?: Record<string, unknown> };
  if (parsed.meta) {
    delete parsed.meta.lastTouchedAt;
  }
  return parsed;
}

function createPlan(
  params: Pick<SecretsApplyPlan, "targets" | "options" | "providerUpserts" | "providerDeletes">,
): SecretsApplyPlan {
  return {
    version: 1,
    protocolVersion: 1,
    generatedAt: new Date().toISOString(),
    generatedBy: "manual",
    ...params,
  };
}

const targetPlan = (...targets: SecretsApplyPlan["targets"]) =>
  createPlan({ targets, options: NO_SCRUB });

const NO_SCRUB = {
  scrubEnv: false,
  scrubAuthProfilesForProviderTargets: false,
  scrubLegacyAuthJson: false,
};

type Target = SecretsApplyPlan["targets"][number];
function createAuthTarget(
  agentId = "main",
  profileId = "openai:default",
  authProfileProvider?: string,
): Target {
  return {
    type: "auth-profiles.api_key.key",
    path: `profiles.${profileId}.key`,
    pathSegments: ["profiles", profileId, "key"],
    agentId,
    ref: OPENAI_API_KEY_ENV_REF,
    ...(authProfileProvider ? { authProfileProvider } : {}),
  };
}
const createOpenAiProviderTarget = (overrides: Partial<Target> = {}): Target => ({
  type: "models.providers.apiKey",
  path: "models.providers.openai.apiKey",
  providerId: "openai",
  ref: OPENAI_API_KEY_ENV_REF,
  ...overrides,
});

function createOpenAiExecProviderPlan(): SecretsApplyPlan {
  return targetPlan(
    createOpenAiProviderTarget({
      ref: { source: "exec", provider: "execmain", id: "providers/openai/apiKey" },
    }),
  );
}

function createPluginProviderPlan(): SecretsApplyPlan {
  return createPlan({
    providerUpserts: {
      vault: {
        source: "exec",
        pluginIntegration: { pluginId: "vault", integrationId: "vault" },
      },
    },
    targets: [],
  });
}

async function writeOpenAiExecResolverConfig(fixture: ApplyFixture, execLogPath: string) {
  const execScriptPath = path.join(fixture.rootDir, "resolver.sh");
  await fs.writeFile(
    execScriptPath,
    [
      "#!/bin/sh",
      `printf 'x\\n' >> ${JSON.stringify(execLogPath)}`,
      "cat >/dev/null",
      'printf \'{"protocolVersion":1,"values":{"providers/openai/apiKey":"sk-openai-exec"}}\'', // pragma: allowlist secret
    ].join("\n"),
    { encoding: "utf8", mode: 0o700 },
  );

  await writeJsonFile(fixture.configPath, {
    secrets: {
      providers: {
        execmain: {
          source: "exec",
          command: execScriptPath,
          jsonOnly: true,
          timeoutMs: 20_000,
          noOutputTimeoutMs: 10_000,
        },
      },
    },
    models: { providers: { openai: createOpenAiProviderConfig() } },
  });
}

const SCRUB_OPTIONS = {
  scrubEnv: true,
  scrubAuthProfilesForProviderTargets: true,
  scrubLegacyAuthJson: true,
};

describe("secrets apply", () => {
  let fixture: ApplyFixture;

  const apply = (plan: SecretsApplyPlan, write = true, allowExec = false) =>
    runSecretsApply({ plan, env: fixture.env, write, allowExec });
  const project = (plan: SecretsApplyPlan) =>
    applyTesting.projectConfigForTest({ plan, env: fixture.env });
  const scrubPlan = () =>
    createPlan({
      targets: [
        createOpenAiProviderTarget({
          ref: { ...OPENAI_API_KEY_ENV_REF, id: "OPENAI_KEY_NEXT" },
        }),
      ],
      options: SCRUB_OPTIONS,
    });
  const writeConfig = (config: unknown) => writeJsonFile(fixture.configPath, config);
  const writeStore = (store: unknown) => writeJsonFile(fixture.authStorePath, store);
  const writeProfiles = (profiles: Record<string, unknown>) =>
    writeStore(createAuthProfileStoreFixture(profiles));
  const readJsonFile = async (filePath: string) =>
    JSON.parse(await fs.readFile(filePath, "utf8")) as Record<string, unknown>;
  const readText = (filePath: string) => fs.readFile(filePath, "utf8");
  const apiKey = (key: string) => ({ type: "api_key" as const, provider: "openai", key });
  const persisted = (agentDir = fixture.agentDir) => ({
    credentials: readPersistedAuthProfileStoreRaw(agentDir),
    state: readPersistedAuthProfileStateRaw(agentDir),
  });
  const fileSnapshot = async () => ({
    config: await readText(fixture.configPath),
    authJson: await readText(fixture.authJsonPath),
    env: await readText(fixture.envPath),
  });
  const snapshot = async () => ({ ...persisted(), ...(await fileSnapshot()) });
  const publishStore = (agentDir: string) =>
    replaceRuntimeAuthProfileStoreSnapshots([
      { agentDir, store: loadAuthProfileStoreWithoutExternalProfiles(agentDir) },
    ]);
  const writeAgentStore = async (agentDir: string, profiles: AuthProfileStore["profiles"]) => {
    const store = createAuthProfileStoreFixture(profiles);
    await writeJsonFile(resolveAuthProfileDatabasePath(agentDir), store);
    return store;
  };
  const mutationRevision = (agentDir: string) =>
    getRuntimeAuthProfileStoreCredentialMutationToken(agentDir).revision;

  async function configureAgents(firstAgentDir: string, secondAgentDir: string) {
    const entries = { first: { agentDir: firstAgentDir }, second: { agentDir: secondAgentDir } };
    await writeConfig({ agents: { ownership: "explicit", entries } });
  }

  function failSecondAgentWrite(secondAgentDir: string, message: string) {
    openOpenClawAgentDatabase({
      agentId: "second",
      path: resolveAuthProfileDatabasePath(secondAgentDir),
    }).db.exec(`
      CREATE TRIGGER reject_second_auth_store_insert
      BEFORE INSERT ON auth_profile_store
      BEGIN
        SELECT RAISE(ABORT, '${message}');
      END;
    `);
    return targetPlan(
      createAuthTarget("first", "openai:default", "openai"),
      createAuthTarget("second", "openai:default", "openai"),
    );
  }

  beforeAll(async () => {
    ({ testing: applyTesting, runSecretsApply } = await import("./apply.js"));
  });

  beforeEach(async () => {
    prepareSecretsRuntimeSnapshotMock.mockClear();
    fixture = await createApplyFixture(tempDirs.make("openclaw-secrets-apply-"));
    fixture.env.OPENAI_KEY_NEXT = fixture.env.OPENAI_API_KEY;
    vi.stubEnv("OPENCLAW_STATE_DIR", fixture.stateDir);
    vi.stubEnv("OPENCLAW_CONFIG_PATH", fixture.configPath);
    await seedDefaultApplyFixture(fixture);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    clearRuntimeAuthProfileStoreSnapshots();
    await closeOpenClawAgentDatabasesAsync();
    await closeOpenClawStateDatabaseAsync();
    closeOpenClawAgentDatabasesForTest();
    closeOpenClawStateDatabaseForTest();
    vi.unstubAllEnvs();
  });

  const contents = (files: string[]) => Promise.all(files.map(readText));
  const providerPlan = () => targetPlan(createOpenAiProviderTarget());
  const providerConfig = (apiKeyValue: unknown) => ({
    models: { providers: { openai: createOpenAiProviderConfig(apiKeyValue) } },
  });
  const selectedKey = (keyPath: string, type = keyPath): Target => ({
    path: keyPath,
    type,
    ref: OPENAI_API_KEY_ENV_REF,
  });

  it.each([false, true])(
    "preserves Google Chat serviceAccountRef precedence through Doctor (both: %s)",
    async (both) => {
      const target = selectedKey("channels.googlechat.serviceAccount");
      await writeConfig({ channels: { googlechat: { serviceAccount: target.ref } } });
      const backup = `${fixture.configPath}.bak.1`;
      const serviceAccount = both ? { ...target.ref, id: "OTHER_ACCOUNT" } : undefined;
      await writeJsonFile(backup, {
        channels: { googlechat: { serviceAccountRef: "old-account", serviceAccount } },
      });

      await apply(targetPlan(target));

      const raw = await readJsonFile(backup);
      const restored = migrateLegacyConfigForTest(raw).config ?? raw;
      expect(restored).toHaveProperty(target.path, target.ref);
    },
  );

  it.each(["existing", "upserted"])(
    "restores required GitHub App and PostgreSQL settings with an %s provider",
    async (mode) => {
      const app = {
        appId: 1,
        installationId: 2,
        accountId: 3,
        repositories: [{ id: 4, fullName: "example/project" }],
        permissions: { contents: "read" },
        keyVersion: "v1",
        privateKey: "synthetic-old-key",
      };
      const github = { kind: "app-installation", profileId: `ghp_${"0".repeat(32)}`, app };
      const ref = { ...OPENAI_API_KEY_ENV_REF, provider: "recovery", id: "TEST_DATABASE_DSN" };
      const providers = { recovery: { source: "env" as const, allowlist: [ref.id] } };
      await writeConfig({
        tools: { github },
        secrets: mode === "existing" ? { providers } : undefined,
      });
      const backup = `${fixture.configPath}.bak`;
      await writeJsonFile(backup, {
        database: { engine: "postgres", postgres: { connection: "postgresql://localhost/old" } },
      });
      fixture.env.TEST_DATABASE_DSN = "postgresql://localhost/new";
      await apply({
        ...targetPlan(selectedKey("tools.github.app.privateKey"), {
          ...selectedKey("database.postgres.connection"),
          ref,
        }),
        providerUpserts: mode === "upserted" ? providers : undefined,
      });
      const staged = await readJsonFile(backup);
      const previous = await readJsonFile(`${backup}.1`);
      expect.soft(staged).toHaveProperty("tools.github.app.privateKey", OPENAI_API_KEY_ENV_REF);
      expect.soft(validateConfigObjectRaw(staged).ok).toBe(true);
      expect.soft(previous).toHaveProperty("database.postgres.connection", ref);
      expect(previous).toHaveProperty("secrets.providers.recovery.allowlist", [ref.id]);
      await expect(resolveDatabaseEngineInput(previous, fixture.env)).resolves.toMatchObject({
        connection: fixture.env.TEST_DATABASE_DSN,
      });
    },
  );

  it.each(["env-only", "legacy-ref", "canonical-ref"])(
    "preserves the retired Google image credential through Doctor (%s)",
    async (mode) => {
      const target = {
        ...selectedKey("models.providers.google.apiKey", "models.providers.apiKey"),
        providerId: "google",
      };
      const otherRef = { ...target.ref, id: "OTHER_GOOGLE_KEY" };
      const google = { baseUrl: "https://generativelanguage.googleapis.com/v1beta", models: [] };
      await writeConfig({ models: { providers: { google: { ...google, apiKey: target.ref } } } });
      const backup = fixture.configPath + ".bak.1";
      await writeJsonFile(backup, {
        skills: {
          entries: {
            "nano-banana-pro": {
              env: { GEMINI_API_KEY: "synthetic-old-google" },
              apiKey: mode === "legacy-ref" ? otherRef : undefined,
            },
          },
        },
        models:
          mode === "canonical-ref"
            ? { providers: { google: { ...google, apiKey: otherRef } } }
            : undefined,
      });

      await apply(targetPlan(target));

      const raw = await readJsonFile(backup);
      expect(await readText(backup)).not.toContain("synthetic-old-google");
      const restored = (await normalizeCompatibilityConfigValues(raw)).config;
      expect(restored).toHaveProperty(
        target.path,
        mode === "canonical-ref" ? otherRef : target.ref,
      );
    },
  );

  it.each(["env", "skill"])(
    "preserves a retired Google credential across its %s include restore boundary",
    async (boundary) => {
      const include = path.join(fixture.stateDir, "google.json");
      const ref = { ...OPENAI_API_KEY_ENV_REF, provider: "recovery" };
      const provider = { source: "env" as const, allowlist: [ref.id] };
      const target = {
        ...selectedKey("models.providers.google.apiKey", "models.providers.apiKey"),
        providerId: "google",
        ref,
      };
      const root = {
        skills: {
          entries: {
            "nano-banana-pro":
              boundary === "env"
                ? { env: { $include: "google.json" } }
                : { $include: "google.json" },
          },
        },
      };
      const included = (historicalKey: string) =>
        boundary === "env"
          ? { GEMINI_API_KEY: historicalKey }
          : { env: { GEMINI_API_KEY: historicalKey } };
      await writeJsonFile(include, {});
      await writeConfig({
        ...root,
        models: {
          providers: {
            google: {
              baseUrl: "https://generativelanguage.googleapis.com/v1beta",
              models: [],
              apiKey: ref,
            },
          },
        },
        secrets: { providers: { recovery: provider } },
      });
      const suffixes = [".bak", ".bak.1", ".bak.2", ".bak.3", ".bak.4", ".bak.operator"];
      const canonicalWinner = { ...OPENAI_API_KEY_ENV_REF, id: "OTHER_CANONICAL_GOOGLE_KEY" };
      const siblingRef = { ...OPENAI_API_KEY_ENV_REF, id: "OTHER_LEGACY_GOOGLE_KEY" };
      fixture.env.OTHER_CANONICAL_GOOGLE_KEY = "synthetic-canonical-google";
      for (const suffix of suffixes) {
        const historicalRoot = structuredClone(root);
        if (suffix === ".bak.1") {
          Object.assign(historicalRoot.skills.entries["nano-banana-pro"], { apiKey: siblingRef });
        }
        await writeJsonFile(include + suffix, included("synthetic-old-google"));
        await writeJsonFile(fixture.configPath + suffix, {
          ...historicalRoot,
          ...(suffix === ".bak"
            ? {
                models: {
                  providers: {
                    google: {
                      baseUrl: "https://generativelanguage.googleapis.com/v1beta",
                      models: [],
                      apiKey: canonicalWinner,
                    },
                  },
                },
              }
            : {}),
        });
      }
      const files = [
        fixture.configPath,
        include,
        ...suffixes.flatMap((suffix) => [fixture.configPath + suffix, include + suffix]),
      ];
      const before = await contents(files);
      await apply(targetPlan(target), false);
      expect(await contents(files)).toEqual(before);
      await apply(targetPlan(target));
      expect(await readText(fixture.configPath + ".bak.operator")).toBe(before.at(-2));
      expect(await readText(include + ".bak.operator")).toBe(before.at(-1));
      for (const suffix of suffixes.slice(0, -1)) {
        expect(await readText(include + suffix)).not.toContain("synthetic-old-google");
        expect(await readText(fixture.configPath + suffix)).not.toContain("synthetic-old-google");
      }

      expect(await readJsonFile(fixture.configPath + ".bak.1")).toHaveProperty(
        "skills.entries.nano-banana-pro.apiKey",
        siblingRef,
      );
      for (const suffix of suffixes.slice(0, -1)) {
        await fs.copyFile(include + suffix, include);
        await fs.copyFile(fixture.configPath + suffix, fixture.configPath);
        const historical = await createConfigIO({ env: fixture.env }).readConfigFileSnapshot();
        const restored = (await normalizeCompatibilityConfigValues(historical.config)).config;
        const expectedRef = suffix === ".bak" ? canonicalWinner : ref;
        expect(restored).toHaveProperty(target.path, expectedRef);
        await expect(
          resolveSecretRefValue(expectedRef, { config: restored, env: fixture.env }),
        ).resolves.toBe(
          suffix === ".bak" ? fixture.env.OTHER_CANONICAL_GOOGLE_KEY : fixture.env.OPENAI_API_KEY,
        );
      }
    },
  );

  it("refuses an env-only recovery generation without a matching historical root", async () => {
    const include = path.join(fixture.stateDir, "orphan-google.json");
    const target = {
      ...selectedKey("models.providers.google.apiKey", "models.providers.apiKey"),
      providerId: "google",
    };
    await writeJsonFile(include, {});
    await writeConfig({
      skills: { entries: { "nano-banana-pro": { env: { $include: "orphan-google.json" } } } },
      models: {
        providers: {
          google: {
            baseUrl: "https://generativelanguage.googleapis.com/v1beta",
            models: [],
            apiKey: target.ref,
          },
        },
      },
    });
    await writeJsonFile(include + ".bak.4", { GEMINI_API_KEY: "synthetic-orphan-google" });
    const files = [fixture.configPath, include, include + ".bak.4"];
    const before = await contents(files);
    for (const write of [false, true]) {
      await expect(apply(targetPlan(target), write)).rejects.toThrow(
        "no matching managed historical root reaches",
      );
      expect(await contents(files)).toEqual(before);
    }
  });

  it("refuses to copy literal exec-provider environment values into older backups", async () => {
    await writeOpenAiExecResolverConfig(fixture, path.join(fixture.rootDir, "resolver.log"));
    const config = await readJsonFile(fixture.configPath);
    const provider = {
      source: "exec" as const,
      command: path.join(fixture.rootDir, "resolver.sh"),
      jsonOnly: true,
      env: { RESOLVER_TOKEN: "synthetic-resolver-credential" },
    };
    await writeConfig({ ...config, secrets: { providers: { execmain: provider } } });
    const backups = Array.from(
      { length: 5 },
      (_, index) => fixture.configPath + ".bak" + (index ? "." + index : ""),
    );
    for (const backup of backups) {
      await writeJsonFile(backup, providerConfig("synthetic-old-openai"));
    }
    const files = [fixture.configPath, ...backups];
    const before = await contents(files);
    for (const write of [false, true]) {
      await expect(apply(createOpenAiExecProviderPlan(), write, true)).rejects.toThrow(
        "contains literal environment values",
      );
      expect(await contents(files)).toEqual(before);
    }

    await writeConfig({
      ...config,
      secrets: {
        providers: {
          execmain: { ...provider, env: undefined, passEnv: ["RESOLVER_TOKEN"] },
        },
      },
    });
    await apply(createOpenAiExecProviderPlan(), true, true);
    for (const backup of backups) {
      expect(await readJsonFile(backup)).toHaveProperty("secrets.providers.execmain.passEnv", [
        "RESOLVER_TOKEN",
      ]);
      expect(await readText(backup)).not.toContain("synthetic-resolver-credential");
    }
  });

  it.each([false, true])(
    "refuses to replace a provider used by another recovery setting (included: %s)",
    async (included) => {
      const backup = fixture.configPath + ".bak";
      const ref = { ...OPENAI_API_KEY_ENV_REF, provider: "recovery" };
      const secrets = { providers: { recovery: { source: "env", allowlist: ["OTHER_KEY"] } } };
      if (included) {
        await writeJsonFile(path.join(fixture.stateDir, "old-providers.json"), secrets);
      }
      await writeJsonFile(backup, {
        ...providerConfig("old"),
        memory: { search: { remote: { apiKey: { ...ref, id: "OTHER_KEY" } } } },
        secrets: included ? { $include: "old-providers.json" } : secrets,
      });
      await expectRefused([fixture.configPath, backup], "recovery provider", {
        ...targetPlan(createOpenAiProviderTarget({ ref })),
        providerUpserts: { recovery: { source: "env", allowlist: [ref.id] } },
      });
    },
  );

  it.each([false, true])(
    "preflights the prospective recovery bytes (include: %s)",
    async (included) => {
      const file = included ? path.join(fixture.stateDir, "defaults.json") : fixture.configPath;
      const defaults = { params: { externalId: "LARGE" } };
      if (included) {
        await writeConfig({ agents: { defaults: { $include: "defaults.json" } } });
      }
      const config = included
        ? { ...defaults, sandbox: { ssh: { identityData: "old" } } }
        : { ...providerConfig("old"), agents: { defaults } };
      await fs.writeFile(file, JSON.stringify(config).replace('"LARGE"', "9007199254740993"));
      const plan = included
        ? targetPlan(selectedKey("agents.defaults.sandbox.ssh.identityData"))
        : providerPlan();
      const older = file + ".bak.1";
      await writeJsonFile(older, config);
      await expectRefused([file, older], "lossless", plan);
      await expect(fs.stat(file + ".bak")).rejects.toMatchObject({ code: "ENOENT" });
    },
  );

  it("scrubs masked active include plaintext before a root-only recovery", async () => {
    const include = path.join(fixture.stateDir, "providers.json");
    const root = { models: { $include: "providers.json" } };
    const plaintext = "synthetic-masked-include-key";
    await writeJsonFile(include, providerConfig(plaintext).models);
    await writeConfig({
      models: {
        ...root.models,
        providers: { openai: { apiKey: OPENAI_API_KEY_ENV_REF } },
      },
    });
    const backup = fixture.configPath + ".bak.1";
    await writeJsonFile(backup, root);
    const files = [fixture.configPath, include, backup];
    const before = await contents(files);
    await apply(providerPlan(), false);
    expect(await contents(files)).toEqual(before);
    await apply(providerPlan());

    const audit = await runSecretsAudit({ env: fixture.env });
    expect
      .soft(audit.findings)
      .not.toEqual(
        expect.arrayContaining([
          expect.objectContaining({ file: include, code: "PLAINTEXT_FOUND" }),
        ]),
      );
    expect.soft(await readText(include)).not.toContain(plaintext);
    await fs.copyFile(backup, fixture.configPath);
    const restored = await createConfigIO({ env: fixture.env }).readConfigFileSnapshot();
    expect(restored.valid).toBe(true);
    expect(restored.config.models?.providers?.openai?.apiKey).toEqual(OPENAI_API_KEY_ENV_REF);
    await expect(
      resolveSecretRefValue(OPENAI_API_KEY_ENV_REF, { config: restored.config, env: fixture.env }),
    ).resolves.toBe(fixture.env.OPENAI_API_KEY);
  });

  it.each([false, true])(
    "rejects conflicting historical provider generations before recovery rewrites (root backup: %s)",
    async (rootBackup) => {
      const include = path.join(fixture.stateDir, "providers.json");
      const secrets = path.join(fixture.stateDir, "secrets.json");
      const ref = { ...OPENAI_API_KEY_ENV_REF, provider: "recovery", id: "KEY" };
      const otherRef = { ...ref, id: "OTHER_KEY" };
      const provider = { source: "env" as const, allowlist: [ref.id] };
      const historicalProvider = { source: "env" as const, allowlist: [otherRef.id] };
      fixture.env.KEY = "synthetic-current-key";
      fixture.env.OTHER_KEY = "synthetic-other-key";
      const root = {
        models: { $include: "providers.json" },
        secrets: { $include: "secrets.json" },
      };
      await writeConfig(root);
      await writeJsonFile(include, providerConfig(ref).models);
      await writeJsonFile(secrets, { providers: { recovery: provider } });
      await writeJsonFile(include + ".bak", providerConfig("synthetic-historical-key").models);
      await writeJsonFile(secrets + ".bak", { providers: { recovery: historicalProvider } });
      if (rootBackup) {
        await writeJsonFile(fixture.configPath + ".bak", {
          ...root,
          memory: { search: { remote: { apiKey: otherRef } } },
        });
      }
      const files = [
        fixture.configPath,
        include,
        secrets,
        ...(rootBackup ? [fixture.configPath + ".bak"] : []),
        include + ".bak",
        secrets + ".bak",
      ];
      const before = await contents(files);
      for (const write of [false, true]) {
        await expect(apply(targetPlan(createOpenAiProviderTarget({ ref })), write)).rejects.toThrow(
          "recovery provider",
        );
        expect(await contents(files)).toEqual(before);
      }
    },
  );

  it("adds the first named provider through a partial config include", async () => {
    const include = path.join(fixture.stateDir, "providers.json");
    const root = { models: { $include: "providers.json" } };
    const ref = { ...OPENAI_API_KEY_ENV_REF, provider: "recovery" };
    const provider = { source: "env" as const, allowlist: [ref.id] };
    await writeConfig(root);
    await writeJsonFile(include, providerConfig("synthetic-first-provider-key").models);
    const plan = {
      ...targetPlan(createOpenAiProviderTarget({ ref })),
      providerUpserts: { recovery: provider },
    };
    const before = await contents([fixture.configPath, include]);
    await apply(plan, false);
    expect(await contents([fixture.configPath, include])).toEqual(before);
    await apply(plan);
    expect(await readJsonFile(fixture.configPath)).toHaveProperty(
      "models.$include",
      "providers.json",
    );
    expect(await readJsonFile(include)).toHaveProperty("providers.openai.apiKey", ref);
    const current = await createConfigIO({ env: fixture.env }).readConfigFileSnapshot();
    expect(current.valid).toBe(true);
    await expect(
      resolveSecretRefValue(ref, { config: current.config, env: fixture.env }),
    ).resolves.toBe(fixture.env.OPENAI_API_KEY);

    await fs.copyFile(include + ".bak", include);
    await fs.copyFile(fixture.configPath + ".bak", fixture.configPath);
    const restored = await createConfigIO({ env: fixture.env }).readConfigFileSnapshot();
    expect(restored.valid).toBe(true);
    expect(restored.config.models?.providers?.openai?.apiKey).toEqual(ref);
    await expect(
      resolveSecretRefValue(ref, { config: restored.config, env: fixture.env }),
    ).resolves.toBe(fixture.env.OPENAI_API_KEY);
  });

  it.each([false, true])(
    "keeps additive provider recovery usable after a later include failure (concurrent edit: %s)",
    async (concurrent) => {
      const include = path.join(fixture.stateDir, "providers.json");
      const ref = { ...OPENAI_API_KEY_ENV_REF, provider: "recovery" };
      const provider = { source: "env" as const, allowlist: [ref.id] };
      const original = providerConfig("synthetic-first-provider-key").models;
      const concurrentValue = providerConfig("synthetic-concurrent-key").models;
      await writeConfig({ models: { $include: "providers.json" } });
      await writeJsonFile(include, original);
      const plan = {
        ...targetPlan(createOpenAiProviderTarget({ ref })),
        providerUpserts: { recovery: provider },
      };
      setRuntimeConfigSnapshotRefreshHandler({
        preflight: () => true,
        refresh: async ({ sourceConfig }) => {
          if (
            JSON.stringify(sourceConfig.models?.providers?.openai?.apiKey) === JSON.stringify(ref)
          ) {
            if (concurrent) {
              await writeJsonFile(include, concurrentValue);
            }
            throw new Error("injected include publication failure");
          }
          return true;
        },
      });
      try {
        await expect(apply(plan)).rejects.toThrow("injected include publication failure");
      } finally {
        setRuntimeConfigSnapshotRefreshHandler(null);
      }
      expect(await readJsonFile(include)).toEqual(concurrent ? concurrentValue : original);
      const current = await createConfigIO({ env: fixture.env }).readConfigFileSnapshot();
      expect(current.valid).toBe(true);
      expect(current.config.secrets?.providers?.recovery).toEqual(provider);
      await expect(
        resolveSecretRefValue(ref, { config: current.config, env: fixture.env }),
      ).resolves.toBe(fixture.env.OPENAI_API_KEY);
      await apply(plan);
      expect(await readJsonFile(include)).toHaveProperty("providers.openai.apiKey", ref);
    },
  );

  it("ignores an unrelated deleted historical include during credential migration", async () => {
    const backup = fixture.configPath + ".bak.1";
    const include = path.join(fixture.stateDir, "providers.json");
    await writeJsonFile(include, providerConfig("synthetic-current-key").models);
    await writeConfig({ models: { $include: "providers.json" } });
    await writeJsonFile(backup, {
      ...providerConfig("synthetic-historical-key"),
      agents: { defaults: { $include: "deleted-defaults.json" } },
    });
    const before = await contents([fixture.configPath, include, backup]);
    await apply(providerPlan(), false);
    expect(await contents([fixture.configPath, include, backup])).toEqual(before);
    await apply(providerPlan());
    expect(await readJsonFile(backup)).toHaveProperty(
      "models.providers.openai.apiKey",
      OPENAI_API_KEY_ENV_REF,
    );
    expect(await readJsonFile(backup)).toHaveProperty(
      "agents.defaults.$include",
      "deleted-defaults.json",
    );
    const current = await createConfigIO({ env: fixture.env }).readConfigFileSnapshot();
    expect(current.valid).toBe(true);
    expect(current.config.models?.providers?.openai?.apiKey).toEqual(OPENAI_API_KEY_ENV_REF);
    await expect(
      resolveSecretRefValue(OPENAI_API_KEY_ENV_REF, { config: current.config, env: fixture.env }),
    ).resolves.toBe(fixture.env.OPENAI_API_KEY);
    await expect(
      fs.stat(path.join(fixture.stateDir, "deleted-defaults.json")),
    ).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("restores a named provider with an older root and its rewritten include", async () => {
    const include = path.join(fixture.stateDir, "providers.json");
    const root = { models: { $include: "providers.json" } };
    const ref = { ...OPENAI_API_KEY_ENV_REF, provider: "recovery" };
    const provider = { source: "env" as const, allowlist: [ref.id] };
    await writeConfig({ ...root, secrets: { providers: { recovery: provider } } });
    await writeJsonFile(include, providerConfig("synthetic-current").models);
    await writeJsonFile(include + ".bak.1", providerConfig("synthetic-old").models);
    await writeJsonFile(fixture.configPath + ".bak.1", root);
    const files = [fixture.configPath, include, include + ".bak.1", fixture.configPath + ".bak.1"];
    const before = await contents(files);
    const plan = targetPlan(createOpenAiProviderTarget({ ref }));
    await apply(plan, false);
    expect(await contents(files)).toEqual(before);
    await apply(plan);

    await fs.copyFile(include + ".bak.2", include);
    await fs.copyFile(fixture.configPath + ".bak.1", fixture.configPath);
    const restored = await createConfigIO({ env: fixture.env }).readConfigFileSnapshot();
    expect(restored.valid).toBe(true);
    expect(restored.config.models?.providers?.openai?.apiKey).toEqual(ref);
    await expect(
      resolveSecretRefValue(ref, { config: restored.config, env: fixture.env }),
    ).resolves.toBe(fixture.env.OPENAI_API_KEY);
  });

  it("restores a cross-root credential found only in an older include generation", async () => {
    const include = path.join(fixture.stateDir, "tools.json");
    const root = { tools: { $include: "tools.json" } };
    const ref = { ...OPENAI_API_KEY_ENV_REF, provider: "recovery" };
    const provider = { source: "env" as const, allowlist: [ref.id] };
    const target = {
      ...selectedKey("plugins.entries.brave.config.webSearch.apiKey"),
      ref,
    };
    await writeJsonFile(include, { web: { search: { provider: "brave" } } });
    await writeConfig({
      ...root,
      plugins: { entries: { brave: { config: { webSearch: { apiKey: ref } } } } },
      secrets: { providers: { recovery: provider } },
    });
    await writeJsonFile(include + ".bak.1", {
      web: { search: { apiKey: "synthetic-old-brave" } },
    });
    await writeJsonFile(fixture.configPath + ".bak.1", root);
    const files = [fixture.configPath, include, include + ".bak.1", fixture.configPath + ".bak.1"];
    const before = await contents(files);
    await apply(targetPlan(target), false);
    expect(await contents(files)).toEqual(before);
    await apply(targetPlan(target));
    expect(await readJsonFile(include + ".bak.1")).toHaveProperty("web.search.apiKey", ref);
    expect(await readJsonFile(fixture.configPath + ".bak.1")).toHaveProperty(
      "secrets.providers.recovery",
      provider,
    );

    await fs.copyFile(include + ".bak.1", include);
    await fs.copyFile(fixture.configPath + ".bak.1", fixture.configPath);
    const historical = await createConfigIO({ env: fixture.env }).readConfigFileSnapshot();
    const restored = (await normalizeCompatibilityConfigValues(historical.config)).config;
    expect(restored).toHaveProperty(target.path, ref);
    await expect(resolveSecretRefValue(ref, { config: restored, env: fixture.env })).resolves.toBe(
      fixture.env.OPENAI_API_KEY,
    );
  });

  it("preserves only providers usable by the historical include recovery pair", async () => {
    await writeOpenAiExecResolverConfig(fixture, path.join(fixture.rootDir, "resolver.log"));
    const openaiRef = createOpenAiExecProviderPlan().targets[0]!.ref;
    const ref = { ...OPENAI_API_KEY_ENV_REF, provider: "recovery" };
    const provider = { source: "env" as const, allowlist: [ref.id] };
    const include = path.join(fixture.stateDir, "anthropic.json");
    const root = { models: { $include: "anthropic.json" } };
    const models = {
      providers: {
        anthropic: {
          baseUrl: "https://api.anthropic.com",
          api: "anthropic-messages",
          models: [],
          apiKey: ref,
        },
      },
    };
    await writeJsonFile(include, models);
    await writeJsonFile(include + ".bak.1", {
      providers: {
        anthropic: { ...models.providers.anthropic, apiKey: "synthetic-old-anthropic" },
      },
    });
    await writeConfig({
      models: {
        $include: "anthropic.json",
        providers: { openai: createOpenAiProviderConfig(openaiRef) },
      },
      secrets: {
        providers: {
          recovery: provider,
          execmain: {
            source: "exec",
            command: path.join(fixture.rootDir, "resolver.sh"),
            jsonOnly: true,
            env: { RESOLVER_TOKEN: "synthetic-resolver-credential" },
          },
        },
      },
    });
    await writeJsonFile(fixture.configPath + ".bak.1", root);
    const plan = targetPlan(createOpenAiProviderTarget({ ref: openaiRef }), {
      ...selectedKey("models.providers.anthropic.apiKey", "models.providers.apiKey"),
      providerId: "anthropic",
      ref,
    });
    const files = [fixture.configPath, include, include + ".bak.1", fixture.configPath + ".bak.1"];
    const before = await contents(files);
    await apply(plan, false);
    expect(await contents(files)).toEqual(before);
    await apply(plan, true, true);
    const rootBackup = await readJsonFile(fixture.configPath + ".bak.1");
    expect(rootBackup).toHaveProperty("secrets.providers.recovery", provider);
    expect(rootBackup).not.toHaveProperty("secrets.providers.execmain");

    await fs.copyFile(include + ".bak.1", include);
    await fs.copyFile(fixture.configPath + ".bak.1", fixture.configPath);
    const restored = await createConfigIO({ env: fixture.env }).readConfigFileSnapshot();
    expect(restored.valid).toBe(true);
    expect(restored.config.models?.providers?.anthropic?.apiKey).toEqual(ref);
    await expect(
      resolveSecretRefValue(ref, { config: restored.config, env: fixture.env }),
    ).resolves.toBe(fixture.env.OPENAI_API_KEY);
  });

  it("cleans retired memory and TTS keys without migrating unrelated settings", async () => {
    const ref = OPENAI_API_KEY_ENV_REF;
    const memory = { search: { remote: { apiKey: ref } } };
    const entries = { main: { memory } };
    const tts = { providers: { openai: { apiKey: ref } } };
    const live = { memory, agents: { entries, defaults: { $include: "defaults.json" } }, tts };
    const defaults = path.join(fixture.stateDir, "defaults.json");
    await writeJsonFile(defaults, { userTimezone: "UTC" });
    await writeConfig(live);
    const memorySearch = { remote: { apiKey: "synthetic-old" }, enabled: false };
    const list = [{ id: "main", memorySearch }];
    const backup = fixture.configPath + ".bak";
    await writeJsonFile(backup, { agents: { list } });
    await writeJsonFile(backup + ".1", {
      ...live,
      agents: { entries, list, defaults: { memorySearch } },
      messages: { tts: { openai: { apiKey: "synthetic-tts" } } },
    });
    await writeJsonFile(defaults + ".bak", { userTimezone: "UTC", memorySearch });
    const plan = targetPlan(
      selectedKey("memory.search.remote.apiKey"),
      selectedKey(
        "agents.entries.main.memory.search.remote.apiKey",
        "agents.entries.*.memory.search.remote.apiKey",
      ),
      selectedKey("tts.providers.openai.apiKey", "tts.providers.*.apiKey"),
    );
    const files = [backup, backup + ".1", defaults + ".bak"];
    const before = await contents(files);
    await apply(plan, false);
    expect(await contents(files)).toEqual(before);
    await apply(plan);
    const cleaned = { remote: {}, enabled: false };
    const restored = { ...memorySearch, remote: { apiKey: ref } };
    const shadowed = {
      list: [{ id: "main", memorySearch: cleaned }],
      defaults: { memorySearch: cleaned },
      entries,
    };
    expect(await readJsonFile(backup)).toEqual({
      agents: { list: [{ id: "main", memorySearch: restored }] },
    });
    expect(await readJsonFile(backup + ".1")).toEqual({
      memory,
      tts,
      agents: shadowed,
      messages: { tts: { openai: {} } },
    });
    expect(await readJsonFile(defaults + ".bak")).toEqual({
      userTimezone: "UTC",
      memorySearch: restored,
    });
    const retained = await contents(files);
    await apply(plan);
    expect(await contents(files)).toEqual(retained);
  });

  async function seedBackupHistory(included: boolean) {
    const plaintext = "synthetic-migrated-backup-key";
    const sourcePath = included
      ? path.join(fixture.stateDir, "shared", "providers.json")
      : fixture.configPath;
    const config = providerConfig(plaintext);
    const source = included ? config.models : config;
    if (included) {
      await fs.mkdir(path.dirname(sourcePath));
      await writeConfig({ models: { $include: "shared/providers.json" } });
    }
    await writeJsonFile(sourcePath, source);
    await fs.chmod(sourcePath, 0o600);
    const backupPaths = [".bak", ".bak.1", ".bak.2", ".bak.3", ".bak.4"].map(
      (suffix) => `${sourcePath}${suffix}`,
    );
    for (const [index, file] of backupPaths.entries()) {
      await writeJsonFile(file, { ...source, gateway: { port: 19000 + index } });
    }
    return { sourcePath, source, backupPaths, plaintext };
  }

  it.each([false, true])(
    "removes migrated plaintext from every backup generation (include: %s)",
    async (included) => {
      const { sourcePath, source, backupPaths, plaintext } = await seedBackupHistory(included);
      const plan = providerPlan();
      const archivePath = `${sourcePath}.bak.archive`;
      await fs.mkdir(archivePath);
      await fs.writeFile(path.join(archivePath, "operator-note"), "retain this directory");
      const before = await contents(backupPaths);
      await apply(plan, false);
      expect(await contents(backupPaths)).toEqual(before);

      await apply(plan);

      const key = included ? "providers.openai.apiKey" : "models.providers.openai.apiKey";
      expect(await readJsonFile(sourcePath)).toHaveProperty(key, OPENAI_API_KEY_ENV_REF);
      for (const entry of await listDirectoryTreeStrict(fixture.stateDir)) {
        if (entry.dirent.isFile()) {
          const filePath = path.join(fixture.stateDir, entry.relativePath);
          expect(await readText(filePath), filePath).not.toContain(plaintext);
        }
      }
      expect(await readText(path.join(archivePath, "operator-note"))).toBe("retain this directory");
      for (const [i, file] of backupPaths.entries()) {
        const backup = await readJsonFile(file);
        expect(backup).toHaveProperty(key, OPENAI_API_KEY_ENV_REF);
        if (i > 0) {
          expect(backup).toHaveProperty("gateway.port", 18999 + i);
        }
        if (process.platform !== "win32") {
          expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
        }
      }
      const configBeforeRetry = await readText(sourcePath);
      const copies = [".bak.manual", ".bak.20260808", ".bak.5"].map(
        (suffix) => sourcePath + suffix,
      );
      for (const file of [...copies, backupPaths[4]!]) {
        await writeJsonFile(file, source);
      }
      const originals = await contents(copies);
      const retry = await apply(plan);
      expect.soft(await contents(copies)).toEqual(originals);
      expect(retry.changedFiles).toEqual([backupPaths[4]]);
      expect(await readText(sourcePath)).toBe(configBeforeRetry);
      expect(await readText(backupPaths[4]!)).not.toContain(plaintext);
    },
  );

  it.each([false, true])(
    "preserves recovery history and concurrent edits if cleanup fails (include: %s)",
    async (included) => {
      const { sourcePath, source, backupPaths, plaintext } = await seedBackupHistory(included);
      const directory = path.dirname(sourcePath);
      if (included) {
        await fs.chmod(directory, 0o755);
      }
      const extras = [sourcePath + ".bak.manual", sourcePath + ".pre-update"];
      for (const file of extras) {
        await writeJsonFile(file, source);
      }
      const preserved = [...backupPaths, ...extras];
      const before = await contents(preserved);
      const expected = (await readText(sourcePath)) + (included ? "\n" : "");
      await fs.writeFile(fixture.envPath, `GH_TOKEN=${plaintext}\n`);
      expect((await apply(scrubPlan(), false)).changedFiles).toContain(fixture.envPath);
      const rename = fsNode.renameSync;
      vi.spyOn(fsNode, "renameSync").mockImplementation((from, to) => {
        if (
          String(to) === backupPaths[0] &&
          !fsNode.readFileSync(from, "utf8").includes(plaintext)
        ) {
          if (included) {
            fsNode.writeFileSync(sourcePath, expected);
          }
          fsNode.writeFileSync(fixture.envPath, "CONCURRENT=preserved\n");
          throw new Error("injected backup scrub failure");
        }
        return rename(from, to);
      });
      await expect(apply(scrubPlan())).rejects.toThrow("injected backup scrub failure");
      expect(await readText(fixture.envPath)).toBe("CONCURRENT=preserved\n");
      expect(await readText(sourcePath)).toBe(expected);
      expect(await contents(preserved)).toEqual(before);
      if (included && process.platform !== "win32") {
        expect((await fs.stat(directory)).mode & 0o777).toBe(0o755);
      }
    },
  );

  it.skipIf(process.platform === "win32")("cleans both names of an aliased include", async () => {
    const file = path.join(fixture.stateDir, "providers.json");
    const alias = path.join(fixture.stateDir, "alias.json");
    const source = providerConfig("old-aliased-key").models;
    await writeJsonFile(file, source);
    await fs.symlink(file, alias);
    await writeConfig({ models: { $include: "alias.json" } });
    await writeJsonFile(file + ".bak", { ...source, port: 19001 });
    await writeJsonFile(alias + ".bak.2", { ...source, port: 19002 });
    await apply(providerPlan());
    for (const name of [file, file + ".bak", file + ".bak.1", alias + ".bak.2"]) {
      expect(await readJsonFile(name)).toHaveProperty(
        "providers.openai.apiKey",
        OPENAI_API_KEY_ENV_REF,
      );
    }
    expect(await readJsonFile(file + ".bak.1")).toHaveProperty("port", 19001);
    expect(await readJsonFile(alias + ".bak.2")).toHaveProperty("port", 19002);
    expect((await fs.lstat(alias)).isSymbolicLink()).toBe(true);
  });

  async function expectRefused(files: string[], reason: string, plan = providerPlan()) {
    const before = await contents(files);
    for (const write of [false, true]) {
      await expect(apply(plan, write)).rejects.toThrow(reason);
    }
    expect(await contents(files)).toEqual(before);
  }

  it("refuses to rewrite a shared include backup for one agent", async () => {
    const file = path.join(fixture.stateDir, "shared.json");
    const ssh = { $include: "shared.json" };
    const first = { sandbox: { ssh: { ...ssh, identityData: OPENAI_API_KEY_ENV_REF } } };
    const second = { sandbox: { ssh } };
    await writeConfig({ agents: { ownership: "explicit", entries: { first, second } } });
    await writeJsonFile(file, { identityData: "shared-current" });
    await writeJsonFile(file + ".bak", { identityData: "shared-old" });
    const target = selectedKey(
      "agents.entries.first.sandbox.ssh.identityData",
      "agents.entries.*.sandbox.ssh.identityData",
    );
    await expectRefused(
      [fixture.configPath, file, file + ".bak"],
      "shared include",
      targetPlan(target),
    );
  });

  async function checkExternalInclude(kind: "external file" | "outward directory" | "inward file") {
    const { stateDir, rootDir, env } = fixture;
    env.OPENCLAW_INCLUDE_ROOTS = rootDir;
    const inward = kind === "inward file";
    const directory = inward ? stateDir : rootDir;
    const file = path.join(directory, "include.json");
    const alias = path.join(inward ? rootDir : stateDir, "alias");
    const wrap = (value: unknown) =>
      inward ? providerConfig(value).models : providerConfig(value);
    await writeJsonFile(file, wrap(OPENAI_API_KEY_ENV_REF));
    let include = file;
    if (kind !== "external file") {
      await fs.symlink(inward ? file : directory, alias);
      include = inward ? alias : path.join(alias, "include.json");
    }
    await writeConfig(inward ? { models: { $include: include } } : { $include: include });
    const backup = inward ? alias + ".bak.2" : file + ".bak";
    await writeJsonFile(backup, wrap("external-old"));
    await expectRefused([file, backup], "Cannot scrub backups of external config include");
  }
  it("protects a read-only external include", () => checkExternalInclude("external file"));
  it.skipIf(process.platform === "win32").each(["outward directory", "inward file"] as const)(
    "protects external backups through an %s alias",
    checkExternalInclude,
  );

  it.skipIf(process.platform === "win32").each([false, true])(
    "protects a root symlink (migrated: %s)",
    async (migrated) => {
      const file = path.join(fixture.rootDir, "external-config.json");
      await writeConfig(providerConfig(migrated ? OPENAI_API_KEY_ENV_REF : "old"));
      await fs.rename(fixture.configPath, file);
      await fs.symlink(file, fixture.configPath);
      if (migrated) {
        expect((await apply(providerPlan())).changed).toBe(false);
      }
      await writeJsonFile(file + ".bak", providerConfig("old"));
      await expectRefused([file, file + ".bak"], "containment check");
    },
  );

  it("refuses backup-only cleanup for externally managed config", async () => {
    await writeConfig(providerConfig(OPENAI_API_KEY_ENV_REF));
    fixture.env.OPENCLAW_CONFIG_READONLY = "1";
    expect((await apply(providerPlan())).changed).toBe(false);
    const file = fixture.configPath + ".bak";
    await writeJsonFile(file, providerConfig("old"));
    const before = await readText(file);
    await expect(apply(providerPlan())).rejects.toThrow("externally managed");
    expect(await readText(file)).toBe(before);
  });

  it("scrubs an explicitly selected Cookie without scrubbing unrelated headers", async () => {
    const openai = {
      ...createOpenAiProviderConfig(OPENAI_API_KEY_ENV_REF),
      headers: { Cookie: "synthetic-cookie-credential", "X-Client": "retain-client" },
    };
    await writeConfig({ models: { providers: { openai } } });
    await writeJsonFile(`${fixture.configPath}.bak`, { models: { providers: { openai } } });
    await apply(
      targetPlan(
        createOpenAiProviderTarget({
          type: "models.providers.headers",
          path: "models.providers.openai.headers.Cookie",
        }),
      ),
    );
    for (const suffix of [".bak", ".bak.1"]) {
      const raw = await readText(`${fixture.configPath}${suffix}`);
      expect.soft(raw).not.toContain("synthetic-cookie-credential");
      expect.soft(raw).toContain("retain-client");
    }
  });

  it.each([false, true])(
    "preserves recoverable web keys without migrating settings (include: %s)",
    async (included) => {
      const provider = {
        enabled: false,
        config: { webSearch: { apiKey: OPENAI_API_KEY_ENV_REF } },
      };
      const plugins = { entries: { brave: provider, xai: provider } };
      const source = path.join(fixture.stateDir, "tools.json");
      if (included) {
        await writeJsonFile(source, { web: {} });
      }
      await writeConfig(included ? { plugins, tools: { $include: "tools.json" } } : { plugins });
      const live = await readText(fixture.configPath);
      const backup = (included ? source : fixture.configPath) + ".bak";
      const wrap = (web: unknown) => (included ? { web } : { tools: { web }, plugins });
      await writeJsonFile(
        backup,
        wrap({
          search: { provider: "brave", apiKey: "old", brave: { apiKey: "nested" }, maxResults: 7 },
          x_search: { apiKey: "legacy", maxResults: 9 },
        }),
      );
      await apply(
        targetPlan(
          ...["brave", "xai"].map((id) =>
            selectedKey(`plugins.entries.${id}.config.webSearch.apiKey`),
          ),
        ),
      );
      expect(await readJsonFile(backup)).toEqual(
        wrap({
          search: {
            provider: "brave",
            ...(included ? { apiKey: OPENAI_API_KEY_ENV_REF } : {}),
            brave: included ? { apiKey: OPENAI_API_KEY_ENV_REF } : {},
            maxResults: 7,
          },
          x_search: {
            ...(included ? { apiKey: OPENAI_API_KEY_ENV_REF } : {}),
            maxResults: 9,
          },
        }),
      );
      expect(await readText(fixture.configPath)).toBe(live);
    },
  );

  it.each(["9007199254740993", "0x20000000000001"])(
    "refuses a lossy backup rewrite before mutation (%s)",
    async (literal) => {
      const paths = [
        fixture.configPath,
        `${fixture.configPath}.bak`,
        `${fixture.configPath}.bak.4`,
      ];
      await fs.copyFile(fixture.configPath, paths[1]!);
      await fs.writeFile(
        paths[2]!,
        `{operatorId:${literal},models:{providers:{openai:{apiKey:'synthetic-unsafe-number'}}}}`,
      );
      const before = await contents(paths);
      await expect.soft(apply(providerPlan())).rejects.toThrow(/precision|lossless/);
      expect(await contents(paths)).toEqual(before);
    },
  );

  it("preserves backup archives and reports them as not inspected", async () => {
    const archive = `${fixture.configPath}.bak.tgz`;
    const bytes = Buffer.from([0x1f, 0x8b, 0x08, 0x00]);
    await fs.writeFile(archive, bytes);
    const result = await apply(providerPlan());
    expect(result.warnings).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/\.bak\.tgz.*not inspected|not inspected.*\.bak\.tgz/),
      ]),
    );
    expect(await fs.readFile(archive)).toEqual(bytes);
  });

  it("rejects unreadable backup contents before changing live config", async () => {
    const before = await snapshot();
    await fs.writeFile(`${fixture.configPath}.bak`, "{ malformed: synthetic-private-value");
    await expect(apply(providerPlan())).rejects.toThrow("Config backup is not valid JSON/JSON5");
    expect(await snapshot()).toEqual(before);
    expect(await readText(`${fixture.configPath}.bak`)).toBe(
      "{ malformed: synthetic-private-value",
    );
  });

  it("migrates default and per-agent SSH material through configure and apply", async () => {
    const sandbox = {
      backend: "ssh" as const,
      ssh: {
        target: "user@host.invalid:22",
        identityData: "synthetic-ssh-identity",
        certificateData: "synthetic-ssh-certificate",
        knownHostsData: "synthetic-ssh-known-hosts",
        identityFile: "/synthetic/id_ed25519",
        certificateFile: "/synthetic/id_ed25519-cert.pub",
        knownHostsFile: "/synthetic/known_hosts",
      },
    };
    const config = { agents: { defaults: { sandbox }, entries: { worker: { sandbox } } } };
    await writeConfig(config);
    const candidates = buildConfigureCandidatesForScope({ config });
    const paths = [
      "agents.defaults.sandbox.ssh.certificateData",
      "agents.defaults.sandbox.ssh.identityData",
      "agents.defaults.sandbox.ssh.knownHostsData",
      "agents.entries.worker.sandbox.ssh.certificateData",
      "agents.entries.worker.sandbox.ssh.identityData",
      "agents.entries.worker.sandbox.ssh.knownHostsData",
    ];
    expect(candidates.map(({ path: targetPath }) => targetPath).toSorted()).toEqual(paths);
    const plan = buildSecretsConfigurePlan({
      selectedTargets: new Map(
        candidates.map((candidate) => [
          candidate.path,
          { ...candidate, ref: OPENAI_API_KEY_ENV_REF },
        ]),
      ),
      providerChanges: { upserts: {}, deletes: [] },
    });

    expect(await apply(plan, false)).toMatchObject({ mode: "dry-run", changed: true });
    expect(await readJsonFile(fixture.configPath)).toEqual(config);
    expect(await apply(plan)).toMatchObject({ mode: "write", changed: true });
    const migrated = await readJsonFile(fixture.configPath);
    for (const targetPath of paths) {
      expect(migrated).toHaveProperty(targetPath, OPENAI_API_KEY_ENV_REF);
    }
    for (const prefix of ["agents.defaults", "agents.entries.worker"]) {
      for (const field of [
        "target",
        "identityFile",
        "certificateFile",
        "knownHostsFile",
      ] as const) {
        expect(migrated).toHaveProperty(`${prefix}.sandbox.ssh.${field}`, sandbox.ssh[field]);
      }
    }
  });

  it("migrates Control UI, edge header, and storage credentials through configure and apply", async () => {
    const value = "synthetic-credential";
    fixture.env[OPENAI_API_KEY_ENV_REF.id] = value;
    const configFor = (credential: string | typeof OPENAI_API_KEY_ENV_REF) => ({
      gateway: {
        controlUi: { github: { token: credential } },
        remote: {
          url: "wss://gateway.example.test",
          edgeAuth: { "CF-Access-Client-Secret": credential, "X-Access.Token": credential },
        },
      },
      storage: {
        locations: {
          backup: {
            provider: "filesystem",
            settings: { path: fixture.rootDir },
            encryption: { passphrase: credential },
          },
        },
      },
    });
    const config = configFor(value);
    await writeConfig(config);
    const candidates = buildConfigureCandidatesForScope({ config }).filter(
      (candidate) => !candidate.isDerived,
    );
    expect(candidates.map(({ path: targetPath }) => targetPath).toSorted()).toEqual([
      "gateway.controlUi.github.token",
      "gateway.remote.edgeAuth.CF-Access-Client-Secret",
      'gateway.remote.edgeAuth["X-Access.Token"]',
      "storage.locations.backup.encryption.passphrase",
    ]);
    const plan = buildSecretsConfigurePlan({
      selectedTargets: new Map(
        candidates.map((candidate) => [
          candidate.path,
          { ...candidate, ref: OPENAI_API_KEY_ENV_REF },
        ]),
      ),
      providerChanges: { upserts: {}, deletes: [] },
    });

    expect(await apply(plan, false)).toMatchObject({ mode: "dry-run", changed: true });
    expect(await readJsonFile(fixture.configPath)).toEqual(config);
    expect(await apply(plan)).toMatchObject({ mode: "write", changed: true });
    expect(await readJsonFile(fixture.configPath)).toMatchObject(configFor(OPENAI_API_KEY_ENV_REF));
  });

  it("preflights and applies one-way scrub without plaintext backups", async () => {
    await fs.appendFile(
      fixture.envPath,
      "GH_TOKEN=sk-openai-plaintext\nGITHUB_TOKEN=unmigrated-github-token\nNOTE=合法 😀 �\n", // pragma: allowlist secret
    );
    const plan = createPlan({
      targets: [
        createOpenAiProviderTarget({
          ref: { ...OPENAI_API_KEY_ENV_REF, id: "OPENAI_KEY_NEXT" },
        }),
        { ...createAuthTarget(), ref: { ...OPENAI_API_KEY_ENV_REF, id: "OPENAI_KEY_NEXT" } },
      ],
      options: SCRUB_OPTIONS,
    });
    const before = await snapshot();

    const dryRun = await apply(plan, false);
    expect(dryRun).toMatchObject({
      mode: "dry-run",
      changed: true,
      skippedExecRefs: 0,
      checks: { resolvabilityComplete: true },
    });
    expect(await snapshot()).toEqual(before);

    prepareSecretsRuntimeSnapshotMock.mockImplementationOnce(async ({ loadAuthStore }) => {
      const store = await expectDefined(
        loadAuthStore,
        "preflight auth-store loader",
      )(fixture.agentDir);
      const profile = store.profiles["openai:default"];
      if (profile?.type !== "api_key" || !profile.keyRef) {
        throw new Error("expected the projected auth-profile SecretRef");
      }
      expect(profile.keyRef.id).toBe("OPENAI_KEY_NEXT");
      profile.keyRef.id = "PREFLIGHT_ONLY";
      return undefined;
    });

    expect(await apply(plan)).toMatchObject({ mode: "write", changed: true });
    expect(prepareSecretsRuntimeSnapshotMock).toHaveBeenCalledTimes(1);

    expect(await readJsonFile(fixture.configPath)).toHaveProperty(
      "models.providers.openai.apiKey",
      { ...OPENAI_API_KEY_ENV_REF, id: "OPENAI_KEY_NEXT" },
    );

    const profile = (await readAuthStore(fixture)).profiles["openai:default"];
    expect(profile).toEqual({
      type: "api_key",
      provider: "openai",
      keyRef: { ...OPENAI_API_KEY_ENV_REF, id: "OPENAI_KEY_NEXT" },
    });

    expect((await readJsonFile(fixture.authJsonPath)).openai).toBeDefined();

    expect(await readText(fixture.envPath)).toBe(
      "UNRELATED=value\nGITHUB_TOKEN=unmigrated-github-token\nNOTE=合法 😀 �\n",
    );
  });

  it.each(["existing", "upserted", "deleted"] as const)(
    "preserves surviving %s exec provider passEnv sources",
    async (mode) => {
      const command = path.join(fixture.rootDir, "resolver.sh");
      await fs.writeFile(command, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
      const provider = { source: "exec" as const, command, passEnv: ["GH_TOKEN"] };
      await writeConfig({
        secrets: { providers: mode === "upserted" ? {} : { execmain: provider } },
        models: { providers: { openai: createOpenAiProviderConfig() } },
      });
      await writeProfiles({});
      await fs.appendFile(fixture.envPath, "GH_TOKEN=sk-openai-plaintext\n");
      await apply(
        createPlan({
          targets: [
            createOpenAiProviderTarget({
              ref: { ...OPENAI_API_KEY_ENV_REF, id: "OPENAI_KEY_NEXT" },
            }),
          ],
          options: SCRUB_OPTIONS,
          ...(mode === "upserted" ? { providerUpserts: { execmain: provider } } : {}),
          ...(mode === "deleted" ? { providerDeletes: ["execmain"] } : {}),
        }),
        true,
        true,
      );
      expect(await readText(fixture.envPath)).toBe(
        mode === "deleted"
          ? "UNRELATED=value\n"
          : "UNRELATED=value\nGH_TOKEN=sk-openai-plaintext\n",
      );
    },
  );

  it.each(["active", "unavailable", "deleted"] as const)(
    "retains only available %s plugin-managed passEnv sources",
    async (mode) => {
      const integration = createPluginSecretProviderFixture();
      try {
        const plugin = expectDefined(integration.manifestRegistry.plugins[0], "fixture plugin");
        expectDefined(plugin.secretProviderIntegrations?.vault, "fixture integration").passEnv = [
          "GH_TOKEN",
        ];
        vi.spyOn(pluginManifestRegistry, "loadPluginManifestRegistryCore").mockReturnValue(
          integration.manifestRegistry,
        );
        await writeConfig({
          ...integration.config,
          ...(mode === "unavailable"
            ? { plugins: { entries: { [plugin.id]: { enabled: false } } } }
            : {}),
          models: { providers: { openai: createOpenAiProviderConfig() } },
        });
        await writeProfiles({});
        await fs.appendFile(fixture.envPath, "GH_TOKEN=sk-openai-plaintext\n");
        await apply(
          createPlan({
            targets: [
              createOpenAiProviderTarget({
                ref: { ...OPENAI_API_KEY_ENV_REF, id: "OPENAI_KEY_NEXT" },
              }),
            ],
            options: SCRUB_OPTIONS,
            ...(mode === "deleted" ? { providerDeletes: ["vault"] } : {}),
          }),
        );
        expect(await readText(fixture.envPath)).toBe(
          mode === "active"
            ? "UNRELATED=value\nGH_TOKEN=sk-openai-plaintext\n"
            : "UNRELATED=value\n",
        );
      } finally {
        await fs.rm(integration.rootDir, { recursive: true, force: true });
      }
    },
  );

  it.each([undefined, { scrubEnv: false }])(
    "preserves durable env refs through a fresh resolution (%j)",
    async (options) => {
      const credential = "fake-retained-credential";
      const configDir = path.join(fixture.rootDir, "config");
      const configPath = path.join(configDir, "openclaw.json");
      const configEnvPath = path.join(configDir, ".env");
      await fs.mkdir(configDir, { recursive: true });
      await writeJsonFile(configPath, {
        models: { providers: { openai: createOpenAiProviderConfig(credential) } },
      });
      fixture.env.OPENCLAW_CONFIG_PATH = configPath;
      fixture.env.OPENAI_API_KEY = credential;
      await writeProfiles({ "openai:default": apiKey(credential) });
      const source = `OPENAI_API_KEY=old-value\nexport OPENAI_API_KEY="${credential}"\n`;
      const residue = `GH_TOKEN=${credential}\n`;
      const adjacent = `OPENAI_API_KEY=config-adjacent-value\n`;
      await fs.writeFile(fixture.envPath, source + residue);
      await fs.writeFile(configEnvPath, adjacent + residue);
      const plan = createPlan({
        targets: [createOpenAiProviderTarget(), createAuthTarget()],
        options,
      });
      const before = await snapshot();
      await expect(apply(plan, false)).resolves.toMatchObject({ mode: "dry-run" });
      expect(await snapshot()).toEqual(before);
      await expect(apply(plan)).resolves.toMatchObject({ mode: "write" });
      const expectedResidue = options?.scrubEnv === false ? residue : "";
      expect(await readText(fixture.envPath)).toBe(source + expectedResidue);
      expect(await readText(configEnvPath)).toBe(adjacent + expectedResidue);
      const { OPENAI_API_KEY: _exported, ...freshEnv } = fixture.env;
      const config = await readJsonFile(configPath);
      const profile = (await readAuthStore(fixture)).profiles["openai:default"];
      expect(profile).toEqual({
        type: "api_key",
        provider: "openai",
        keyRef: OPENAI_API_KEY_ENV_REF,
      });
      await expect(
        resolveSecretRefValue(OPENAI_API_KEY_ENV_REF, {
          config,
          env: {
            ...freshEnv,
            ...parseDotEnv(await readText(configEnvPath)),
            ...parseDotEnv(await readText(fixture.envPath)),
          },
        }),
      ).resolves.toBe(credential);
    },
  );

  it.each([
    "config",
    "shorthand",
    "agent",
    "shared",
    "agent-inline-key",
    "shared-inline-token",
    "agent-token-precedence",
  ])("preserves an untouched %s env ref when providers share a credential", async (surface) => {
    const credential = "fake-shared-proxy-key";
    const ref = { ...OPENAI_API_KEY_ENV_REF, id: "ANTHROPIC_API_KEY" };
    const profile =
      surface === "agent-inline-key"
        ? { type: "api_key" as const, provider: "anthropic", key: "${ANTHROPIC_API_KEY}" }
        : surface === "shared-inline-token"
          ? { type: "token" as const, provider: "anthropic", token: "${ANTHROPIC_API_KEY}" }
          : surface === "agent-token-precedence"
            ? {
                type: "token" as const,
                provider: "anthropic",
                token: "${GH_TOKEN}",
                tokenRef: ref,
              }
            : { type: "api_key" as const, provider: "anthropic", keyRef: ref };
    const otherDir = path.join(fixture.rootDir, "other-agent");
    const config = {
      agents: {
        ownership: "explicit" as const,
        entries: { main: {}, other: { agentDir: otherDir } },
      },
      models: {
        providers: {
          openai: createOpenAiProviderConfig(credential),
          ...(surface === "config" || surface === "shorthand"
            ? {
                anthropic: createOpenAiProviderConfig(
                  surface === "config" ? ref : "${ANTHROPIC_API_KEY}",
                ),
              }
            : {}),
        },
      },
    };
    await writeConfig(config);
    await writeProfiles({});
    if (surface.startsWith("agent")) {
      await writeAgentStore(otherDir, { "anthropic:other": profile });
      if (surface === "agent-token-precedence") {
        writePersistedAuthProfileStoreRaw(
          createAuthProfileStoreFixture({ "anthropic:other": profile }),
          otherDir,
        );
      }
    }
    if (surface.startsWith("shared")) {
      saveAuthProfileStore(
        createAuthProfileStoreFixture({ "anthropic:shared": profile }),
        undefined,
        { sharedStoreWrite: true, syncExternalCli: false },
      );
    }
    fixture.env.ANTHROPIC_API_KEY = credential;
    const source = `ANTHROPIC_API_KEY=${credential}\nUNRELATED=preserve-me\n`;
    await fs.writeFile(fixture.envPath, `${source}GH_TOKEN=${credential}\n`);
    const plan = createPlan({
      targets: [
        createOpenAiProviderTarget({
          ref: { ...OPENAI_API_KEY_ENV_REF, id: "OPENAI_KEY_NEXT" },
        }),
      ],
    });
    await apply(plan);
    expect(await readText(fixture.envPath)).toBe(source);
    const storedProfile = surface.startsWith("agent")
      ? (await readAuthStore({ ...fixture, agentDir: otherDir })).profiles["anthropic:other"]
      : surface.startsWith("shared")
        ? loadPersistedSharedAuthProfileStore(fixture.env)?.profiles["anthropic:shared"]
        : undefined;
    let effectiveRef: SecretRef = ref;
    if (surface.startsWith("agent") || surface.startsWith("shared")) {
      const persistedProfile = expectDefined(storedProfile, "persisted credential");
      expect(persistedProfile).toEqual(profile);
      if (persistedProfile.type === "oauth") {
        throw new Error("expected a static credential");
      }
      const resolved = resolveSecretInputRef({
        value: persistedProfile.type === "api_key" ? persistedProfile.key : persistedProfile.token,
        refValue:
          persistedProfile.type === "api_key" ? persistedProfile.keyRef : persistedProfile.tokenRef,
      });
      expect(resolved.ref).toEqual(ref);
      effectiveRef = expectDefined(resolved.ref, "persisted credential reference");
    }
    await expect(
      resolveSecretRefValue(effectiveRef, {
        config: await readJsonFile(fixture.configPath),
        env: parseDotEnv(await readText(fixture.envPath)),
      }),
    ).resolves.toBe(credential);
  });

  it("scrubs an env ref overwritten at the same destination", async () => {
    const replacement = { ...OPENAI_API_KEY_ENV_REF, id: "OPENAI_KEY_NEXT" };
    const plan = createPlan({
      targets: [
        createOpenAiProviderTarget(),
        createAuthTarget(),
        createOpenAiProviderTarget({ ref: replacement }),
        { ...createAuthTarget(), ref: replacement },
      ],
    });
    await apply(plan);
    expect(await readText(fixture.envPath)).toBe("UNRELATED=value\n");
  });

  it.each([
    [
      "preserves tokenRef",
      "token",
      { token: "sk-token-plaintext", tokenRef: OPENAI_API_KEY_ENV_REF }, // pragma: allowlist secret
      { tokenRef: OPENAI_API_KEY_ENV_REF },
    ],
    [
      "preserves credentials without a valid replacement ref",
      "api_key",
      { key: "sk-openai-plaintext", keyRef: "secretref-managed" }, // pragma: allowlist secret
      { key: "sk-openai-plaintext" }, // pragma: allowlist secret
    ],
  ] as const)("provider scrub %s", async (_name, type, fields, remaining) => {
    writePersistedAuthProfileStoreRaw(
      createAuthProfileStoreFixture({ "openai:default": { type, provider: "openai", ...fields } }),
      fixture.agentDir,
    );
    await apply(scrubPlan());
    expect((await readAuthStore(fixture)).profiles["openai:default"]).toEqual({
      type,
      provider: "openai",
      ...remaining,
    });
  });

  it("preserves another agent's credential and fresh authorization during provider migration", async () => {
    const otherDir = path.join(fixture.stateDir, "agents", "other", "agent");
    const otherProfile = apiKey("fake-other-account-key");
    await writeAgentStore(otherDir, { "openai:default": otherProfile });
    await writeConfig({
      agents: { ownership: "explicit", entries: { main: {}, other: {} } },
      models: { providers: { openai: createOpenAiProviderConfig() } },
    });
    const plan = createPlan({
      targets: [createOpenAiProviderTarget(), createAuthTarget()],
      options: SCRUB_OPTIONS,
    });
    const result = await apply(plan);
    expect((await readAuthStore(fixture)).profiles["openai:default"]).toEqual({
      type: "api_key",
      provider: "openai",
      keyRef: OPENAI_API_KEY_ENV_REF,
    });
    const authorization = await captureAuthProfileAuthorization({
      profileId: "openai:default",
      agentDir: otherDir,
      assertCurrent() {},
    });
    try {
      expect(authorization.assertCurrent).not.toThrow();
      expect(
        (await readAuthStore({ ...fixture, agentDir: otherDir })).profiles["openai:default"],
      ).toEqual(otherProfile);
      expect(result.warnings).toEqual([expect.stringContaining('Auth profile "openai:default"')]);
      expect(result.warnings[0]).toContain(otherDir);
      expect(result.warnings[0]).toContain("explicit auth-profile target");
    } finally {
      authorization.dispose();
    }
  });

  it("keeps shared and implicit agent writes inside the explicitly routed state root", async () => {
    const ambientStateDir = path.join(fixture.rootDir, "ambient-state");
    const ambientMainDir = path.join(ambientStateDir, "agents", "main", "agent");
    const ambientOpsDir = path.join(ambientStateDir, "agents", "ops", "agent");
    vi.stubEnv("OPENCLAW_STATE_DIR", ambientStateDir);
    for (const [agentDir, suffix] of [
      [ambientMainDir, "shared"],
      [ambientOpsDir, "ops"],
    ] as const) {
      await writeAgentStore(agentDir, {
        [`openai:ambient-${suffix}`]: apiKey(`sk-ambient-${suffix}`),
      });
    }
    await writeConfig({
      agents: { entries: { ops: {} } },
      models: { providers: { openai: createOpenAiProviderConfig() } },
    });
    const insertState = openOpenClawStateDatabase({ env: fixture.env }).db.prepare(
      "INSERT INTO config_machine_state (state_key, value_json, updated_at_ms) VALUES (?, ?, 1)",
    );
    insertState.run("auth.sharedStore", JSON.stringify({ location: "state-db" }));
    insertState.run(
      "authProfiles.store",
      JSON.stringify(
        createAuthProfileStoreFixture({
          "openai:target-shared": apiKey("sk-target-shared"),
        }),
      ),
    );
    noteCommittedSharedAuthStoreOwnership({ location: "state-db" }, fixture.env);

    await apply(scrubPlan());

    expect(readPersistedSharedAuthProfileStoreRaw(fixture.env)).toEqual({
      version: 1,
      profiles: {
        "openai:target-shared": apiKey("sk-target-shared"),
      },
    });
    expect(readPersistedAuthProfileStoreRaw(ambientMainDir)).toMatchObject({
      profiles: { "openai:ambient-shared": { key: "sk-ambient-shared" } },
    });
    expect(readPersistedAuthProfileStoreRaw(ambientOpsDir)).toMatchObject({
      profiles: { "openai:ambient-ops": { key: "sk-ambient-ops" } },
    });
    expect(
      readPersistedAuthProfileStoreRaw(path.join(fixture.stateDir, "agents", "ops", "agent")),
    ).toBeNull();
  });

  it("skips exec SecretRef checks during dry-run unless explicitly allowed", async () => {
    if (process.platform === "win32") {
      return;
    }
    const execLogPath = path.join(fixture.rootDir, "exec-calls.log");
    await writeOpenAiExecResolverConfig(fixture, execLogPath);

    const plan = createOpenAiExecProviderPlan();
    const dryRunSkipped = await apply(plan, false);
    expect(dryRunSkipped).toMatchObject({
      mode: "dry-run",
      skippedExecRefs: 1,
      checks: { resolvabilityComplete: false },
    });
    await expect(fs.stat(execLogPath)).rejects.toMatchObject({ code: "ENOENT" });

    const dryRunAllowed = await apply(plan, false, true);
    expect(dryRunAllowed).toMatchObject({ mode: "dry-run", skippedExecRefs: 0 });
    const callLog = await readText(execLogPath);
    expect(callLog.split("\n").some((line) => line.trim().length > 0)).toBe(true);
  });

  it.each([
    ["refs", createOpenAiExecProviderPlan()],
    [
      "provider upserts",
      createPlan({
        targets: [createOpenAiProviderTarget()],
        providerUpserts: { execmain: { source: "exec", command: "/bin/echo", args: ["ok"] } },
        options: NO_SCRUB,
      }),
    ],
  ] as const)("rejects write mode with exec %s unless allowExec is set", async (_kind, plan) => {
    await expect(apply(plan)).rejects.toThrow(
      "Plan contains exec SecretRefs/providers. Re-run with --allow-exec.",
    );
  });

  it("preserves relocated shared inheritance when applying an agent SecretRef", async () => {
    const sharedDir = path.join(fixture.rootDir, "relocated-shared");
    const agentDir = path.join(fixture.rootDir, "ops-agent");
    fixture.env.OPENCLAW_AGENT_DIR = sharedDir;
    vi.stubEnv("OPENCLAW_STATE_DIR", fixture.stateDir);
    vi.stubEnv("OPENCLAW_AGENT_DIR", sharedDir);
    noteCommittedSharedAuthStoreOwnership({ location: "legacy-main" }, fixture.env);
    registerResolvedAgentDir({ agentId: "ops", agentDir });
    const shared = await writeAgentStore(sharedDir, {
      "openai:inherited": apiKey("fake-inherited"),
    });
    await writeAgentStore(agentDir, {
      "openai:local": apiKey("fake-local"),
    });
    await writeConfig({ agents: { entries: { ops: { agentDir } } } });
    publishStore(agentDir);
    expect(getRuntimeAuthProfileStoreSnapshot(agentDir)?.profiles["openai:inherited"]).toEqual(
      shared.profiles["openai:inherited"],
    );
    await apply(targetPlan(createAuthTarget("ops", "openai:local")));
    expect(readPersistedAuthProfileStoreRaw(agentDir)).toMatchObject({
      profiles: { "openai:local": { keyRef: OPENAI_API_KEY_ENV_REF } },
    });
    expect(readPersistedAuthProfileStoreRaw(sharedDir)).toEqual(shared);
    const runtime = getRuntimeAuthProfileStoreSnapshot(agentDir);
    expect(runtime?.profiles["openai:inherited"]).toEqual(shared.profiles["openai:inherited"]);
    expect(runtime?.profiles["openai:default"]).toBeUndefined();
  });

  it("preserves a profile saved during preflight and rejects the stale apply", async () => {
    const agentDir = path.join(fixture.stateDir, "agents", "worker", "agent");
    const profiles = { "openai:default": apiKey("original") };
    await writeAgentStore(agentDir, profiles);
    const credential = apiKey("concurrent");
    prepareSecretsRuntimeSnapshotMock.mockImplementationOnce(async () => {
      await upsertAuthProfileAsync({ agentDir, profileId: "openai:second", credential });
    });

    await expect
      .soft(apply(targetPlan(createAuthTarget("worker"))))
      .rejects.toThrow("Saved account data changed");
    expect((await readAuthStore({ ...fixture, agentDir })).profiles).toEqual({
      ...profiles,
      "openai:second": credential,
    });
  });

  it("rolls back committed auth rows when runtime publication fails", async () => {
    await writeProfiles({ "openai:default": apiKey("fake") });
    const before = persisted();
    const plan = targetPlan(createAuthTarget("main", "openai:default", "openai"));
    publishStore(fixture.agentDir);
    const publicationFailure = failNextRuntimeAuthSnapshotPublication();

    await expect(apply(plan)).rejects.toThrow("auth profile runtime publication failed");

    expect(publicationFailure).toHaveBeenCalledOnce();
    expect(persisted()).toEqual(before);
  });

  it("atomically deletes a newly created auth store when a later auth write fails", async () => {
    const firstAgentDir = path.join(fixture.rootDir, "custom-first-agent");
    const secondAgentDir = path.join(fixture.rootDir, "custom-second-agent");
    const firstStorePath = resolveAuthProfileDatabasePath(firstAgentDir);
    await configureAgents(firstAgentDir, secondAgentDir);
    const firstState = { version: 1 as const, order: { openai: ["openai:preexisting"] } };
    registerResolvedAgentDir({ agentId: "first", agentDir: firstAgentDir, env: fixture.env });
    const firstDatabase = openOpenClawAgentDatabase({ agentId: "first", path: firstStorePath });
    writePersistedAuthProfileStateRaw(firstState, firstAgentDir, firstDatabase);
    replaceRuntimeAuthProfileStoreSnapshots([
      { agentDir: firstAgentDir, store: { profiles: {}, ...firstState } },
    ]);
    const firstMutationRevision = mutationRevision(firstAgentDir);
    const plan = failSecondAgentWrite(secondAgentDir, "injected second auth store failure");

    await expect(apply(plan)).rejects.toThrow("injected second auth store failure");

    expect(await fs.stat(firstStorePath)).toBeDefined();
    expect(persisted(firstAgentDir)).toEqual({ credentials: null, state: firstState });
    expect(getRuntimeAuthProfileStoreSnapshot(firstAgentDir)).toMatchObject({
      profiles: {},
      order: firstState.order,
    });
    expect(mutationRevision(firstAgentDir)).toBeGreaterThan(firstMutationRevision);
  });

  it.each(["credentials", "state"] as const)(
    "preserves a concurrent auth %s write when a later auth store write fails",
    async (concurrentMutation) => {
      const firstAgentDir = path.join(fixture.rootDir, `concurrent-${concurrentMutation}-agent`);
      const secondAgentDir = path.join(fixture.rootDir, "concurrent-failing-agent");
      registerResolvedAgentDir({ agentId: "first", agentDir: firstAgentDir });
      registerResolvedAgentDir({ agentId: "second", agentDir: secondAgentDir });
      await configureAgents(firstAgentDir, secondAgentDir);
      const initialStore: AuthProfileStore = {
        version: 1,
        profiles: {
          "openai:default": apiKey("sk-before-apply"), // pragma: allowlist secret
          "openai:oauth": {
            type: "oauth",
            provider: "openai",
            access: "oauth-before-apply",
            refresh: "refresh-before-apply",
            expires: Date.now() + 60_000,
          },
        },
        order: { openai: ["openai:default"] },
      };
      saveAuthProfileStore(initialStore, firstAgentDir, { syncExternalCli: false });
      replaceRuntimeAuthProfileStoreSnapshots([{ agentDir: firstAgentDir, store: initialStore }]);
      const plan = failSecondAgentWrite(
        secondAgentDir,
        "injected concurrent second auth store failure",
      );

      mutateAuthStoreBeforeNextPublication(firstAgentDir, concurrentMutation);

      await expect(apply(plan)).rejects.toThrow("injected concurrent second auth store failure");

      const persistedStore = await readAuthStore({ ...fixture, agentDir: firstAgentDir });
      const runtime = getRuntimeAuthProfileStoreSnapshot(firstAgentDir);
      for (const store of [persistedStore, runtime]) {
        if (concurrentMutation === "credentials") {
          expect(store?.profiles["openai:oauth"]).toMatchObject({
            access: "oauth-concurrent",
            refresh: "refresh-concurrent",
          });
        } else {
          expect(store?.profiles["openai:default"]).toMatchObject({ key: "sk-before-apply" });
          expect(store?.order?.openai).toEqual(["openai:oauth", "openai:default"]);
        }
      }
    },
  );

  it("preserves unrelated oauth profiles while applying auth-profile key ref targets", async () => {
    const profiles = {
      "openai:static": apiKey("sk-openai-static"), // pragma: allowlist secret
      "openai:sidecar": {
        type: "oauth",
        provider: "openai",
        oauthRef: { id: "codex-sidecar-ref", provider: "openai" },
        email: "codex@example.invalid",
      },
      "anthropic:claude-cli": { provider: "claude-cli", type: "oauth" },
    };
    const order = {
      openai: ["openai:sidecar", "openai:static"],
      "claude-cli": ["anthropic:claude-cli"],
    };
    const lastGood = { openai: "openai:sidecar", "claude-cli": "anthropic:claude-cli" };
    await writeStore({ version: 1, profiles, order, lastGood });
    expect((await apply(targetPlan(createAuthTarget("main", "openai:static")))).changed).toBe(true);
    const store = await readAuthStore(fixture);
    expect(store).toMatchObject({
      order: { openai: order.openai },
      lastGood: { "claude-cli": lastGood["claude-cli"] },
    });
    expect(store.profiles).toEqual({
      "openai:static": { type: "api_key", provider: "openai", keyRef: OPENAI_API_KEY_ENV_REF },
      "openai:sidecar": expect.objectContaining({
        type: "oauth",
        provider: "openai",
        email: "codex@example.invalid",
      }),
      "anthropic:claude-cli": { provider: "claude-cli", type: "oauth" },
    });
  });

  it("is idempotent on repeated write applies", async () => {
    const envBefore = Buffer.from([0xff]);
    await fs.writeFile(fixture.envPath, envBefore);
    const plan = scrubPlan();

    const first = await apply(plan);
    expect(first.changed).toBe(true);
    const before = await fileSnapshot();
    const storeBefore = JSON.stringify(await readAuthStore(fixture));
    await fs.chmod(fixture.configPath, 0o400);
    expect((await apply(plan)).mode).toBe("write");
    const after = await fileSnapshot();
    expect({ ...after, config: stripVolatileConfigMeta(after.config) }).toEqual({
      ...before,
      config: stripVolatileConfigMeta(before.config),
    });
    expect(JSON.stringify(await readAuthStore(fixture))).toBe(storeBefore);
    expect(await fs.readFile(fixture.envPath)).toEqual(envBefore);
  });

  it("rejects prototype-like plan target paths", async () => {
    const target = {
      type: "skills.entries.apiKey",
      path: "skills.entries.__proto__.apiKey",
      pathSegments: ["skills", "entries", "__proto__", "apiKey"],
      ref: OPENAI_API_KEY_ENV_REF,
    };
    await expect(apply(createPlan({ targets: [target] }), false)).rejects.toThrow(
      "Invalid plan target path",
    );
  });

  it("applies provider upserts and deletes from plan", async () => {
    const { apiKey: _key, ...openai } = createOpenAiProviderConfig();
    await writeConfig({
      secrets: {
        providers: {
          envmain: { source: "env" },
          fileold: { source: "file", path: "/tmp/old-secrets.json", mode: "json" },
        },
      },
      models: { providers: { openai } },
    });

    const plan = createPlan({
      providerUpserts: {
        filemain: { source: "file", path: "/tmp/new-secrets.json", mode: "json" },
      },
      providerDeletes: ["fileold"],
      targets: [],
    });

    const nextConfig = await project(plan);
    expect(nextConfig.secrets?.providers?.fileold).toBeUndefined();
    expect(nextConfig.secrets?.providers?.filemain).toEqual({
      source: "file",
      path: "/tmp/new-secrets.json",
      mode: "json",
    });
  });

  it("enables plugin owners for plugin-managed exec provider upserts", async () => {
    await writeConfig({
      plugins: { entries: { vault: { hooks: { allowConversationAccess: false } } } },
    });

    const nextConfig = await project(createPluginProviderPlan());
    expect(nextConfig.plugins?.entries?.vault).toEqual({
      hooks: { allowConversationAccess: false },
      enabled: true,
    });
  });

  it.each([
    ["globally disabled", { enabled: false }, "plugins.enabled is false."],
    ["normalized owner denied", { deny: ["Vault"] }, 'plugins.deny includes "vault".'],
    [
      "normalized owner disabled",
      { entries: { Vault: { enabled: false } } },
      "plugins.entries.vault.enabled is false.",
    ],
    [
      "absent from allowlist",
      { allow: ["openai"] },
      'plugins.allow does not include "vault". Add the plugin to plugins.allow before applying this plan.',
    ],
  ] as const)(
    "rejects plugin-managed exec provider upserts when %s",
    async (_policy, plugins, reason) => {
      await writeConfig({ plugins });
      await expect(project(createPluginProviderPlan())).rejects.toThrow(
        `Cannot apply plugin-managed SecretRef provider "vault" because ${reason}`,
      );
    },
  );

  it("scrubs canonical state without touching an existing legacy directory", async () => {
    const homeDir = tempDirs.make("openclaw-secrets-apply-root-");
    const canonical = await createApplyFixture(homeDir);
    const clawdbotDir = path.join(homeDir, ".clawdbot");
    const clawdbotEnvPath = path.join(clawdbotDir, ".env");
    await fs.mkdir(clawdbotDir, { recursive: true });
    const env = {
      HOME: homeDir,
      OPENAI_API_KEY: "sk-openai-plaintext", // pragma: allowlist secret
      OPENAI_KEY_NEXT: "fake-next-key",
    };

    await writeJsonFile(canonical.configPath, {
      models: { providers: { openai: createOpenAiProviderConfig() } },
    });
    await writeJsonFile(canonical.authStorePath, createAuthProfileStoreFixture({}));
    await fs.writeFile(
      canonical.envPath,
      "OPENAI_API_KEY=sk-openai-plaintext\nUNRELATED=value\n", // pragma: allowlist secret
      "utf8",
    );
    await fs.writeFile(
      clawdbotEnvPath,
      "OPENAI_API_KEY=sk-should-not-touch\nUNRELATED=legacy\n", // pragma: allowlist secret
      "utf8",
    );

    const plan = scrubPlan();
    expect(await runSecretsApply({ plan, env, write: true })).toMatchObject({
      mode: "write",
      changed: true,
    });

    expect(await readText(canonical.envPath)).toBe("UNRELATED=value\n");
    expect(await readText(clawdbotEnvPath)).toBe(
      "OPENAI_API_KEY=sk-should-not-touch\nUNRELATED=legacy\n",
    );
  });

  it("preserves normalized restrictive plugin allowlist entries for plugin-managed exec provider upserts", async () => {
    await writeConfig({ plugins: { allow: ["Vault"] } });

    const nextConfig = await project(createPluginProviderPlan());
    expect(nextConfig.plugins?.allow).toEqual(["Vault"]);
    expect(nextConfig.plugins?.entries?.vault).toEqual({ enabled: true });
  });

  it.each(["valid", "config", "config-env", "state-env"])(
    "safely rewrites config and external env files (%s bytes)",
    async (encoding) => {
      await writeProfiles({});
      const configDir = path.join(fixture.rootDir, "config");
      const configPath = path.join(configDir, "openclaw.json");
      const configEnvPath = path.join(configDir, ".env");
      await fs.mkdir(configDir, { recursive: true });
      await fs.copyFile(fixture.configPath, configPath);
      await fs.copyFile(fixture.envPath, configEnvPath);
      fixture.env.OPENCLAW_CONFIG_PATH = configPath;
      if (encoding !== "valid") {
        const file =
          encoding === "config"
            ? configPath
            : encoding === "config-env"
              ? configEnvPath
              : fixture.envPath;
        const bytes = await fs.readFile(file);
        const marker = encoding === "config" ? "sk-openai-plaintext" : "UNRELATED=value";
        const index = bytes.indexOf(marker);
        expect(index).toBeGreaterThanOrEqual(0);
        bytes[index + (encoding === "config" ? 0 : "UNRELATED=".length)] = 0xff;
        await fs.writeFile(file, bytes);
        const paths = [configPath, configEnvPath, fixture.envPath];
        const before = await Promise.all(paths.map((pathname) => fs.readFile(pathname)));
        await expect(apply(scrubPlan())).rejects.toThrow("valid UTF-8");
        expect(await Promise.all(paths.map((pathname) => fs.readFile(pathname)))).toEqual(before);
        return;
      }

      const applied = await apply(scrubPlan());

      expect(applied.changedFiles).toEqual(
        expect.arrayContaining([configEnvPath, fixture.envPath]),
      );
      await expect(fs.readFile(configEnvPath, "utf8")).resolves.toBe("UNRELATED=value\n");
      await expect(fs.readFile(fixture.envPath, "utf8")).resolves.toBe("UNRELATED=value\n");
    },
  );
});
