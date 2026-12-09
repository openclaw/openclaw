// Covers loopback logging exposure audit findings.
import { describe, expect, it } from "vitest";
import type { OpenClawConfig } from "../config/config.js";
import { withEnvAsync } from "../test-utils/env.js";
import { collectSecurityAuditFindings } from "./audit.test-support.js";
import type { SecurityAuditFinding } from "./audit.types.js";

function hasGatewayFinding(
  checkId: "gateway.trusted_proxies_missing" | "gateway.loopback_no_auth",
  severity: "warn" | "critical",
  findings: SecurityAuditFinding[],
) {
  return findings.some((finding) => finding.checkId === checkId && finding.severity === severity);
}

function hasLoggingFinding(
  checkId: "logging.redact_off",
  severity: "warn",
  findings: SecurityAuditFinding[],
) {
  return findings.some((finding) => finding.checkId === checkId && finding.severity === severity);
}

describe("security audit loopback and logging findings", () => {
  it.each([
    { name: "unset auth", auth: undefined },
    { name: "token mode without a token", auth: { mode: "token" as const } },
  ])("reports runtime token rotation instead of no auth for $name", async ({ auth }) => {
    const findings = await collectSecurityAuditFindings(
      { gateway: { bind: "loopback", auth } },
      { env: {} },
    );
    for (const checkId of ["gateway.loopback_no_auth", "gateway.http.no_auth"]) {
      expect(findings.map((finding) => finding.checkId)).not.toContain(checkId);
    }
    expect(findings.some((finding) => finding.detail.includes('gateway.auth.mode="none"'))).toBe(
      false,
    );
    const runtimeTokenFindings = findings.filter(
      (finding) => finding.checkId === "gateway.auth.token_missing",
    );
    expect(runtimeTokenFindings).toEqual([
      expect.objectContaining({
        severity: "info",
        detail: expect.stringContaining("each restart generates a new token"),
        remediation: expect.stringContaining("openclaw config set gateway.auth.token <token>"),
      }),
    ]);
  });

  it("evaluates loopback control UI and logging exposure findings", async () => {
    await Promise.all([
      (async () => {
        const cfg: OpenClawConfig = {
          agents: { entries: { main: {} } },
          gateway: {
            bind: "loopback",
            controlUi: { enabled: true },
          },
        };
        expect(
          hasGatewayFinding(
            "gateway.trusted_proxies_missing",
            "warn",
            await collectSecurityAuditFindings(cfg),
          ),
        ).toBe(true);
      })(),
      withEnvAsync(
        {
          OPENCLAW_GATEWAY_TOKEN: undefined,
          OPENCLAW_GATEWAY_PASSWORD: undefined,
        },
        async () => {
          const cfg: OpenClawConfig = {
            agents: { entries: { main: {} } },
            gateway: {
              bind: "loopback",
              controlUi: { enabled: true },
              auth: { mode: "none" },
            },
          };
          expect(
            hasGatewayFinding(
              "gateway.loopback_no_auth",
              "critical",
              await collectSecurityAuditFindings(cfg),
            ),
          ).toBe(true);
        },
      ),
      (async () => {
        const cfg: OpenClawConfig = {};
        expect(
          hasLoggingFinding("logging.redact_off", "warn", await collectSecurityAuditFindings(cfg)),
        ).toBe(false);
      })(),
    ]);
  });
});
