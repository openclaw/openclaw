import { afterEach, expect, it } from "vitest";
import { createTestRuntime } from "../commands/test-runtime-config-helpers.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { registerBundledHealthChecks } from "./bundled-health-checks.js";
import {
  clearHealthChecksForTest,
  getHealthCheck,
  listHealthChecks,
} from "./health-check-registry.js";

afterEach(clearHealthChecksForTest);

it("keeps one real OpenAI retirement check across repeated bundled registration", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    clearHealthChecksForTest();
    registerBundledHealthChecks({ cfg: {} });
    const id = "openai/daybreak-alias-retirement";
    const check = getHealthCheck(id);
    if (!check) {
      throw new Error("OpenAI retirement check was not registered");
    }
    registerBundledHealthChecks({ cfg: {} });
    expect(getHealthCheck(id)).toBe(check);
    expect(listHealthChecks().filter((entry) => entry.id === id)).toHaveLength(1);
    const runtime = createTestRuntime();
    expect(await check.detect({ cfg: {}, mode: "lint", runtime })).toEqual([]);
    expect(
      await check.detect({
        cfg: { agents: { defaults: { model: "openai/gpt-daybreak-blue-latest" } } },
        mode: "lint",
        runtime,
      }),
    ).toEqual([expect.objectContaining({ checkId: id, severity: "warning" })]);
  });
});

const API_FIRST = ["anthropic:api", "anthropic:claude-cli"];
const CLI_FIRST = API_FIRST.toReversed();

function authConfig(order: string[]): OpenClawConfig["auth"] {
  return {
    profiles: {
      "anthropic:claude-cli": { provider: "claude-cli", mode: "oauth" },
      "anthropic:api": { provider: "anthropic", mode: "api_key" },
    },
    order: { anthropic: order },
  };
}

function resetSharedAuthStoreOwnership() {
  resolveGlobalSingleton(
    Symbol.for("openclaw.sharedAuthStoreOwnershipByDatabasePath"),
    () => new Map<string, unknown>(),
  ).clear();
}

function savedAuthStore(order: string[]) {
  return {
    version: 1,
    profiles: {
      "anthropic:claude-cli": {
        type: "oauth",
        provider: "claude-cli",
        access: "test-access",
        refresh: "test-refresh",
        expires: Date.now() + 3_600_000,
      },
      "anthropic:api": { type: "api_key", provider: "anthropic", key: "test-key" },
    },
    order: { anthropic: order },
  };
}

async function detectWorkshopFindings(cfg: OpenClawConfig) {
  clearHealthChecksForTest();
  registerBundledHealthChecks({ cfg });
  const check = getHealthCheck("skill-workshop/tool-policy");
  if (!check) {
    throw new Error("Skill Workshop check was not registered");
  }
  return await check.detect({ cfg, mode: "lint", runtime: createTestRuntime() });
}

it.each([{ order: API_FIRST }, { order: CLI_FIRST }])(
  "follows each agent's primary model to its harness ($order.0 first)",
  async ({ order }) => {
    await withOpenClawTestState({ scenario: "minimal" }, async () => {
      const cfg: OpenClawConfig = {
        auth: authConfig(order),
        agents: {
          ownership: "explicit",
          defaults: { model: { primary: "claude-cli/claude-sonnet-5" } },
          entries: {
            "cli-pinned": { model: { primary: "anthropic/claude-sonnet-5@anthropic:claude-cli" } },
            "api-pinned": { model: { primary: "anthropic/claude-sonnet-5@anthropic:api" } },
            "opted-out": {
              model: { primary: "anthropic/claude-sonnet-5@anthropic:claude-cli" },
              tools: { deny: ["skill_workshop"] },
            },
            "fallbacks-only": { model: { fallbacks: ["anthropic/claude-sonnet-5"] } },
            acp: { runtime: { type: "acp", acp: { agent: "codex" } } },
          },
        },
      };
      expect(await detectWorkshopFindings(cfg)).toEqual(
        [
          { target: "cli-pinned", path: "agents.entries.cli-pinned.model" },
          { target: "fallbacks-only", path: "agents.defaults.model" },
        ].map(({ target, path }) =>
          expect.objectContaining({
            severity: "info",
            target,
            path,
            message: `Agent "${target}" gets no background skill review while its model runs on the "claude-cli" harness. Reviews need the embedded OpenClaw harness or the Codex app-server harness.`,
          }),
        ),
      );
    });
  },
);

it.each([
  { configured: API_FIRST, saved: CLI_FIRST, targets: ["research"] },
  { configured: CLI_FIRST, saved: API_FIRST, targets: ["writer"] },
])(
  "prefers an agent's saved auth order over the configured one ($saved.0 first)",
  async ({ configured, saved, targets }) => {
    await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      const cfg: OpenClawConfig = {
        auth: authConfig(configured),
        agents: {
          ownership: "explicit",
          defaults: { model: { primary: "anthropic/claude-sonnet-5" } },
          entries: { research: {}, writer: {} },
        },
      };
      await state.writeAuthProfiles(savedAuthStore(saved), "research");
      const findings = await detectWorkshopFindings(cfg);
      expect(findings.map(({ target }) => target)).toEqual(targets);
    });
  },
);

it("follows the auth order an agent inherits from the configured legacy owner", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const cfg: OpenClawConfig = {
      auth: authConfig(API_FIRST),
      agents: {
        ownership: "explicit",
        defaults: {
          model: { primary: "anthropic/claude-sonnet-5" },
          authInheritance: { agentId: "archive" },
        },
        entries: { archive: {}, research: {}, writer: {} },
      },
    };
    await state.writeAuthProfiles(savedAuthStore(CLI_FIRST), "archive");
    await state.writeAuthProfiles(savedAuthStore(API_FIRST), "writer");
    resetSharedAuthStoreOwnership();
    const findings = await detectWorkshopFindings(cfg);
    expect(findings.map(({ target }) => target)).toEqual(["archive", "research"]);
  });
});

it("expects no CLI harness where a worker profile is required", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const cfg: OpenClawConfig = {
      agents: {
        ownership: "explicit",
        defaults: {
          model: { primary: "anthropic/claude-sonnet-5" },
          models: { "anthropic/claude-sonnet-5": { agentRuntime: { id: "claude-cli" } } },
        },
        entries: { research: {} },
      },
    };
    const message = expect.stringContaining('runs on the "claude-cli" harness');
    expect(await detectWorkshopFindings(cfg)).toEqual([expect.objectContaining({ message })]);
    expect(
      await detectWorkshopFindings({ ...cfg, cloudWorkers: { requiredProfile: "sandbox" } }),
    ).toEqual([]);
  });
});
