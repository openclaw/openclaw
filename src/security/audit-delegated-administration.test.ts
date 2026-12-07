import { describe, expect, it } from "vitest";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { collectSecurityAuditFindings } from "./audit.test-support.js";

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
    expect(findings[1]?.detail).toContain("channels.telegram.accounts.public.dmPolicy");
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
