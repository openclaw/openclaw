// Verifies gateway tool HTTP exposure audit findings.
import { describe, expect, it } from "vitest";
import type { OpenClawConfig } from "../config/config.js";
import { collectGatewayConfigFindings } from "./audit-gateway-config.js";

function hasFinding(
  findings: ReturnType<typeof collectGatewayConfigFindings>,
  checkId: string,
  severity?: "warn" | "critical",
) {
  return findings.some(
    (finding) => finding.checkId === checkId && (severity == null || finding.severity === severity),
  );
}

describe("security audit gateway HTTP tool findings", () => {
  it.each([
    { allow: ["cron"], expectedTools: "cron (→ automations)" },
    { allow: ["bash"], expectedTools: "bash (→ exec)" },
    { allow: ["apply-patch"], expectedTools: "apply-patch (→ apply_patch)" },
    { allow: ["  CrOn  ", "cron"], expectedTools: "CrOn (→ automations), cron (→ automations)" },
    { allow: ["automations", "cron", "cron"], expectedTools: "automations, cron (→ automations)" },
    { allow: ["automations"], expectedTools: "automations" },
    { allow: ["exec"], expectedTools: "exec" },
    {
      allow: [" GATEWAY ", "exec", "sessions_spawn"],
      expectedTools: "exec, sessions_spawn, gateway",
    },
  ])("reports the HTTP overrides configured as $allow", ({ allow, expectedTools }) => {
    const cfg: OpenClawConfig = {
      gateway: {
        bind: "lan",
        auth: { token: "secret" },
        tools: { allow },
      },
    };
    const finding = collectGatewayConfigFindings(cfg, cfg, {}).find(
      (entry) => entry.checkId === "gateway.tools_invoke_http.dangerous_allow",
    );
    expect(finding).toEqual({
      checkId: "gateway.tools_invoke_http.dangerous_allow",
      severity: "critical",
      title: "Gateway HTTP /tools/invoke re-enables dangerous tools",
      detail:
        `gateway.tools.allow includes ${expectedTools} which removes them from the default HTTP deny list. ` +
        "This can allow remote session spawning / control-plane actions via HTTP and increases the damage from remote code execution if the gateway is reachable.",
      remediation:
        "Remove these entries from gateway.tools.allow (recommended). " +
        "If you keep them enabled, keep gateway.bind loopback-only (or tailnet-only), restrict network exposure, and treat the gateway token/password as full-admin.",
    });
  });

  it("does not report entries that leave the default HTTP denies intact", () => {
    const cfg: OpenClawConfig = {
      gateway: { bind: "lan", tools: { allow: ["read", "tool_call", "group:runtime", "*"] } },
    };
    expect(
      hasFinding(
        collectGatewayConfigFindings(cfg, cfg, {}),
        "gateway.tools_invoke_http.dangerous_allow",
      ),
    ).toBe(false);
  });

  it.each([
    {
      name: "loopback bind",
      cfg: {
        gateway: {
          bind: "loopback",
          auth: { token: "secret" },
          tools: { allow: ["sessions_spawn"] },
        },
      } satisfies OpenClawConfig,
      expectedSeverity: "warn" as const,
    },
    {
      name: "loopback alias",
      cfg: {
        gateway: {
          bind: "loopback",
          auth: { token: "secret" },
          tools: { allow: ["cron"] },
        },
      } satisfies OpenClawConfig,
      expectedSeverity: "warn" as const,
    },
    {
      name: "loopback alias with public funnel",
      cfg: {
        gateway: {
          bind: "loopback",
          tailscale: { mode: "funnel" },
          auth: { token: "secret" },
          tools: { allow: ["bash"] },
        },
      } satisfies OpenClawConfig,
      expectedSeverity: "critical" as const,
    },
    {
      name: "non-loopback bind",
      cfg: {
        gateway: {
          bind: "lan",
          auth: { token: "secret" },
          tools: { allow: ["sessions_spawn", "gateway"] },
        },
      } satisfies OpenClawConfig,
      expectedSeverity: "critical" as const,
    },
    {
      name: "newly denied exec override",
      cfg: {
        gateway: {
          bind: "lan",
          auth: { token: "secret" },
          tools: { allow: ["exec"] },
        },
      } satisfies OpenClawConfig,
      expectedSeverity: "critical" as const,
    },
  ])(
    "scores dangerous gateway.tools.allow over HTTP by exposure: $name",
    ({ cfg, expectedSeverity }) => {
      const findings = collectGatewayConfigFindings(cfg, cfg, {});
      expect(
        hasFinding(findings, "gateway.tools_invoke_http.dangerous_allow", expectedSeverity),
      ).toBe(true);
    },
  );
});
