import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import {
  exitCodeFromFindings,
  runDoctorLintChecks,
  type HealthCheck,
} from "openclaw/plugin-sdk/health";
import { explainToolAvailability } from "openclaw/plugin-sdk/plugin-test-runtime";
import { describe, expect, it, vi } from "vitest";
import { registerSkillWorkshopDoctorChecks } from "./doctor-health-api.js";
import { workshopPluginConfig } from "./src/test-support.js";

const runtime = { log() {}, error() {}, exit() {} };

function registeredCheck(
  cliAgentIds: readonly string[] = [],
  explain: typeof explainToolAvailability = explainToolAvailability,
): HealthCheck {
  const registered: HealthCheck[] = [];
  registerSkillWorkshopDoctorChecks({
    getHealthCheck: () => undefined,
    registerHealthCheck: (check) => registered.push(check),
    explainToolAvailability: explain,
    resolveAgentCliRuntime: async ({ agentId }) =>
      cliAgentIds.includes(agentId)
        ? { harness: "claude-cli", modelSource: "agents.defaults.model" }
        : undefined,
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

  describe("CLI harnesses", () => {
    const cliAgentIds = ["cli", "opted-out", "sandboxed"];
    const cliDefault = (
      entries: NonNullable<OpenClawConfig["agents"]>["entries"],
    ): OpenClawConfig => ({
      agents: {
        ownership: "explicit",
        defaults: { model: { primary: "claude-cli/claude-sonnet-5" } },
        entries,
      },
    });
    const lint = (cfg: OpenClawConfig, check = registeredCheck(cliAgentIds)) =>
      runDoctorLintChecks(context(cfg, "lint"), { checks: [check] });
    const harnessNotice = (target: string) =>
      expect.objectContaining({
        severity: "info",
        target,
        path: "agents.defaults.model",
        message: `Agent "${target}" gets no background skill review while its model runs on the "claude-cli" harness. Reviews need the embedded OpenClaw harness or the Codex app-server harness.`,
        fixHint: undefined,
      });

    it("names each agent whose model runs on a CLI harness", async () => {
      const { findings } = await lint(
        cliDefault({
          cli: {},
          sandboxed: { sandbox: { mode: "all" } },
          api: { model: { primary: "anthropic/claude-sonnet-5" } },
        }),
      );
      expect(findings).toEqual([
        harnessNotice("cli"),
        harnessNotice("sandboxed"),
        expect.objectContaining({ severity: "info", target: "sandboxed" }),
      ]);
      expect(exitCodeFromFindings(findings)).toBe(0);
    });

    it("keeps warning about a hidden tool on a CLI harness", async () => {
      const { findings } = await lint(cliDefault({ cli: { tools: { profile: "messaging" } } }));
      expect(findings).toEqual([
        expect.objectContaining({ severity: "warning", path: "agents.entries.cli.tools.profile" }),
        harnessNotice("cli"),
      ]);
      expect(exitCodeFromFindings(findings)).toBe(1);
    });

    it("explains skill_workshop availability once per agent", async () => {
      const explain = vi.fn(explainToolAvailability);
      await lint(
        cliDefault({
          cli: {},
          "opted-out": { tools: { deny: ["skill_workshop"] } },
          sandboxed: { sandbox: { mode: "all" } },
          api: { model: { primary: "anthropic/claude-sonnet-5" } },
        }),
        registeredCheck(cliAgentIds, explain),
      );
      expect(explain.mock.calls.map(([params]) => params.agentId)).toEqual([
        "cli",
        "opted-out",
        "sandboxed",
        "api",
      ]);
    });

    it.each(["skill_workshop", "group:agents"])(
      "treats a %s deny as an opt-out for CLI agents",
      async (deny) => {
        const { findings } = await lint(
          cliDefault({ "opted-out": { tools: { deny: [deny] } }, cli: {} }),
        );
        expect(findings).toEqual([harnessNotice("cli")]);
      },
    );

    it("stays quiet when autonomous capture is off", async () => {
      const { findings } = await lint(
        workshopPluginConfig({ autonomous: { mode: "off" } }, cliDefault({ cli: {} })),
      );
      expect(findings).toEqual([]);
    });
  });
});
