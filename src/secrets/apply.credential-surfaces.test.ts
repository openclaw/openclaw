import fs from "node:fs/promises";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { closeOpenClawAgentDatabasesAsync } from "../state/openclaw-agent-db.js";
import { closeOpenClawStateDatabaseAsync } from "../state/openclaw-state-db.js";
import { createApplyFixture, OPENAI_API_KEY_ENV_REF, writeJsonFile } from "./apply.test-support.js";
import { buildConfigureCandidatesForScope, buildSecretsConfigurePlan } from "./configure-plan.js";
import type { SecretsApplyPlan } from "./plan.js";

// mock-isolation: Exercise configure/apply writes without activating a secrets runtime.
vi.mock("./runtime.js", () => ({
  clearSecretsRuntimeSnapshot: vi.fn(),
  prepareSecretsRuntimeSnapshot: vi.fn(async () => undefined),
}));

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

afterEach(async () => {
  await closeOpenClawAgentDatabasesAsync();
  await closeOpenClawStateDatabaseAsync();
  vi.unstubAllEnvs();
});

it("migrates Control UI, edge header, and storage credentials through configure and apply", async () => {
  const fixture = await createApplyFixture(tempDirs.make("openclaw-secrets-apply-surfaces-"));
  vi.stubEnv("OPENCLAW_STATE_DIR", fixture.stateDir);
  vi.stubEnv("OPENCLAW_CONFIG_PATH", fixture.configPath);
  const { runSecretsApply } = await import("./apply.js");
  const apply = (plan: SecretsApplyPlan, write = true) =>
    runSecretsApply({ plan, env: fixture.env, write });
  const readConfig = async () => JSON.parse(await fs.readFile(fixture.configPath, "utf8"));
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
  await writeJsonFile(fixture.configPath, config);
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
  expect(await readConfig()).toEqual(config);
  expect(await apply(plan)).toMatchObject({ mode: "write", changed: true });
  expect(await readConfig()).toMatchObject(configFor(OPENAI_API_KEY_ENV_REF));
});
