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
import { setRuntimeConfigSnapshotRefreshHandler } from "../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveSecretInputRef, type SecretRef } from "../config/types.secrets.js";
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
import { createChannelSecretTargetRegistryEntries } from "./channel-secret-basic-runtime.js";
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

async function writeOpenAiExecResolver(fixture: ApplyFixture, execLogPath: string) {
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

  return {
    source: "exec" as const,
    command: execScriptPath,
    jsonOnly: true,
    timeoutMs: 20_000,
    noOutputTimeoutMs: 10_000,
  };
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
    setRuntimeConfigSnapshotRefreshHandler(null);
    clearRuntimeAuthProfileStoreSnapshots();
    await closeOpenClawAgentDatabasesAsync();
    await closeOpenClawStateDatabaseAsync();
    closeOpenClawAgentDatabasesForTest();
    closeOpenClawStateDatabaseForTest();
    vi.unstubAllEnvs();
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

  it("keeps selected references usable when replacing their provider", async () => {
    const previous = { source: "env", provider: "saved", id: "OLD_KEY" };
    const ref = { ...OPENAI_API_KEY_ENV_REF, provider: "saved" };
    const saved = { source: "env" as const, allowlist: [ref.id] };
    await writeConfig({
      secrets: { providers: { saved: { source: "env", allowlist: [previous.id] } } },
      models: {
        providers: {
          openai: { ...createOpenAiProviderConfig(), headers: { Cookie: previous } },
        },
      },
    });
    await apply({
      ...targetPlan(
        createOpenAiProviderTarget({ ref }),
        createOpenAiProviderTarget({
          type: "models.providers.headers",
          path: "models.providers.openai.headers.Cookie",
          ref,
        }),
      ),
      providerUpserts: { saved },
    });
    expect(await readJsonFile(`${fixture.configPath}.bak`)).toMatchObject({
      secrets: { providers: { saved } },
      models: { providers: { openai: { apiKey: ref, headers: { Cookie: ref } } } },
    });
  });

  it("keeps an unchanged reference provider in its include when restoring the root", async () => {
    const saved = { source: "env" as const, allowlist: [OPENAI_API_KEY_ENV_REF.id] };
    const secrets = { $include: "providers.json" };
    await writeJsonFile(path.join(fixture.stateDir, "providers.json"), { providers: { saved } });
    await writeConfig({ secrets, models: { providers: { openai: createOpenAiProviderConfig() } } });
    const ref = { ...OPENAI_API_KEY_ENV_REF, provider: "saved" };
    await apply({
      ...targetPlan(createOpenAiProviderTarget({ ref })),
      providerUpserts: { saved },
    });
    const backup = await readJsonFile(`${fixture.configPath}.bak`);
    expect(backup.secrets).toEqual(secrets);
    expect(backup).toHaveProperty("models.providers.openai.apiKey", ref);
  });

  it.skipIf(process.platform === "win32")(
    "keeps inherited arguments out of a changed provider override in the recovery copy",
    async () => {
      const provider = await writeOpenAiExecResolver(fixture, path.join(fixture.rootDir, "calls"));
      const inherited = { ...provider, args: ["inherited"] };
      await writeJsonFile(path.join(fixture.stateDir, "providers.json"), {
        providers: { execmain: inherited },
      });
      await writeConfig({
        secrets: { $include: "providers.json", providers: { execmain: { timeoutMs: 15_000 } } },
        models: { providers: { openai: createOpenAiProviderConfig() } },
      });
      const plan = createOpenAiExecProviderPlan();
      plan.providerUpserts = { execmain: { ...inherited, timeoutMs: 12_000 } };

      await apply(plan, true, true);

      const backup = await readJsonFile(`${fixture.configPath}.bak`);
      expect(backup.secrets).toEqual({
        $include: "providers.json",
        providers: { execmain: { timeoutMs: 12_000 } },
      });
    },
  );

  it.each([false, true])(
    "restores sibling refs from recovery copies (include: %s)",
    async (include) => {
      const pluginDir = path.join(fixture.stateDir, "extensions", "sibling");
      await fs.mkdir(pluginDir, { recursive: true });
      await writeJsonFile(path.join(pluginDir, "openclaw.plugin.json"), {
        id: "sibling",
        channels: ["sibling"],
        configSchema: { type: "object", properties: {}, additionalProperties: false },
        channelConfigs: {
          sibling: {
            schema: {
              type: "object",
              properties: { token: { type: "string" }, tokenRef: { type: "object" } },
              additionalProperties: false,
            },
          },
        },
      });
      await fs.writeFile(path.join(pluginDir, "index.js"), "module.exports = {};\n");
      const entries = createChannelSecretTargetRegistryEntries({
        channelKey: "sibling",
        channel: [{ path: "token", refPath: "tokenRef", secretShape: "sibling_ref" }],
      });
      await fs.writeFile(
        path.join(pluginDir, "secret-contract-api.cjs"),
        `module.exports = { secretTargetRegistryEntries: ${JSON.stringify(entries)} };\n`,
      );
      const channel = { token: "synthetic-channel-token" };
      const file = include ? path.join(fixture.stateDir, "channel.json") : fixture.configPath;
      if (include) {
        await writeJsonFile(file, channel);
      }
      await writeConfig({
        plugins: { allow: ["sibling"], load: { paths: [pluginDir] } },
        channels: { sibling: include ? { $include: "channel.json" } : channel },
      });
      const plan = targetPlan({
        type: "channels.sibling.token",
        path: "channels.sibling.token",
        ref: OPENAI_API_KEY_ENV_REF,
      });
      await apply(plan);
      const recovery = await readText(`${file}.bak`);
      expect(recovery).not.toContain(channel.token);
      await fs.writeFile(file, recovery);
      await expect(apply(plan, false)).resolves.toMatchObject({ changed: false, refsChecked: 1 });
    },
  );

  it("scrubs a selected header in the include recovery copy only", async () => {
    const file = path.join(fixture.stateDir, "models.json");
    const root = { models: { $include: "models.json" } };
    const openai = {
      ...createOpenAiProviderConfig(),
      headers: { Cookie: "synthetic-cookie", "X-Client": "keep" },
    };
    await writeConfig(root);
    await writeJsonFile(file, { providers: { openai } });
    const target = createOpenAiProviderTarget({
      type: "models.providers.headers",
      path: "models.providers.openai.headers.Cookie",
    });
    await apply(targetPlan(target));
    expect(await readJsonFile(`${file}.bak`)).toEqual({
      providers: { openai: { ...openai, headers: { ...openai.headers, Cookie: target.ref } } },
    });
    expect(await readJsonFile(fixture.configPath)).toEqual(root);
  });

  it("preflights and applies one-way scrub without plaintext backups", async () => {
    await fs.appendFile(
      fixture.envPath,
      "GH_TOKEN=sk-openai-plaintext\nGITHUB_TOKEN=unmigrated-github-token\nNOTE=合法 😀 �\n", // pragma: allowlist secret
    );
    const ref = { ...OPENAI_API_KEY_ENV_REF, id: "OPENAI_KEY_NEXT" };
    const openai = { ...createOpenAiProviderConfig(), headers: { Cookie: OPENAI_API_KEY_ENV_REF } };
    await writeConfig({ models: { providers: { openai } } });
    const plan = createPlan({
      targets: [
        createOpenAiProviderTarget({ ref }),
        createOpenAiProviderTarget({
          type: "models.providers.headers",
          path: "models.providers.openai.headers.Cookie",
          ref,
        }),
        { ...createAuthTarget(), ref },
      ],
      options: SCRUB_OPTIONS,
    });
    const before = await snapshot();
    const backup = `${fixture.configPath}.bak`;
    await fs.writeFile(backup, "older recovery copy");
    await fs.writeFile(`${backup}.manual`, before.config);

    const dryRun = await apply(plan, false);
    expect(dryRun).toMatchObject({
      mode: "dry-run",
      changed: true,
      skippedExecRefs: 0,
      checks: { resolvabilityComplete: true },
    });
    expect(await snapshot()).toEqual(before);
    expect(await readText(backup)).toBe("older recovery copy");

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

    const migrated = { ...openai, apiKey: ref, headers: { Cookie: ref } };
    expect(await readJsonFile(fixture.configPath)).toMatchObject({
      models: { providers: { openai: migrated } },
    });
    expect(await readJsonFile(backup)).toEqual({ models: { providers: { openai: migrated } } });
    expect(await readText(`${backup}.1`)).toBe("older recovery copy");
    expect(await readText(`${backup}.manual`)).toBe(before.config);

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
    const execmain = await writeOpenAiExecResolver(fixture, execLogPath);
    await writeConfig({
      secrets: { providers: { execmain } },
      models: { providers: { openai: createOpenAiProviderConfig() } },
    });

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

  it("preserves the include and rolls back auth rows when runtime publication fails", async () => {
    const file = path.join(fixture.stateDir, "models.json");
    await writeConfig({ models: { $include: "models.json" } });
    await writeJsonFile(file, { providers: { openai: createOpenAiProviderConfig() } });
    const original = await readText(file);
    await writeProfiles({ "openai:default": apiKey("fake") });
    const before = persisted();
    const plan = targetPlan(createOpenAiProviderTarget(), createAuthTarget());
    publishStore(fixture.agentDir);
    const publicationFailure = failNextRuntimeAuthSnapshotPublication();

    await expect(apply(plan)).rejects.toThrow("auth profile runtime publication failed");

    expect(publicationFailure).toHaveBeenCalledOnce();
    expect(persisted()).toEqual(before);
    expect(await readText(file)).toBe(original);
    await expect(fs.stat(`${file}.bak`)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.each([
    ["root", "unknown"],
    ["include", "restored"],
    ["include", "not-restored"],
    ["include", "unknown"],
  ] as const)(
    "keeps accounts and env consistent after %s rollback is %s",
    async (owner, status) => {
      const previous = { ...OPENAI_API_KEY_ENV_REF, provider: "old" };
      const ref = { ...previous, provider: "saved", id: "OPENAI_KEY_NEXT" };
      const secrets = { providers: { old: { source: "env", allowlist: [previous.id] } } };
      const file =
        owner === "root" ? fixture.configPath : path.join(fixture.stateDir, "secrets.json");
      await writeConfig(owner === "root" ? { secrets } : { secrets: { $include: "secrets.json" } });
      if (owner === "include") {
        await writeJsonFile(file, secrets);
      }
      await writeProfiles({
        "openai:default": { type: "api_key", provider: "openai", keyRef: previous },
        "openai:plaintext": apiKey(fixture.env.OPENAI_API_KEY!),
      });
      const originalEnv = `OPENAI_API_KEY=${fixture.env.OPENAI_API_KEY}\nUNRELATED=value\n`;
      await fs.writeFile(fixture.envPath, originalEnv);
      const before = persisted();
      if (owner === "root") {
        const rename = fsNode.renameSync;
        vi.spyOn(fsNode, "renameSync").mockImplementation((source, destination) => {
          rename(source, destination);
          if (destination === file) {
            const raw = fsNode.readFileSync(file);
            rename(file, `${file}.owned`);
            fsNode.writeFileSync(file, raw, { mode: 0o600 });
          }
        });
      } else {
        const readFile = fs.readFile.bind(fs);
        setRuntimeConfigSnapshotRefreshHandler({
          preflight: () => undefined,
          refresh: async () => {
            if (status === "not-restored") {
              await fs.appendFile(file, "\n");
            } else if (status === "unknown") {
              vi.spyOn(fs, "readFile").mockImplementation((...args) => {
                if (args[0] === file) {
                  return Promise.reject(
                    Object.assign(new Error("injected rollback read failure"), { code: "EIO" }),
                  );
                }
                return readFile(...args);
              });
            }
            throw new Error("injected post-publication failure");
          },
        });
      }
      const failure = await apply(
        createPlan({
          targets: [
            { ...createAuthTarget(), ref },
            { ...createAuthTarget("main", "openai:plaintext"), ref },
          ],
          providerUpserts: { saved: { source: "env", allowlist: [ref.id] } },
          providerDeletes: [previous.provider],
          options: { ...NO_SCRUB, scrubEnv: true },
        }),
      ).catch((error: unknown) => error);
      vi.restoreAllMocks();
      expect(failure).toMatchObject({
        cause: {
          name: "ConfigWritePostCommitError",
          rollbackStatus: status,
          publication: "complete",
        },
      });
      if (owner === "root") {
        expect(await readText(file)).toBe(await readText(`${file}.owned`));
      } else {
        expect(failure).toHaveProperty(
          "cause.message",
          expect.stringContaining("injected post-publication failure"),
        );
      }
      const saved = await readJsonFile(file);
      const config = (owner === "root" ? saved : { secrets: saved }) as OpenClawConfig;
      const profile = (await readAuthStore(fixture)).profiles["openai:default"];
      expect(profile?.type).toBe("api_key");
      if (profile?.type !== "api_key") {
        throw new Error("saved API-key profile is missing");
      }
      await expect
        .soft(
          resolveSecretRefValue(expectDefined(profile.keyRef, "saved account reference"), {
            config,
            env: fixture.env,
          }),
        )
        .resolves.toBe(fixture.env.OPENAI_API_KEY);
      expect
        .soft(await readText(fixture.envPath))
        .toBe(status === "restored" ? originalEnv : "UNRELATED=value\n");
      if (status === "restored") {
        expect(persisted()).toEqual(before);
      } else {
        expect(profile).toEqual({ type: "api_key", provider: "openai", keyRef: ref });
      }
    },
  );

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

  it("keeps the provider needed by a migrated account in the included recovery file", async () => {
    const file = path.join(fixture.stateDir, "secrets.json");
    await writeConfig({ secrets: { $include: "secrets.json" } });
    await writeJsonFile(file, { providers: { existing: { source: "env" } } });
    const ref = { ...OPENAI_API_KEY_ENV_REF, provider: "saved" };
    await apply({
      ...targetPlan({ ...createAuthTarget(), ref }),
      providerUpserts: { saved: { source: "env" } },
    });
    expect(await readJsonFile(`${file}.bak`)).toHaveProperty("providers.saved.source", "env");
  });

  it("applies provider edits and restores a key through the built-in provider", async () => {
    const filemain = { source: "file", path: "/tmp/new-secrets.json", mode: "json" } as const;
    await writeConfig({
      secrets: {
        providers: {
          default: { source: "env", allowlist: ["OLD_KEY"] },
          fileold: { source: "file", path: "/tmp/old-secrets.json", mode: "json" },
        },
      },
      models: { providers: { openai: createOpenAiProviderConfig() } },
    });

    await apply({
      ...targetPlan(createOpenAiProviderTarget()),
      providerUpserts: { filemain },
      providerDeletes: ["default", "fileold"],
    });
    const config = await readJsonFile(fixture.configPath);
    expect(config).toHaveProperty("secrets.providers", { filemain });
    const backup = await readJsonFile(`${fixture.configPath}.bak`);
    expect(backup).toHaveProperty("secrets.providers.fileold.path", "/tmp/old-secrets.json");
    await expect(
      resolveSecretRefValue(OPENAI_API_KEY_ENV_REF, { config: backup, env: fixture.env }),
    ).resolves.toBe(fixture.env.OPENAI_API_KEY);
  });

  it("enables a plugin allowed through an include without copying the allowlist", async () => {
    const hooks = { allowConversationAccess: false };
    const plugins = { $include: "plugins.json", allow: ["openai"] };
    await writeJsonFile(path.join(fixture.stateDir, "plugins.json"), { allow: ["vault"] });
    await writeConfig({
      plugins: { ...plugins, entries: { vault: { hooks } } },
      models: { providers: { openai: createOpenAiProviderConfig() } },
    });
    const plan = createPluginProviderPlan();
    const ref = { source: "exec" as const, provider: "vault", id: "providers/openai/apiKey" };
    plan.targets = [createOpenAiProviderTarget({ ref })];
    vi.spyOn(await import("./resolve.js"), "resolveSecretRefValue").mockResolvedValue("synthetic");

    await apply(plan, true, true);

    const vault = { hooks, enabled: true };
    expect(await readJsonFile(fixture.configPath)).toHaveProperty("plugins.entries.vault", vault);
    const backup = await readJsonFile(`${fixture.configPath}.bak`);
    expect(backup.plugins).toEqual({ ...plugins, entries: { vault } });
    expect(backup).toHaveProperty("secrets.providers", plan.providerUpserts);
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
