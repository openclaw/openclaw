/** Tests secrets apply dry-run/write behavior across config and auth stores. */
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
import { resolveSecretInputRef, type SecretRef } from "../config/types.secrets.js";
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

  it.each([false, true])(
    "scrubs a released 2026.7.1 backup without migrating unrelated settings (defaults include: %s)",
    async (included) => {
      const authored = await fs.readFile(
        new URL(
          included
            ? "./test-fixtures/config-defaults-2026.7.1.json"
            : "./test-fixtures/config-backup-2026.7.1.json",
          import.meta.url,
        ),
        "utf8",
      );
      const raw = included ? JSON.stringify(JSON.parse(authored).agents.defaults) : authored;
      const expected = JSON.parse(raw);
      const memory = included ? expected.memorySearch : expected.agents.list[0].memorySearch;
      const sourcePath = included
        ? path.join(fixture.stateDir, "defaults.json")
        : fixture.configPath;
      if (included) {
        await writeJsonFile(sourcePath, { userTimezone: "UTC" });
      }
      await writeConfig(
        included
          ? { agents: { defaults: { $include: "defaults.json" } }, memory: { search: memory } }
          : { agents: { entries: { main: { memory: { search: memory } } } } },
      );
      const backupPath = sourcePath + ".bak.manual";
      await fs.writeFile(backupPath, raw);
      const target = included
        ? "memory.search.remote.apiKey"
        : "agents.entries.main.memory.search.remote.apiKey";
      const plan = targetPlan({
        type: included
          ? "memory.search.remote.apiKey"
          : "agents.entries.*.memory.search.remote.apiKey",
        path: target,
        ref: OPENAI_API_KEY_ENV_REF,
      });
      await apply(plan, false);
      expect(await readText(backupPath)).toBe(raw);

      await apply(plan);

      delete memory.remote.apiKey;
      expect(await readJsonFile(backupPath)).toEqual(expected);
      expect(await readJsonFile(fixture.configPath)).toHaveProperty(target, OPENAI_API_KEY_ENV_REF);
      const after = await readText(backupPath);
      await apply(plan);
      expect(await readText(backupPath)).toBe(after);
    },
  );

  it("scrubs historical defaults hidden by a canonical SecretRef", async () => {
    const expected = JSON.parse(
      await fs.readFile(
        new URL("./test-fixtures/config-defaults-2026.7.1.json", import.meta.url),
        "utf8",
      ),
    );
    const memory = { search: { remote: { apiKey: OPENAI_API_KEY_ENV_REF } } };
    expected.memory = memory;
    await writeConfig({ memory });
    const backupPath = `${fixture.configPath}.bak.manual`;
    await writeJsonFile(backupPath, expected);

    await apply(
      targetPlan({
        type: "memory.search.remote.apiKey",
        path: "memory.search.remote.apiKey",
        ref: OPENAI_API_KEY_ENV_REF,
      }),
    );

    delete expected.agents.defaults.memorySearch.remote.apiKey;
    expect(await readJsonFile(backupPath)).toEqual(expected);
  });

  it.each([false, true])(
    "removes migrated plaintext from every backup generation (include: %s)",
    async (included) => {
      const plaintext = "synthetic-migrated-backup-key";
      const models = { providers: { openai: createOpenAiProviderConfig(plaintext) } };
      const sourcePath = included
        ? path.join(fixture.stateDir, "provider-config.json")
        : fixture.configPath;
      const source = included ? models : { models };
      await writeConfig(included ? { models: { $include: "provider-config.json" } } : source);
      await writeJsonFile(sourcePath, source);
      const backupPaths = [".bak", ".bak.1", ".bak.2", ".bak.3", ".bak.4"].map(
        (suffix) => `${sourcePath}${suffix}`,
      );
      for (const [index, backupPath] of backupPaths.entries()) {
        await writeJsonFile(backupPath, { ...source, gateway: { port: 19000 + index } });
      }
      const plan = targetPlan(createOpenAiProviderTarget());
      const archivePath = `${sourcePath}.bak.archive`;
      await fs.mkdir(archivePath);
      await fs.writeFile(path.join(archivePath, "operator-note"), "retain this directory");
      const before = await Promise.all(backupPaths.map(readText));
      await apply(plan, false);
      expect(await Promise.all(backupPaths.map(readText))).toEqual(before);

      await apply(plan);

      expect(await readJsonFile(sourcePath)).toHaveProperty(
        included ? "providers.openai.apiKey" : "models.providers.openai.apiKey",
        OPENAI_API_KEY_ENV_REF,
      );
      for (const entry of await listDirectoryTreeStrict(fixture.stateDir)) {
        if (entry.dirent.isFile()) {
          const filePath = path.join(fixture.stateDir, entry.relativePath);
          expect(await readText(filePath), filePath).not.toContain(plaintext);
        }
      }
      expect(await readJsonFile(`${sourcePath}.bak.1`)).toHaveProperty("gateway.port", 19000);
      expect(await readJsonFile(`${sourcePath}.bak.4`)).toHaveProperty("gateway.port", 19003);
      expect(await readText(path.join(archivePath, "operator-note"))).toBe("retain this directory");
      for (const backupPath of backupPaths) {
        if (process.platform !== "win32") {
          expect((await fs.stat(backupPath)).mode & 0o777).toBe(0o600);
        }
      }

      const configBeforeRetry = await readText(sourcePath);
      await writeJsonFile(`${sourcePath}.bak.manual`, source);
      const retry = await apply(plan);
      expect(retry.changedFiles).toEqual([`${sourcePath}.bak.manual`]);
      expect(await readText(sourcePath)).toBe(configBeforeRetry);
      expect(await readText(`${sourcePath}.bak.manual`)).not.toContain(plaintext);
    },
  );

  it.each([false, true])(
    "restores live config and recovery history when backup scrubbing fails (include: %s)",
    async (included) => {
      const plaintext = "synthetic-backup-rollback-key";
      const models = { providers: { openai: createOpenAiProviderConfig(plaintext) } };
      const sourcePath = included
        ? path.join(fixture.stateDir, "provider-config.json")
        : fixture.configPath;
      await writeConfig(included ? { models: { $include: "provider-config.json" } } : { models });
      if (included) {
        await writeJsonFile(sourcePath, models);
      }
      const before = await readText(sourcePath);
      const backupPaths = [".bak", ".bak.1", ".bak.2", ".bak.3", ".bak.4"].map(
        (suffix) => `${sourcePath}${suffix}`,
      );
      const preservedPaths = [
        ...backupPaths,
        `${sourcePath}.bak.manual`,
        `${sourcePath}.pre-update`,
      ];
      for (const [index, backupPath] of preservedPaths.entries()) {
        await writeJsonFile(backupPath, {
          ...(included ? models : { models }),
          gateway: { port: 19000 + index },
        });
      }
      const recoveryBefore = await Promise.all(preservedPaths.map(readText));
      const renameSync = fsNode.renameSync;
      vi.spyOn(fsNode, "renameSync").mockImplementation((from, to) => {
        if (
          String(to) === `${sourcePath}.bak` &&
          !fsNode.readFileSync(from, "utf8").includes(plaintext)
        ) {
          throw new Error("injected backup scrub failure");
        }
        return renameSync(from, to);
      });

      await expect(apply(targetPlan(createOpenAiProviderTarget()))).rejects.toThrow(
        "injected backup scrub failure",
      );
      expect(await readText(sourcePath)).toBe(before);
      expect(await Promise.all(preservedPaths.map(readText))).toEqual(recoveryBefore);
    },
  );

  it.skipIf(process.platform === "win32")(
    "scrubs the physical backup of an aliased include",
    async () => {
      const sourcePath = path.join(fixture.stateDir, "provider-config.json");
      const aliasPath = path.join(fixture.stateDir, "provider-alias.json");
      const source = {
        providers: { openai: createOpenAiProviderConfig("aliased-backup-plaintext") },
      };
      await writeJsonFile(sourcePath, source);
      await writeJsonFile(`${sourcePath}.bak`, { ...source, gateway: { port: 19001 } });
      await writeJsonFile(`${aliasPath}.bak.manual`, { ...source, gateway: { port: 19002 } });
      await fs.symlink(sourcePath, aliasPath);
      await writeConfig({ models: { $include: "provider-alias.json" } });

      await apply(targetPlan(createOpenAiProviderTarget()));

      expect(await readJsonFile(sourcePath)).toHaveProperty(
        "providers.openai.apiKey",
        OPENAI_API_KEY_ENV_REF,
      );
      expect(await readText(`${sourcePath}.bak`)).not.toContain("aliased-backup-plaintext");
      expect(await readText(`${sourcePath}.bak.1`)).not.toContain("aliased-backup-plaintext");
      expect(await readJsonFile(`${sourcePath}.bak.1`)).toHaveProperty("gateway.port", 19001);
      expect(await readText(`${aliasPath}.bak.manual`)).not.toContain("aliased-backup-plaintext");
      expect(await readJsonFile(`${aliasPath}.bak.manual`)).toHaveProperty("gateway.port", 19002);
      expect((await fs.lstat(aliasPath)).isSymbolicLink()).toBe(true);
    },
  );

  it.skipIf(process.platform === "win32").each(["outward directory", "inward file"] as const)(
    "does not scrub external backups through an %s alias",
    async (direction) => {
      const inward = direction === "inward file";
      const sourceDir = inward ? fixture.stateDir : path.join(fixture.rootDir, "external-includes");
      const sourcePath = path.join(sourceDir, "config.json");
      const aliasPath = inward
        ? path.join(fixture.rootDir, "external-provider-alias.json")
        : path.join(fixture.stateDir, "external-alias");
      const includePath = inward ? aliasPath : path.join(aliasPath, "config.json");
      const backupPath = inward ? `${aliasPath}.bak.manual` : `${sourcePath}.bak`;
      const wrap = (credential: unknown) => {
        const models = { providers: { openai: createOpenAiProviderConfig(credential) } };
        return inward ? models : { models };
      };
      fixture.env.OPENCLAW_INCLUDE_ROOTS = fixture.rootDir;
      await fs.mkdir(sourceDir, { recursive: true });
      await writeJsonFile(sourcePath, wrap(OPENAI_API_KEY_ENV_REF));
      await fs.symlink(inward ? sourcePath : sourceDir, aliasPath);
      await writeJsonFile(backupPath, wrap("external-backup-plaintext"));
      await writeConfig(inward ? { models: { $include: includePath } } : { $include: includePath });
      const before = await readText(backupPath);

      await expect
        .soft(apply(targetPlan(createOpenAiProviderTarget()), false))
        .rejects.toThrow("Cannot scrub backups of external config include");
      await expect(apply(targetPlan(createOpenAiProviderTarget()))).rejects.toThrow(
        "Cannot scrub backups of external config include",
      );
      expect(await readText(backupPath)).toBe(before);
    },
  );

  it.skipIf(process.platform === "win32").each([false, true])(
    "refuses cleanup through a root-file alias (already migrated: %s)",
    async (migrated) => {
      const sourcePath = path.join(fixture.rootDir, "external-config.json");
      await writeConfig({
        models: {
          providers: {
            openai: createOpenAiProviderConfig(
              migrated ? OPENAI_API_KEY_ENV_REF : "root-alias-plaintext",
            ),
          },
        },
      });
      await fs.rename(fixture.configPath, sourcePath);
      await fs.symlink(sourcePath, fixture.configPath);
      const plan = targetPlan(createOpenAiProviderTarget());
      if (migrated) {
        await expect(apply(plan)).resolves.toMatchObject({ changed: false });
      }
      await writeJsonFile(`${sourcePath}.bak`, {
        models: { providers: { openai: createOpenAiProviderConfig("root-alias-plaintext") } },
      });
      const paths = [sourcePath, `${sourcePath}.bak`];
      const before = await Promise.all(paths.map(readText));
      await expect(apply(plan, false)).rejects.toThrow("containment check");
      await expect(apply(plan)).rejects.toThrow("containment check");
      expect(await Promise.all(paths.map(readText))).toEqual(before);
    },
  );

  it("refuses backup-only cleanup for externally managed config", async () => {
    await writeConfig({
      models: { providers: { openai: createOpenAiProviderConfig(OPENAI_API_KEY_ENV_REF) } },
    });
    const plan = targetPlan(createOpenAiProviderTarget());
    fixture.env.OPENCLAW_CONFIG_READONLY = "1";
    await expect(apply(plan)).resolves.toMatchObject({ changed: false });
    const backupPath = `${fixture.configPath}.bak`;
    await writeJsonFile(backupPath, {
      models: { providers: { openai: createOpenAiProviderConfig("managed-backup-plaintext") } },
    });
    const before = await readText(backupPath);
    await expect(apply(plan)).rejects.toThrow("externally managed");
    expect(await readText(backupPath)).toBe(before);
  });

  it("does not scrub backups of read-only external full-config includes", async () => {
    const externalPath = path.join(fixture.rootDir, "external-config.json");
    const backupPath = `${externalPath}.bak`;
    fixture.env.OPENCLAW_INCLUDE_ROOTS = fixture.rootDir;
    await writeJsonFile(externalPath, {
      models: { providers: { openai: createOpenAiProviderConfig(OPENAI_API_KEY_ENV_REF) } },
    });
    await writeJsonFile(backupPath, {
      models: { providers: { openai: createOpenAiProviderConfig("external-backup-plaintext") } },
    });
    await writeConfig({ $include: externalPath });
    const before = await readText(backupPath);

    await expect(apply(targetPlan(createOpenAiProviderTarget()))).rejects.toThrow(
      "Cannot scrub backups of external config include",
    );
    expect(await readText(backupPath)).toBe(before);
  });

  it.skipIf(process.platform === "win32").each([false, true])(
    "leaves untouched include content and permissions alone after scrub failure (concurrent: %s)",
    async (concurrent) => {
      const directory = path.join(fixture.stateDir, "shared");
      const sourcePath = path.join(directory, "providers.json");
      await fs.mkdir(directory, { mode: 0o755 });
      await fs.chmod(directory, 0o755);
      const models = { providers: { openai: createOpenAiProviderConfig() } };
      await writeJsonFile(sourcePath, models);
      await fs.chmod(sourcePath, 0o600);
      await writeJsonFile(`${sourcePath}.bak`, models);
      await writeConfig({ models: { $include: "shared/providers.json" } });
      const before = await readText(sourcePath);
      const expected = concurrent ? `${before}\n` : before;
      const rename = fsNode.renameSync;
      vi.spyOn(fsNode, "renameSync").mockImplementation((from, to) => {
        if (String(to) === `${sourcePath}.bak`) {
          if (concurrent) {
            fsNode.writeFileSync(sourcePath, expected);
          }
          throw new Error("synthetic backup publication failure");
        }
        return rename(from, to);
      });

      await expect(apply(targetPlan(createOpenAiProviderTarget()))).rejects.toThrow(
        "synthetic backup publication failure",
      );
      expect.soft(await readText(sourcePath)).toBe(expected);
      expect.soft((await fs.stat(directory)).mode & 0o777).toBe(0o755);
    },
  );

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

  it("scrubs a retired TTS credential hidden by its canonical ref", async () => {
    await writeConfig({ tts: { providers: { openai: { apiKey: OPENAI_API_KEY_ENV_REF } } } });
    const backupPath = `${fixture.configPath}.bak`;
    await writeJsonFile(backupPath, {
      messages: { tts: { openai: { apiKey: "synthetic-retired-tts" } } },
      tts: { providers: { openai: { apiKey: OPENAI_API_KEY_ENV_REF } } },
    });
    await apply(
      targetPlan({
        type: "tts.providers.*.apiKey",
        path: "tts.providers.openai.apiKey",
        ref: OPENAI_API_KEY_ENV_REF,
      }),
    );
    expect(await readText(backupPath)).not.toContain("synthetic-retired-tts");
    expect(await readJsonFile(backupPath)).toHaveProperty(
      "tts.providers.openai.apiKey",
      OPENAI_API_KEY_ENV_REF,
    );
  });

  it.each([false, true])(
    "scrubs shadowed web credentials without migrating backup settings (include: %s)",
    async (included) => {
      const plugins = {
        entries: {
          brave: { enabled: false, config: { webSearch: { apiKey: OPENAI_API_KEY_ENV_REF } } },
          xai: { enabled: false, config: { webSearch: { apiKey: OPENAI_API_KEY_ENV_REF } } },
        },
      };
      const tools = {
        web: {
          search: {
            provider: "brave",
            apiKey: "synthetic-global",
            brave: { apiKey: "synthetic-nested" },
            maxResults: 7,
          },
          x_search: { apiKey: "synthetic-x", maxResults: 9 },
        },
      };
      const source = path.join(fixture.stateDir, "tools.json");
      if (included) {
        await writeJsonFile(source, { web: {} });
      }
      await writeConfig({ plugins, ...(included ? { tools: { $include: "tools.json" } } : {}) });
      const backup = `${included ? source : fixture.configPath}.bak`;
      await writeJsonFile(backup, included ? tools : { tools, plugins });
      const live = await readText(fixture.configPath);
      await apply(
        targetPlan(
          ...["brave", "xai"].map((id) => ({
            type: `plugins.entries.${id}.config.webSearch.apiKey`,
            path: `plugins.entries.${id}.config.webSearch.apiKey`,
            ref: OPENAI_API_KEY_ENV_REF,
          })),
        ),
      );
      const expected = {
        web: {
          search: { provider: "brave", brave: {}, maxResults: 7 },
          x_search: { maxResults: 9 },
        },
      };
      expect(await readJsonFile(backup)).toEqual(
        included ? expected : { tools: expected, plugins },
      );
      expect(await readText(fixture.configPath)).toBe(live);
    },
  );

  it("preserves legacy Codex credentials when Doctor blocks their provider move", async () => {
    await writeConfig({
      models: { providers: { openai: createOpenAiProviderConfig(OPENAI_API_KEY_ENV_REF) } },
    });
    const backup = `${fixture.configPath}.bak`;
    await writeJsonFile(backup, {
      models: {
        providers: {
          codex: {
            ...createOpenAiProviderConfig("synthetic-native-codex"),
            nativeCodexRouting: true,
          },
        },
      },
    });
    const before = await readText(backup);
    expect(await apply(targetPlan(createOpenAiProviderTarget()))).toMatchObject({ changed: false });
    expect(await readText(backup)).toBe(before);
  });

  it("scrubs a residual legacy roster even when canonical entries exist", async () => {
    const entries = {
      main: { memory: { search: { remote: { apiKey: OPENAI_API_KEY_ENV_REF } } } },
    };
    await writeConfig({ agents: { entries } });
    const backupPath = `${fixture.configPath}.bak`;
    await writeJsonFile(backupPath, {
      agents: {
        entries,
        list: [
          {
            id: "main",
            memorySearch: {
              remote: { apiKey: "synthetic-residual-roster" },
            },
          },
        ],
      },
    });
    await apply(
      targetPlan({
        type: "agents.entries.*.memory.search.remote.apiKey",
        path: "agents.entries.main.memory.search.remote.apiKey",
        ref: OPENAI_API_KEY_ENV_REF,
      }),
    );
    expect(await readText(backupPath)).not.toContain("synthetic-residual-roster");
  });

  it.each(["9007199254740993", "0x20000000000001"])(
    "refuses a lossy backup rewrite before mutation (%s)",
    async (literal) => {
      const paths = [
        fixture.configPath,
        `${fixture.configPath}.bak`,
        `${fixture.configPath}.bak.4`,
      ];
      await writeJsonFile(paths[1]!, {
        models: { providers: { openai: createOpenAiProviderConfig() } },
      });
      await fs.writeFile(
        paths[2]!,
        `{operatorId:${literal},models:{providers:{openai:{apiKey:'synthetic-unsafe-number'}}}}`,
      );
      const before = await Promise.all(paths.map(readText));
      await expect
        .soft(apply(targetPlan(createOpenAiProviderTarget())))
        .rejects.toThrow(/precision|lossless/);
      expect(await Promise.all(paths.map(readText))).toEqual(before);
    },
  );

  it("preserves backup archives and reports them as not inspected", async () => {
    const archive = `${fixture.configPath}.bak.tgz`;
    const bytes = Buffer.from([0x1f, 0x8b, 0x08, 0x00]);
    await fs.writeFile(archive, bytes);
    const result = await apply(targetPlan(createOpenAiProviderTarget()));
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
    await expect(apply(targetPlan(createOpenAiProviderTarget()))).rejects.toThrow(
      "Config backup is not valid JSON/JSON5",
    );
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
    // Seed persisted residue directly; normal writes strip inline values beside refs.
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
