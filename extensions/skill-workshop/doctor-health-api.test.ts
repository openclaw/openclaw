import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import {
  exitCodeFromFindings,
  runDoctorLintChecks,
  type HealthCheck,
} from "openclaw/plugin-sdk/health";
import { explainToolAvailability } from "openclaw/plugin-sdk/plugin-test-runtime";
import { describe, expect, it } from "vitest";
import { registerSkillWorkshopDoctorChecks } from "./doctor-health-api.js";
import { workshopPluginConfig } from "./src/test-support.js";

const runtime = { log() {}, error() {}, exit() {} };

function registeredCheck(cliAgentIds: readonly string[] = []): HealthCheck {
  const registered: HealthCheck[] = [];
  registerSkillWorkshopDoctorChecks({
    getHealthCheck: () => undefined,
    registerHealthCheck: (check) => registered.push(check),
    explainToolAvailability,
    resolveAgentCliRuntime: async ({ agentId }) =>
      cliAgentIds.includes(agentId) ? "claude-cli" : undefined,
  });
  return registered[0]!;
}

describe("skill-workshop/tool-policy", () => {
  const workshopCheck = registeredCheck();
  const context = (cfg: OpenClawConfig, mode: "doctor" | "lint" = "doctor") => ({
    mode,
    runtime,
    cfg,
  });
  const detect = (cfg: OpenClawConfig) => workshopCheck.detect(context(cfg));
  const warning = (prefix = "", target?: string) =>
    expect.objectContaining({
      severity: "warning",
      ...(target ? { target } : {}),
      message: `${prefix}tools.profile: "messaging" does not include "skill_workshop".`,
      path: `${prefix}tools.profile`,
      fixHint: `Add ${prefix}tools.alsoAllow: ["skill_workshop"].`,
    });

  it.each<OpenClawConfig["plugins"]>([
    { allow: ["discord"] },
    { deny: ["skill-workshop"] },
    { enabled: false },
  ])("reports nothing when %o keeps the skill-workshop plugin off", async (plugins) => {
    expect(await detect({ plugins, tools: { profile: "messaging" } })).toEqual([]);
  });

  it("keeps reporting when the allowlist includes the skill-workshop plugin", async () => {
    expect(
      await detect({
        plugins: { allow: ["discord", "skill-workshop"] },
        tools: { profile: "messaging" },
      }),
    ).toEqual([warning()]);
  });

  it("warns when autonomous capture is enabled but policy hides its tool", async () => {
    expect(await detect({ tools: { profile: "messaging" } })).toEqual([warning()]);
  });

  it.each(["all", "non-main"] as const)("passes lint for sandbox mode %s alone", async (mode) => {
    const { findings } = await runDoctorLintChecks(
      context({ agents: { entries: { main: { sandbox: { mode } } } } }, "lint"),
      { checks: [workshopCheck] },
    );
    expect(exitCodeFromFindings(findings)).toBe(0);
    expect(findings).toMatchObject([{ severity: "info", target: "main" }]);
    expect(findings[0]?.category).not.toBe("fix-now");
    expect(findings[0]?.fixHint).toBeUndefined();
  });

  it("still warns when a profile blocks review even outside the sandbox", async () => {
    const [finding] = await detect({
      agents: { defaults: { sandbox: { mode: "all" } } },
      tools: { profile: "messaging" },
    });
    expect(finding?.severity).toBe("warning");
    expect(finding?.message).toContain("tools.profile");
    expect(finding?.fixHint).not.toContain("alsoAllow");
  });

  it("checks every explicit-roster agent without turning selection into a health error", async () => {
    const result = await runDoctorLintChecks(
      context(
        {
          agents: {
            ownership: "explicit",
            defaults: { systemAgent: { agentId: "main" } },
            entries: {
              main: { tools: { profile: "coding" } },
              helper: { tools: { profile: "messaging" } },
              reader: { tools: { profile: "minimal", deny: ["group:agents"] } },
              third: { tools: { profile: "coding" } },
            },
          },
        },
        "lint",
      ),
      { checks: [workshopCheck] },
    );
    expect(result.findings).toEqual([warning("agents.entries.helper.", "helper")]);
  });

  it("does not warn when the skill-workshop plugin entry is disabled", async () => {
    await expect(
      detect({
        plugins: { entries: { "skill-workshop": { enabled: false } } },
        tools: { allow: ["read"] },
      }),
    ).resolves.toEqual([]);
  });

  it("does not warn when autonomous capture is disabled", async () => {
    await expect(
      detect({
        ...workshopPluginConfig({ autonomous: { mode: "off" } }),
        tools: { profile: "messaging" },
      }),
    ).resolves.toEqual([]);
  });

  describe("CLI runtimes", () => {
    const cliCheck = registeredCheck(["cli", "opted-out", "sandboxed"]);
    const lint = (cfg: OpenClawConfig) =>
      runDoctorLintChecks(context(cfg, "lint"), { checks: [cliCheck] });
    const runtimeWarning = (target: string, path = `agents.entries.${target}.model`) =>
      expect.objectContaining({
        severity: "warning",
        target,
        path,
        category: "fix-now",
        message: `${path}: background review is unavailable on CLI runtime "claude-cli" because it does not report the resolved model and skill_workshop availability.`,
        requirement:
          "Background review requires a runtime that reports its resolved model and skill_workshop availability.",
        fixHint:
          "Background review needs a runtime that reports them, such as the embedded OpenClaw runtime or the Codex app-server harness.",
      });

    it("warns for each agent that runs on a CLI runtime", async () => {
      const { findings } = await lint({
        agents: {
          ownership: "explicit",
          defaults: { model: { primary: "claude-cli/claude-sonnet-5" } },
          entries: {
            cli: {},
            sandboxed: {
              model: { primary: "claude-cli/claude-sonnet-5" },
              sandbox: { mode: "all" },
            },
            api: { model: { primary: "anthropic/claude-sonnet-5" } },
          },
        },
      });
      expect(findings).toEqual([
        runtimeWarning("cli", "agents.defaults.model"),
        runtimeWarning("sandboxed"),
        expect.objectContaining({ severity: "info", target: "sandboxed" }),
      ]);
      expect(exitCodeFromFindings(findings)).toBe(1);
    });

    it.each(["skill_workshop", "group:agents"])(
      "treats a %s deny as an opt-out for CLI agents",
      async (deny) => {
        const { findings } = await lint({
          agents: {
            ownership: "explicit",
            entries: {
              "opted-out": {
                model: { primary: "claude-cli/claude-sonnet-5" },
                tools: { deny: [deny] },
              },
              cli: { model: { primary: "claude-cli/claude-sonnet-5" } },
            },
          },
        });
        expect(findings).toEqual([runtimeWarning("cli")]);
      },
    );

    it("stays quiet when autonomous capture is off", async () => {
      const { findings } = await lint(
        workshopPluginConfig(
          { autonomous: { mode: "off" } },
          { agents: { entries: { cli: { model: { primary: "claude-cli/claude-sonnet-5" } } } } },
        ),
      );
      expect(findings).toEqual([]);
    });
  });
});
