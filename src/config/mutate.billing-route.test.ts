import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createTempDirTracker } from "../../test/helpers/temp-dir.js";
import { clearRuntimeAuthProfileStoreSnapshots } from "../agents/auth-profiles.js";
import { loadPersistedAuthProfileStore } from "../agents/auth-profiles/persisted.js";
import { upsertAuthProfileWithLockOrThrow } from "../agents/auth-profiles/profiles.js";
import { saveAuthProfileStore } from "../agents/auth-profiles/store-runtime.js";
import { saveModelProviderApiKey } from "../commands/models/auth-api-key.js";
import * as configWriter from "../commands/models/shared.js";
import { updateAgentConfigEntry } from "../gateway/server-methods/agents-config-mutations.js";
import {
  closeOpenClawAgentDatabasesAsync,
  closeOpenClawAgentDatabasesForTest,
} from "../state/openclaw-agent-db.js";
import {
  closeOpenClawStateDatabaseAsync,
  closeOpenClawStateDatabaseForTest,
} from "../state/openclaw-state-db.js";
import type { OpenClawConfig } from "./types.openclaw.js";

const billingLog = vi.hoisted(() => ({ warn: vi.fn() }));
const comparisons = vi.hoisted(() => vi.fn());

// Records each comparison so tests can tell a skipped credential comparison from a quiet one.
vi.mock("../commands/doctor/shared/model-billing-route-migration.js", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("../commands/doctor/shared/model-billing-route-migration.js")
    >();
  return {
    ...actual,
    collectModelBillingRouteMigrationWarnings: (
      params: Parameters<typeof actual.collectModelBillingRouteMigrationWarnings>[0],
    ) => {
      comparisons(params);
      return actual.collectModelBillingRouteMigrationWarnings(params);
    },
  };
});
const credentialComparisons = () =>
  comparisons.mock.calls.filter(([params]) => params.authStoreChange !== undefined);

// Every config writer reports billing-route moves through this subsystem's log.
vi.mock("../logging/subsystem.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../logging/subsystem.js")>();
  return {
    ...actual,
    createSubsystemLogger: (subsystem: string) => {
      const logger = actual.createSubsystemLogger(subsystem);
      return subsystem === "config/billing-route" ? Object.assign(logger, billingLog) : logger;
    },
  };
});

const tempDirs = createTempDirTracker();
let stateDir: string;
const writeConfig = (config: OpenClawConfig) =>
  fs.writeFileSync(path.join(stateDir, "openclaw.json"), JSON.stringify(config));
const billingWarnings = () =>
  billingLog.warn.mock.calls
    .map(([message]) => String(message))
    .filter((message) => message.startsWith("Billing route changed"));

beforeEach(() => {
  stateDir = tempDirs.make("openclaw-billing-route-");
  vi.stubEnv("OPENCLAW_STATE_DIR", stateDir);
  vi.stubEnv("OPENCLAW_CONFIG_PATH", path.join(stateDir, "openclaw.json"));
  vi.stubEnv("OPENCLAW_AGENT_DIR", undefined);
  vi.stubEnv("OPENCLAW_OAUTH_DIR", undefined);
  billingLog.warn.mockReset();
  comparisons.mockReset();
});
afterEach(async () => {
  try {
    clearRuntimeAuthProfileStoreSnapshots();
    await closeOpenClawAgentDatabasesAsync();
    closeOpenClawAgentDatabasesForTest();
    await closeOpenClawStateDatabaseAsync();
    closeOpenClawStateDatabaseForTest();
    tempDirs.cleanup();
  } finally {
    vi.unstubAllEnvs();
  }
});

// A plan sign-in (token profile) serves `plan/*`; an API key serves `metered/*`.
const planAndKeyConfig = (model: string): OpenClawConfig => ({
  plugins: { allow: [] },
  auth: {
    profiles: {
      "plan:account": { provider: "plan", mode: "token" },
      "metered:manual": { provider: "metered", mode: "api_key" },
    },
  },
  agents: { entries: { main: { model } } },
});
async function seedPlanAndKey() {
  await upsertAuthProfileWithLockOrThrow({
    profileId: "plan:account",
    credential: { type: "token", provider: "plan", token: "synthetic-plan-token" },
  });
  await upsertAuthProfileWithLockOrThrow({
    profileId: "metered:manual",
    credential: { type: "api_key", provider: "metered", key: "synthetic-metered-key" },
  });
}

it("logs the billing-route move an agents.update model change makes", async () => {
  writeConfig(planAndKeyConfig("plan/model-a"));
  await seedPlanAndKey();

  await updateAgentConfigEntry({ agentId: "main", model: "plan/model-b" });
  expect(billingWarnings()).toEqual([]);

  await updateAgentConfigEntry({ agentId: "main", model: "metered/model-a" });
  const route =
    "plan/model-b via subscription/OAuth profile plan:account -> metered/model-a via metered API-key profile metered:manual";
  expect(billingWarnings()).toEqual([
    expect.stringContaining(`agents.entries.main.model.primary (agent main): ${route}`),
    expect.stringContaining(`agents.entries.main.subagents.model (agent main): ${route}`),
  ]);
});

