import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createTempDirTracker } from "../../test/helpers/temp-dir.js";
import { clearRuntimeAuthProfileStoreSnapshots } from "../agents/auth-profiles.js";
import { upsertAuthProfileWithLockOrThrow } from "../agents/auth-profiles/profiles.js";
import { saveModelProviderApiKey } from "../commands/models/auth-api-key.js";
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
    await saveModelProviderApiKey({
      provider,
      apiKey: "synthetic-new-key",
      agentId: "main",
      agentDir: path.join(stateDir, "agents", "main", "agent"),
    });
  }
  // A key save adds its profile to auth.profiles; with no explicit order the plan stays first.
  expect(billingWarnings()).toEqual([]);
});

it.each([false, true])(
  "warns when saving a key activates an existing key-first order (profile declared: %s)",
  async (declared) => {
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

    const saved = await saveKey();
    const route =
      "plan/model-a via subscription/OAuth profile plan:account -> plan/model-a via metered API-key profile plan:manual";
    expect(saved.warning).toContain(route);
    expect(billingWarnings()).toEqual([
      expect.stringContaining(`agents.entries.main.model.primary (agent main): ${route}`),
      expect.stringContaining(`agents.entries.main.subagents.model (agent main): ${route}`),
    ]);
    const persisted = JSON.parse(fs.readFileSync(path.join(stateDir, "openclaw.json"), "utf8"));
    expect(persisted.auth.order.plan).toEqual(order);

    billingLog.warn.mockClear();
    expect((await saveKey()).warning).toBeUndefined();
    expect(billingWarnings()).toEqual([]);
  },
);
