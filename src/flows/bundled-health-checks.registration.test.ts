import { afterEach, expect, it } from "vitest";
import { createTestRuntime } from "../commands/test-runtime-config-helpers.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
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

it.each([
  { order: ["anthropic:api", "anthropic:claude-cli"] },
  { order: ["anthropic:claude-cli", "anthropic:api"] },
])("follows each agent's primary model to its harness ($order.0 first)", async ({ order }) => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    clearHealthChecksForTest();
    const cfg: OpenClawConfig = {
      auth: {
        profiles: {
          "anthropic:claude-cli": { provider: "claude-cli", mode: "oauth" },
          "anthropic:api": { provider: "anthropic", mode: "api_key" },
        },
        order: { anthropic: order },
      },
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
    registerBundledHealthChecks({ cfg });
    const check = getHealthCheck("skill-workshop/tool-policy");
    if (!check) {
      throw new Error("Skill Workshop check was not registered");
    }
    const findings = await check.detect({ cfg, mode: "lint", runtime: createTestRuntime() });
    expect(findings).toEqual(
      [
        { target: "cli-pinned", path: "agents.entries.cli-pinned.model" },
        { target: "fallbacks-only", path: "agents.defaults.model" },
      ].map(({ target, path }) =>
        expect.objectContaining({
          severity: "warning",
          target,
          path,
          message: `Agent "${target}" gets no background skill review while its model runs on the "claude-cli" harness.`,
        }),
      ),
    );
  });
});
