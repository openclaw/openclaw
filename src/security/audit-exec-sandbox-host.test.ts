// Covers exec sandbox host audit findings.
import { describe, expect, it } from "vitest";
import type { OpenClawConfig } from "../config/config.js";
import { collectSecurityAuditFindings } from "./audit.test-support.js";
import type { SecurityAuditFinding } from "./audit.types.js";

type SandboxHostCheckId =
  | "tools.exec.host_sandbox_no_sandbox_defaults"
  | "tools.exec.host_sandbox_no_sandbox_agents";

function hasFinding(checkId: SandboxHostCheckId, findings: SecurityAuditFinding[]) {
  return findings.some((finding) => finding.checkId === checkId && finding.severity === "warn");
}

describe("security audit exec sandbox host findings", () => {
  it.each<{ name: string; cfg: OpenClawConfig; checkId: SandboxHostCheckId }>([
    {
      name: "defaults host is sandbox",
      cfg: {
        tools: {
          exec: {
            host: "sandbox",
          },
        },
        agents: {
          entries: { main: {} },
          defaults: {
            sandbox: {
              mode: "off",
            },
          },
        },
      } satisfies OpenClawConfig,
      checkId: "tools.exec.host_sandbox_no_sandbox_defaults" as const,
    },
    {
      name: "agent override host is sandbox",
      cfg: {
        tools: {
          exec: {
            host: "gateway",
          },
        },
        agents: {
          defaults: {
            sandbox: {
              mode: "off",
            },
          },
          entries: {
            ops: {
              tools: {
                exec: {
                  host: "sandbox",
                },
              },
            },
          },
        },
      } satisfies OpenClawConfig,
      checkId: "tools.exec.host_sandbox_no_sandbox_agents" as const,
    },
  ])("$name", async ({ cfg, checkId }) => {
    const findings = await collectSecurityAuditFindings(cfg);
    expect(hasFinding(checkId, findings)).toBe(true);
    expect(findings.find((finding) => finding.checkId === checkId)?.remediation).not.toContain(
      '"non-main"',
    );
  });
});

it.each(["defaults", "agent"] as const)(
  "warns when %s sandbox exec leaves main sessions unsandboxed",
  async (scope) => {
    for (const mode of ["non-main", "all"] as const) {
      const cfg: OpenClawConfig = {
        session: { mainKey: "home" },
        tools: { exec: { host: scope === "defaults" ? "sandbox" : "gateway" } },
        agents: {
          defaults: { sandbox: { mode } },
          entries: {
            ops: scope === "agent" ? { tools: { exec: { host: "sandbox" } } } : {},
          },
        },
      };
      const checkId =
        scope === "defaults"
          ? "tools.exec.host_sandbox_no_sandbox_defaults"
          : "tools.exec.host_sandbox_no_sandbox_agents";
      const finding = (await collectSecurityAuditFindings(cfg)).find(
        (entry) => entry.checkId === checkId,
      );
      if (mode === "all") {
        expect(finding).toBeUndefined();
      } else {
        expect(finding).toMatchObject({ severity: "warn" });
        expect(finding?.detail).toMatch(/main sessions.*fail closed/i);
        expect(finding?.remediation).toContain('mode="all"');
        expect(finding?.remediation).toContain('tools.exec.mode="ask"');
        expect(finding?.remediation).not.toContain('"non-main"');
      }
    }
  },
);
