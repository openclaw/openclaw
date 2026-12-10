import { afterEach, describe, expect, it } from "vitest";
import type { OpenClawConfig } from "../config/config.js";
import {
  getActivePluginRegistry,
  listImportedRuntimePluginIds,
  resetPluginRuntimeStateForTest,
} from "../plugins/runtime.js";
import {
  collectNodeDangerousAllowCommandFindings,
  collectNodeDenyCommandPatternFindings,
} from "./audit-extra.sync.js";
import { collectSecurityAuditFindings } from "./audit.test-support.js";

function config(
  commands: NonNullable<NonNullable<OpenClawConfig["gateway"]>["nodes"]>["commands"],
  bind?: NonNullable<OpenClawConfig["gateway"]>["bind"],
): OpenClawConfig {
  return { gateway: { bind, nodes: { commands } } };
}

describe("security audit node command findings", () => {
  it("evaluates ineffective gateway.nodes.commands.deny entries", () => {
    const cases: [string[], string[], string[]][] = [
      [["system.*", "system.runx"], ["system.*", "system.runx", "did you mean", "system.run"], []],
      [["system.run.prep"], ["system.run.prep", "did you mean", "system.run.prepare"], []],
      [["zzzzzzzzzzzzzz"], ["zzzzzzzzzzzzzz"], ["did you mean"]],
      [
        ["camera.snap", "screen.record", "camera.snapp", "system.*"],
        ["camera.snapp", "system.*", "did you mean", "camera.snap"],
        ["screen.record"],
      ],
    ];
    for (const [deny, included, excluded] of cases) {
      const findings = collectNodeDenyCommandPatternFindings(config({ deny }));
      const finding = findings.find(
        (entry) => entry.checkId === "gateway.nodes.deny_commands_ineffective",
      );
      expect(finding, deny.join(", ")).toMatchObject({ severity: "warn" });
      for (const text of included) {
        expect(finding?.detail).toContain(text);
      }
      for (const text of excluded) {
        expect(finding?.detail).not.toContain(text);
      }
    }
  });

  it("does not flag valid gateway.nodes.commands.deny entries as ineffective", () => {
    const findings = collectNodeDenyCommandPatternFindings(
      config({
        deny: [
          "camera.snap",
          "camera.clip",
          "screen.record",
          "desktop.stream",
          "sms.send",
          "system.run",
        ],
      }),
    );

    expect(findings).toStrictEqual([]);
  });

  it("keeps private and disabled core commands out of the known inventory", () => {
    const commands = ["worker.launch.v1", "device.apps"];
    const findings = collectNodeDenyCommandPatternFindings({
      ...config({ allow: commands, deny: commands }),
      wizard: { appRecommendations: false },
    });
    expect(findings[0]?.checkId).toBe("gateway.nodes.deny_commands_ineffective");
    for (const command of commands) {
      expect(findings[0]?.detail).toContain(command);
    }
  });

  it("evaluates dangerous gateway.nodes.commands.allow findings", () => {
    const commands = ["camera.snap", "screen.record", "health.summary"];
    const cases: [OpenClawConfig, "warn" | "critical" | undefined][] = [
      [config({ allow: commands }, "loopback"), "warn"],
      [config({ allow: commands }, "lan"), "critical"],
      [config({ allow: commands.slice(0, 2), deny: commands.slice(0, 2) }), undefined],
    ];
    for (const [cfg, severity] of cases) {
      const findings = collectNodeDangerousAllowCommandFindings(cfg);
      const finding = findings.find(
        (entry) => entry.checkId === "gateway.nodes.allow_commands_dangerous",
      );
      if (!severity) {
        expect(finding).toBeUndefined();
        continue;
      }
      expect(finding).toMatchObject({ severity });
      for (const text of commands) {
        expect(finding?.detail).toContain(text);
      }
    }
  });
});

