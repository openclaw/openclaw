import { describe, expect, it, vi } from "vitest";
import type { AnyChannelPlugin } from "../channels/plugins/types.plugin.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  getActivePluginRegistry,
  setActivePluginRegistry,
  resetPluginRuntimeStateForTest,
} from "../plugins/runtime.js";
import { loadBundledPluginFacade } from "../test-utils/bundled-plugin-public-surface.js";
import { createTestRegistry } from "../test-utils/channel-plugins.js";
import { collectSecurityAuditFindings as collectFindings } from "./audit.test-support.js";

const { telegramSetupPlugin } = await loadBundledPluginFacade<{
  telegramSetupPlugin: AnyChannelPlugin;
}>({
  pluginId: "telegram",
  artifactBasename: "setup-plugin-api.js",
});
function collectSecurityAuditFindings(config: OpenClawConfig) {
  return collectFindings(config, { plugins: [telegramSetupPlugin] });
}

const checkId = "tools.openclaw.auto_approve_changes";

describe("delegated administration audit", () => {
  it.each<{ name: string; config: OpenClawConfig; severity: "warn" | "critical" | null }>([
    {
      name: "explicit grant even when execution and editing tools are denied",
      config: {
        tools: {
          deny: ["exec", "process", "write", "edit", "apply_patch"],
          openclaw: { autoApproveChanges: true },
        },
      },
      severity: "warn",
    },
    {
      name: "inferred Full Access",
      config: { tools: { exec: { host: "gateway", mode: "full" } } },
      severity: "warn",
    },
    {
      name: "explicit opt-out overrides inferred Full Access",
      config: {
        tools: {
          exec: { host: "gateway", mode: "full" },
          openclaw: { autoApproveChanges: false },
        },
      },
      severity: null,
    },
    {
      name: "disabled execution cannot establish inferred Full Access",
      config: { tools: { deny: ["exec"], exec: { host: "gateway", mode: "full" } } },
      severity: null,
    },
    {
      name: "workspace containment cannot be overridden by a standing grant",
      config: { tools: { fs: { workspaceOnly: true }, openclaw: { autoApproveChanges: true } } },
      severity: null,
    },
    {
      name: "delegation is unavailable in an all-session sandbox",
      config: {
        agents: { defaults: { sandbox: { mode: "all" } } },
        tools: { openclaw: { autoApproveChanges: true } },
      },
      severity: null,
    },
    {
      name: "provider policy denies inferred execution",
      config: {
        agents: { defaults: { model: { primary: "anthropic/claude-sonnet-4-5" } } },
        tools: { byProvider: { anthropic: { deny: ["exec"] } } },
      },
      severity: null,
    },
    {
      name: "provider exec mode requires approval",
      config: {
        agents: { defaults: { model: { primary: "anthropic/claude-sonnet-4-5" } } },
        tools: { byProvider: { anthropic: { exec: { mode: "ask" } } } },
      },
      severity: null,
    },
    {
      name: "explicitly empty roster has no delegated agent",
      config: {
        agents: { entries: {} },
        tools: { openclaw: { autoApproveChanges: true } },
        channels: { telegram: { dmPolicy: "open", allowFrom: ["*"] } },
      },
      severity: null,
    },
    {
      name: "shared channel defaults do not expose a transport",
      config: {
        tools: { openclaw: { autoApproveChanges: true } },
        channels: { defaults: { groupPolicy: "open" } },
      },
      severity: "warn",
    },
    {
      name: "a configured channel inherits the default group policy",
      config: {
        tools: { openclaw: { autoApproveChanges: true } },
        channels: { defaults: { groupPolicy: "open" }, discord: { enabled: true } },
      },
      severity: "critical",
    },
    {
      name: "Telegram sender overrides prevent an open group route",
      config: {
        tools: { openclaw: { autoApproveChanges: true } },
        channels: {
          telegram: {
            dmPolicy: "disabled",
            groupPolicy: "open",
            groups: { "-100123": { allowFrom: ["1234"] } },
          },
        },
      },
      severity: "warn",
    },
    {
      name: "Telegram topic wildcard overrides a restricted group sender list",
      config: {
        tools: { openclaw: { autoApproveChanges: true } },
        channels: {
          telegram: {
            dmPolicy: "disabled",
            groupPolicy: "open",
            groups: { "-100123": { allowFrom: ["1234"], topics: { "42": { allowFrom: ["*"] } } } },
          },
        },
      },
      severity: "critical",
    },
    {
      name: "unbound non-default Telegram groups do not reach the agent",
      config: {
        tools: { openclaw: { autoApproveChanges: true } },
        channels: {
          telegram: {
            defaultAccount: "primary",
            dmPolicy: "disabled",
            accounts: { primary: { groupPolicy: "disabled" }, secondary: { groupPolicy: "open" } },
          },
        },
      },
      severity: "warn",
    },
    {
      name: "explicit Telegram topic route reaches the agent on a non-default account",
      config: {
        tools: { openclaw: { autoApproveChanges: true } },
        channels: {
          telegram: {
            defaultAccount: "primary",
            dmPolicy: "disabled",
            accounts: {
              primary: { groupPolicy: "disabled" },
              secondary: {
                groupPolicy: "open",
                groups: { "-100123": { topics: { "42": { agentId: "main" } } } },
              },
            },
          },
        },
      },
      severity: "critical",
    },
    {
      name: "Telegram DMs requiring a topic cannot reach the agent when all topics are disabled",
      config: {
        tools: { openclaw: { autoApproveChanges: true } },
        channels: {
          telegram: {
            dmPolicy: "open",
            allowFrom: ["*"],
            groupPolicy: "disabled",
            direct: { "*": { requireTopic: true, topics: { "*": { enabled: false } } } },
          },
        },
      },
      severity: "warn",
    },
    {
      name: "Telegram DMs requiring a topic can reach the agent in an enabled topic",
      config: {
        tools: { openclaw: { autoApproveChanges: true } },
        channels: {
          telegram: {
            dmPolicy: "open",
            allowFrom: ["*"],
            groupPolicy: "disabled",
            direct: { "*": { requireTopic: true } },
          },
        },
      },
      severity: "critical",
    },
    {
      name: "open DMs",
      config: {
        tools: { openclaw: { autoApproveChanges: true } },
        channels: { telegram: { dmPolicy: "open", allowFrom: ["*"] } },
      },
      severity: "critical",
    },
    {
      name: "open groups",
      config: {
        tools: { openclaw: { autoApproveChanges: true } },
        channels: { telegram: { groupPolicy: "open" } },
      },
      severity: "critical",
    },
  ])("$name", async ({ config, severity }) => {
    const findings = (await collectSecurityAuditFindings(config)).filter(
      (finding) => finding.checkId === checkId,
    );
    if (severity === null) {
      expect(findings).toEqual([]);
      return;
    }
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({
      severity,
      detail: expect.stringContaining("main"),
      remediation: expect.stringContaining("tools.openclaw.autoApproveChanges"),
    });
    expect(findings[0]?.remediation).toContain("false");
  });

  it("reports each granted agent and respects per-agent overrides", async () => {
    const findings = (
      await collectSecurityAuditFindings({
        tools: { openclaw: { autoApproveChanges: true } },
        agents: {
          entries: {
            inherited: {},
            granted: { tools: { openclaw: { autoApproveChanges: true } } },
            restricted: { tools: { openclaw: { autoApproveChanges: false } } },
          },
        },
      })
    ).filter((finding) => finding.checkId === checkId);

    expect(findings).toHaveLength(2);
    expect(findings.map((finding) => finding.detail)).toEqual([
      expect.stringContaining("inherited"),
      expect.stringContaining("granted"),
    ]);
    expect(findings.every((finding) => finding.severity === "warn")).toBe(true);
  });
  it("honors an agent grant over a global opt-out", async () => {
    const findings = (
      await collectSecurityAuditFindings({
        tools: { openclaw: { autoApproveChanges: false } },
        agents: { entries: { main: { tools: { openclaw: { autoApproveChanges: true } } } } },
      })
    ).filter((finding) => finding.checkId === checkId);
    expect(findings).toHaveLength(1);
    expect(findings[0]?.severity).toBe("warn");
  });

  it("escalates only the agent reached by the open account, honoring overrides and binding precedence", async () => {
    const findings = (
      await collectSecurityAuditFindings({
        tools: { openclaw: { autoApproveChanges: true } },
        agents: { entries: { private: {}, public: {}, shadowed: {} } },
        channels: {
          telegram: {
            dmPolicy: "open",
            allowFrom: ["*"],
            groupPolicy: "disabled",
            accounts: { private: { dmPolicy: "allowlist" }, public: {} },
          },
        },
        bindings: [
          { agentId: "private", match: { channel: "telegram", accountId: "private" } },
          { agentId: "public", match: { channel: "telegram", accountId: "public" } },
          { agentId: "shadowed", match: { channel: "telegram", accountId: "public" } },
        ],
      })
    ).filter((finding) => finding.checkId === checkId);
    expect(findings.map((finding) => finding.severity)).toEqual(["warn", "critical", "warn"]);
    expect(findings[1]?.detail).toContain("channels.telegram.dmPolicy");
  });

  it("includes an implicit default account alongside a disabled named account", async () => {
    const findings = (
      await collectSecurityAuditFindings({
        tools: { openclaw: { autoApproveChanges: true } },
        channels: {
          telegram: {
            botToken: "123456:synthetic-test-token",
            dmPolicy: "open",
            allowFrom: ["*"],
            accounts: { fusion: { enabled: false } },
          },
        },
      })
    ).filter((finding) => finding.checkId === checkId);
    expect(findings).toHaveLength(1);
    expect(findings[0]?.severity).toBe("critical");
  });

  it.each([
    {
      name: "only the configured open group",
      group: {
        groupPolicy: "open" as const,
      },
      binding: "-100123",
    },
    {
      name: "only the configured open topic",
      group: {
        groupPolicy: "disabled" as const,
        topics: { "42": { groupPolicy: "open" as const, agentId: "public" } },
      },
    },
    {
      name: "inherited open policy with a topic-agent override",
      group: {
        groupPolicy: "open" as const,
        topics: { "42": { agentId: "public" } },
      },
      privateSeverity: "critical",
    },
    {
      name: "closed topic overrides an open group",
      group: {
        groupPolicy: "open" as const,
        topics: { "42": { groupPolicy: "disabled" as const, agentId: "public" } },
      },
      publicSeverity: "warn",
      privateSeverity: "critical",
    },
  ])("attributes $name", async ({ group, binding, publicSeverity, privateSeverity }) => {
    const findings = (
      await collectSecurityAuditFindings({
        tools: { openclaw: { autoApproveChanges: true } },
        agents: { entries: { private: {}, public: {} } },
        channels: {
          telegram: {
            groupPolicy: "disabled",
            groups: { "-100123": group },
          },
        },
        bindings: [
          ...(binding
            ? [
                {
                  agentId: "public",
                  match: { channel: "telegram", peer: { kind: "group" as const, id: binding } },
                },
              ]
            : []),
          { agentId: "private", match: { channel: "telegram" } },
        ],
      })
    ).filter((finding) => finding.checkId === checkId);
    expect(findings.map((finding) => finding.severity)).toEqual([
      privateSeverity ?? "warn",
      publicSeverity ?? "critical",
    ]);
  });

  it.each([
    {
      name: "audited environment",
      audited: "synthetic-test-token",
      ambient: undefined,
      severity: "critical",
    },
    {
      name: "ambient environment",
      audited: undefined,
      ambient: "synthetic-test-token",
      severity: "warn",
    },
  ])(
    "projects Telegram exposure using the supplied environment: $name",
    async ({ audited, ambient, severity }) => {
      vi.stubEnv("TELEGRAM_BOT_TOKEN", ambient);
      try {
        const findings = (
          await collectFindings(
            {
              tools: { openclaw: { autoApproveChanges: true } },
              channels: { defaults: { groupPolicy: "open" } },
            },
            { plugins: [telegramSetupPlugin], env: { TELEGRAM_BOT_TOKEN: audited } },
          )
        ).filter((finding) => finding.checkId === checkId);
        expect(findings).toHaveLength(1);
        expect(findings[0]?.severity).toBe(severity);
        if (severity === "critical") {
          expect(findings[0]?.detail).toContain("channels.defaults.groupPolicy");
        }
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

  it("uses the channel projection through non-deep plugin discovery", async () => {
    const previousRegistry = getActivePluginRegistry();
    setActivePluginRegistry(createTestRegistry([]));
    try {
      const findings = (
        await collectFindings(
          {
            tools: { openclaw: { autoApproveChanges: true } },
            channels: {
              telegram: {
                botToken: "123456:synthetic-test-token",
                dmPolicy: "open",
                allowFrom: ["*"],
                accounts: { fusion: { enabled: false } },
              },
            },
          },
          { plugins: undefined },
        )
      ).filter((finding) => finding.checkId === checkId);
      expect(findings.map((finding) => finding.severity)).toEqual(["critical"]);
    } finally {
      if (previousRegistry) {
        setActivePluginRegistry(previousRegistry);
      } else {
        resetPluginRuntimeStateForTest();
      }
    }
  });

  it("does not assign a wildcard group's open policy to an exact closed group", async () => {
    const findings = (
      await collectSecurityAuditFindings({
        tools: { openclaw: { autoApproveChanges: true } },
        agents: { entries: { private: {}, public: {} } },
        channels: {
          telegram: {
            groupPolicy: "disabled",
            groups: {
              "*": { groupPolicy: "open" },
              "-100123": { groupPolicy: "disabled" },
            },
          },
        },
        bindings: [
          {
            agentId: "private",
            match: { channel: "telegram", peer: { kind: "group", id: "-100123" } },
          },
          { agentId: "public", match: { channel: "telegram" } },
        ],
      })
    ).filter((finding) => finding.checkId === checkId);
    expect(findings.map((finding) => finding.severity)).toEqual(["warn", "critical"]);
  });

  it("uses the topic agent's final session for sandbox containment", async () => {
    const findings = (
      await collectSecurityAuditFindings({
        tools: { openclaw: { autoApproveChanges: true } },
        agents: { entries: { private: {}, public: { sandbox: { mode: "non-main" } } } },
        channels: {
          telegram: {
            groupPolicy: "disabled",
            groups: {
              "-100123": { topics: { "42": { groupPolicy: "open", agentId: "public" } } },
            },
          },
        },
        bindings: [{ agentId: "private", match: { channel: "telegram" } }],
      })
    ).filter((finding) => finding.checkId === checkId);
    expect(findings.map((finding) => finding.severity)).toEqual(["warn", "warn"]);
  });

  it("does not escalate an unsandboxed main grant for sandboxed open groups", async () => {
    const findings = (
      await collectSecurityAuditFindings({
        tools: { openclaw: { autoApproveChanges: true } },
        agents: { entries: { main: { sandbox: { mode: "non-main" } } } },
        channels: { telegram: { groupPolicy: "open" } },
      })
    ).filter((finding) => finding.checkId === checkId);
    expect(findings).toHaveLength(1);
    expect(findings[0]?.severity).toBe("warn");
  });
});