it("logs nothing for key saves that leave a plan model on the plan", async () => {
  writeConfig({
    plugins: { allow: [] },
    auth: { profiles: { "plan:account": { provider: "plan", mode: "token" } } },
    agents: { entries: { main: { model: "plan/model-a" } } },
  });
  await upsertAuthProfileWithLockOrThrow({
    profileId: "plan:account",
    credential: { type: "token", provider: "plan", token: "synthetic-plan-token" },
  });
  for (const provider of ["metered", "plan"]) {
    const saved = await saveModelProviderApiKey({
      provider,
      apiKey: "synthetic-new-key",
      agentId: "main",
      agentDir: path.join(stateDir, "agents", "main", "agent"),
    });
    await saved.reportBillingRouteChanges?.();
  }
  // A key save adds its profile to auth.profiles; with no explicit order the plan stays first.
  expect(billingWarnings()).toEqual([]);
});

const keyFirstRoute =
  "plan/model-a via subscription/OAuth profile plan:account -> plan/model-a via metered API-key profile plan:manual";
const keyFirstRouteWarnings = [
  expect.stringContaining(`agents.entries.main.model.primary (agent main): ${keyFirstRoute}`),
  expect.stringContaining(`agents.entries.main.subagents.model (agent main): ${keyFirstRoute}`),
];

it.each([
  [false, false],
  [true, false],
  [true, true],
])(
  "warns when saving a key activates an existing key-first order (profile declared: %s, config failure: %s)",
  async (declared, configFailure) => {
    const order = ["plan:manual", "plan:account"];
    writeConfig({
      plugins: { allow: [] },
      auth: {
        order: { plan: order },
        profiles: {
          "plan:account": { provider: "plan", mode: "token" },
          ...(declared ? { "plan:manual": { provider: "plan", mode: "api_key" } } : {}),
        },
      },
      agents: { entries: { main: { model: "plan/model-a" } } },
    });
    await upsertAuthProfileWithLockOrThrow({
      profileId: "plan:account",
      credential: { type: "token", provider: "plan", token: "synthetic-plan-token" },
    });
    const saveKey = () =>
      saveModelProviderApiKey({
        provider: "plan",
        apiKey: "synthetic-new-key",
        agentId: "main",
        agentDir: path.join(stateDir, "agents", "main", "agent"),
      });

    if (configFailure) {
      const writer = vi
        .spyOn(configWriter, "updateConfig")
        .mockRejectedValueOnce(new Error("write failed"));
      try {
        await expect(saveKey()).rejects.toThrow(
          "API key saved, but provider settings could not be applied",
        );
        expect(billingWarnings()).toEqual(keyFirstRouteWarnings);
      } finally {
        writer.mockRestore();
      }
      return;
    }
    const saved = await saveKey();
    expect(billingWarnings()).toEqual([]);
    expect(await saved.reportBillingRouteChanges?.()).toEqual(keyFirstRouteWarnings);
    // Clients read `warning` as "settings may not be applied", so billing notices stay out of it.
    expect(saved.warning ?? "").not.toContain("Billing route");
    // Logged once in the saving process; the CLI and Gateway do not print them again.
    expect(billingWarnings()).toEqual(keyFirstRouteWarnings);
    const persisted = JSON.parse(fs.readFileSync(path.join(stateDir, "openclaw.json"), "utf8"));
    expect(persisted.auth.order.plan).toEqual(order);

    billingLog.warn.mockClear();
    comparisons.mockClear();
    const resaved = await saveKey();
    expect(resaved.reportBillingRouteChanges).toBeUndefined();
    expect(resaved.warning).toBeUndefined();
    expect(billingWarnings()).toEqual([]);
    // A healthy key's re-save cannot move a route, so it skips the credential comparison.
    expect(credentialComparisons()).toEqual([]);
  },
);

it("warns when re-saving a disabled key-first key moves the plan model to it", async () => {
  writeConfig({
    plugins: { allow: [] },
    auth: {
      order: { plan: ["plan:manual", "plan:account"] },
      profiles: {
        "plan:account": { provider: "plan", mode: "token" },
        "plan:manual": { provider: "plan", mode: "api_key" },
      },
    },
    agents: { entries: { main: { model: "plan/model-a" } } },
  });
  await upsertAuthProfileWithLockOrThrow({
    profileId: "plan:account",
    credential: { type: "token", provider: "plan", token: "synthetic-plan-token" },
  });
  await upsertAuthProfileWithLockOrThrow({
    profileId: "plan:manual",
    credential: { type: "api_key", provider: "plan", key: "synthetic-rejected-key" },
  });
  // A rejected key is disabled, so the plan sign-in serves the model until the key is replaced.
  const stored = loadPersistedAuthProfileStore(undefined)!;
  stored.usageStats = {
    "plan:manual": { disabledUntil: Date.now() + 3_600_000, disabledReason: "billing" },
  };
  saveAuthProfileStore(stored, undefined);

  const saved = await saveModelProviderApiKey({
    provider: "plan",
    apiKey: "synthetic-replacement-key",
    agentId: "main",
    agentDir: path.join(stateDir, "agents", "main", "agent"),
  });

  expect(saved.profileId).toBe("plan:manual");
  expect(await saved.reportBillingRouteChanges?.()).toEqual(keyFirstRouteWarnings);
  expect(billingWarnings()).toEqual(keyFirstRouteWarnings);
});

it("skips the credential comparison when no configured model had a billing route", async () => {
  writeConfig({
    plugins: { allow: [] },
    agents: { entries: { main: { model: "plan/model-a" } } },
  });

  const saved = await saveModelProviderApiKey({
    provider: "plan",
    apiKey: "synthetic-first-key",
    agentId: "main",
    agentDir: path.join(stateDir, "agents", "main", "agent"),
  });

  // Only routes that existed before the write can change, so a first key has nothing to compare.
  expect(saved.reportBillingRouteChanges).toBeUndefined();
  expect(credentialComparisons()).toEqual([]);
  expect(billingWarnings()).toEqual([]);
});