describe("security audit plugin node commands without an active registry", () => {
  afterEach(() => resetPluginRuntimeStateForTest());

  it("flags file.write from plugin metadata without loading its runtime", async () => {
    resetPluginRuntimeStateForTest();
    expect(getActivePluginRegistry()).toBeNull();
    const findings = await collectSecurityAuditFindings(config({ allow: ["file.write"] }, "lan"));
    expect(findings).toContainEqual(
      expect.objectContaining({
        checkId: "gateway.nodes.allow_commands_dangerous",
        severity: "critical",
        detail: expect.stringContaining("file.write"),
      }),
    );
    expect(getActivePluginRegistry()).toBeNull();
    expect(listImportedRuntimePluginIds()).toEqual([]);
  });

  it("honors plugin disablement and explicit deny entries", async () => {
    for (const cfg of [
      { ...config({ allow: ["file.write"] }), plugins: { enabled: false } },
      {
        ...config({ allow: ["file.write"] }),
        plugins: { entries: { "file-transfer": { enabled: false } } },
      },
      { ...config({ allow: ["file.write"] }), plugins: { allow: ["canvas"] } },
      config({ allow: ["file.write"], deny: ["file.write"] }),
    ]) {
      const findings = await collectSecurityAuditFindings(cfg);
      expect(
        findings.some(({ checkId }) => checkId === "gateway.nodes.allow_commands_dangerous"),
      ).toBe(false);
    }
  });

  it("recognizes plugin defaults and dangerous commands in the deny list", async () => {
    resetPluginRuntimeStateForTest();
    const findings = await collectSecurityAuditFindings(
      config({ deny: ["canvas.present", "file.write"] }),
    );
    expect(
      findings.some(({ checkId }) => checkId === "gateway.nodes.deny_commands_ineffective"),
    ).toBe(false);
    expect(getActivePluginRegistry()).toBeNull();
    expect(listImportedRuntimePluginIds()).toEqual([]);
  });
});

describe("security audit sibling plugin node metadata", () => {
  afterEach(() => resetPluginRuntimeStateForTest());

  it("flags dangerous commands from enabled sibling providers without importing runtimes", async () => {
    resetPluginRuntimeStateForTest();
    const allow = [
      "googlemeet.chrome",
      "zoommeetings.chrome",
      "teamsmeetings.chrome",
      "slackhuddles.chrome",
      "computer.act",
      "codex.cli.session.resume",
      "codex.exec-server.stdio.v1",
      "codex.app-server.stdio.v1",
      `codex.app-server.stdio.v1.${"a".repeat(64)}`,
    ];
    const entries = Object.fromEntries(
      [
        "google-meet",
        "zoom-meetings",
        "teams-meetings",
        "slack-huddles",
        "cua-computer",
        "codex",
      ].map((id) => [id, { enabled: true }]),
    );
    const findings = await collectSecurityAuditFindings({
      ...config({ allow }, "lan"),
      plugins: { entries },
    });
    const finding = findings.find(
      ({ checkId }) => checkId === "gateway.nodes.allow_commands_dangerous",
    );
    expect(finding?.severity).toBe("critical");
    for (const command of allow) {
      expect(finding?.detail).toContain(command);
    }
    expect(getActivePluginRegistry()).toBeNull();
    expect(listImportedRuntimePluginIds()).toEqual([]);
  });

  it("does not recognize invalid version suffixes as node commands", async () => {
    const findings = await collectSecurityAuditFindings({
      ...config({
        deny: [
          `codex.app-server.stdio.v1.${"a".repeat(63)}`,
          `codex.app-server.stdio.v1.${"A".repeat(64)}`,
        ],
      }),
      plugins: { entries: { codex: { enabled: true } } },
    });
    const finding = findings.find(
      ({ checkId }) => checkId === "gateway.nodes.deny_commands_ineffective",
    );
    expect(finding?.detail).toContain("Unknown command names");
    expect(finding?.detail).toContain("a".repeat(63));
    expect(finding?.detail).toContain("A".repeat(64));
  });

  it("recognizes default commands from every sibling command provider", async () => {
    resetPluginRuntimeStateForTest();
    const deny = [
      "logbook.snapshot",
      "openclaw.sessions.list.v1",
      "openclaw.sessions.read.v1",
      "ollama.models",
      "ollama.chat",
      "google.oauth.loopback",
      "anthropic.claude.sessions.list.v1",
      "anthropic.claude.terminal.start.v1",
      "codex.appServer.threads.list.v1",
      "codex.cli.sessions.list",
      "codex.terminal.start.v1",
      "opencode.sessions.list.v1",
      "acpx.pi.sessions.list.v1",
    ];
    const entries = Object.fromEntries(
      [
        "logbook",
        "session-share",
        "ollama",
        "google",
        "anthropic",
        "codex",
        "opencode",
        "acpx",
      ].map((id) => [id, { enabled: true }]),
    );
    const findings = await collectSecurityAuditFindings({
      ...config({ deny }),
      plugins: { entries },
    });
    expect(
      findings.filter(({ checkId }) => checkId === "gateway.nodes.deny_commands_ineffective"),
    ).toEqual([]);
    expect(getActivePluginRegistry()).toBeNull();
    expect(listImportedRuntimePluginIds()).toEqual([]);
  });
});
