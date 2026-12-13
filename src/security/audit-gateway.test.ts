import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import type { OpenClawConfig } from "../config/config.js";
import { createConfigIO } from "../config/io.js";
import { collectGatewayConfigFindings } from "./audit-gateway-config.js";
import { collectSecretsInConfigFindings } from "./audit-secrets.js";
import { runSecurityAuditCore } from "./audit.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

function collect(cfg: OpenClawConfig, sourceConfig = cfg, env: NodeJS.ProcessEnv = {}) {
  return collectGatewayConfigFindings(cfg, sourceConfig, env);
}
function finding(checkId: string, severity?: string) {
  return expect.objectContaining(severity ? { checkId, severity } : { checkId });
}
function lan(auth: NonNullable<OpenClawConfig["gateway"]>["auth"]): OpenClawConfig {
  return { gateway: { bind: "lan", auth } };
}
const secretRef = (id: string) => ({ source: "env", provider: "default", id }) as const;

describe("security audit gateway config findings", () => {
  it.each([
    ["env references", "${AUDIT_SECRET}", false],
    ["literal secret", "synthetic-audit-secret", true],
    ["escaped reference", "$${AUDIT_SECRET}", true],
  ] as const)("audits loaded %s by authored provenance", async (_name, value, stored) => {
    const stateDir = tempDirs.make("openclaw-audit-env-");
    const configPath = path.join(stateDir, "openclaw.json");
    const env = { OPENCLAW_STATE_DIR: stateDir, AUDIT_SECRET: "synthetic-audit-secret" };
    await fs.writeFile(
      configPath,
      JSON.stringify({
        gateway: { auth: { mode: "password", password: value } },
        hooks: { enabled: true, token: value },
      }),
    );
    const snapshot = await createConfigIO({
      configPath,
      env,
      homedir: () => stateDir,
      pluginValidation: "core-only",
      shellEnvFallback: "defer",
      observe: false,
    }).readConfigFileSnapshot();
    expect(snapshot.valid).toBe(true);
    const report = await runSecurityAuditCore({
      config: snapshot.config,
      sourceConfig: snapshot.sourceConfig,
      configPath,
      stateDir,
      env,
      workspaceDir: stateDir,
      includeFilesystem: false,
    });
    for (const checkId of [
      "config.secrets.gateway_password_in_config",
      "config.secrets.hooks_token_in_config",
    ]) {
      expect(report.findings.some((entry) => entry.checkId === checkId)).toBe(stored);
      expect(
        collectSecretsInConfigFindings(snapshot.config).some((entry) => entry.checkId === checkId),
      ).toBe(stored);
    }
  });

  it("does not allow Tailscale auth outside loopback", () => {
    const cfg: OpenClawConfig = {
      gateway: {
        ...lan({ allowTailscale: true }).gateway,
        tailscale: { mode: "serve" },
      },
    };
    expect(collect(cfg)).toContainEqual(finding("gateway.bind_no_auth", "critical"));
  });

  it.each(["token", "password"] as const)("flags a blank %s as critical", (credential) => {
    const cfg: OpenClawConfig = {
      gateway: {
        bind: "loopback",
        auth: { mode: credential, [credential]: "  " },
      },
    };
    const findings = collect(cfg);
    expect(findings).toContainEqual(finding(`gateway.${credential}_placeholder_value`, "critical"));
    // The placeholder finding replaces the misleading length-only warning.
    expect(findings).not.toContainEqual(finding(`gateway.${credential}_too_short`));
  });

  it.each([
    ["token", "gateway-token"],
    ["token", "replace-me"],
    ["token", "your-token"],
    ["token", "replace-with-long-random-token"],
    ["token", "your-long-random-token"],
    ["token", "replace-with-a-long-random-token"],
    ["token", "change-me-to-a-long-random-token"],
    ["token", "change-me-now"],
    ["password", "replace-me"],
    ["password", "your-password"],
    ["password", "change-me-to-a-strong-password"],
  ] as const)("flags the published %s example %s as critical", (mode, value) => {
    const findings = collect({ gateway: { auth: { mode, [mode]: value } } });
    expect(findings).toContainEqual(finding(`gateway.${mode}_placeholder_value`, "critical"));
    expect(findings).not.toContainEqual(finding(`gateway.${mode}_too_short`));
  });

  it.each([
    [8, true],
    [16, false],
  ] as const)("preserves the length warning for a generated %i-byte token", (bytes, warn) => {
    const token = randomBytes(bytes).toString("hex");
    const findings = collect({ gateway: { auth: { mode: "token", token } } });
    expect(findings).not.toContainEqual(finding("gateway.token_placeholder_value"));
    expect(findings.some(({ checkId }) => checkId === "gateway.token_too_short")).toBe(warn);
  });

  it("evaluates gateway auth presence", () => {
    const noAuth = finding("gateway.bind_no_auth");
    expect(collect(lan({}))).toContainEqual(finding("gateway.bind_no_auth", "critical"));

    expect(collect(lan({ password: secretRef("OPENCLAW_GATEWAY_PASSWORD") }))).not.toContainEqual(
      noAuth,
    );

    const sourceConfig: OpenClawConfig = {
      ...lan({ token: secretRef("OPENCLAW_GATEWAY_TOKEN") }),
      secrets: { providers: { default: { source: "env" } } },
    };
    const resolvedConfig = { ...lan({}), secrets: sourceConfig.secrets };
    expect(collect(resolvedConfig, sourceConfig)).not.toContainEqual(noAuth);
  });

  it.each([
    undefined,
    {},
    { maxAttempts: 10, windowMs: 60_000, lockoutMs: 300_000 },
    { maxAttempts: 5 },
    { windowMs: 120_000 },
    { lockoutMs: 600_000 },
  ])("accepts effective auth rate limits at least as strict as defaults: %j", (rateLimit) => {
    expect(collect(lan({ token: "secret", rateLimit }))).not.toContainEqual(
      finding("gateway.auth_no_rate_limit"),
    );
  });

  it.each([
    [{ maxAttempts: 11 }, ["maxAttempts"]],
    [{ windowMs: 59_999 }, ["windowMs"]],
    [{ lockoutMs: 299_999 }, ["lockoutMs"]],
    [
      { maxAttempts: 1_000_000, windowMs: 1_000, lockoutMs: 1 },
      ["maxAttempts", "windowMs", "lockoutMs"],
    ],
  ] as const)("names weakened effective auth rate limits: %j", (rateLimit, weakenedFields) => {
    const result = collect(lan({ token: "secret", rateLimit })).find(
      (entry) => entry.checkId === "gateway.auth_no_rate_limit",
    );
    expect(result).toMatchObject({ severity: "warn" });
    for (const field of ["maxAttempts", "windowMs", "lockoutMs"]) {
      expect(result?.detail.includes(field)).toBe(weakenedFields.some((weak) => weak === field));
    }
  });

  it.each(["off", "serve", "funnel"] as const)(
    "scores weak auth rate limits for custom loopback with Tailscale %s",
    (mode) => {
      const findings = collect({
        gateway: {
          bind: "custom",
          customBindHost: "127.0.0.1",
          tailscale: { mode },
          auth: { mode: "password", password: "test-password", rateLimit: { maxAttempts: 11 } },
        },
      });
      if (mode === "off") {
        expect(findings).not.toContainEqual(finding("gateway.auth_no_rate_limit"));
      } else {
        expect(findings).toContainEqual(finding("gateway.auth_no_rate_limit", "warn"));
      }
    },
  );

  it.each([
    { bind: "loopback", auth: { mode: "token", token: "secret" } },
    {
      bind: "lan",
      auth: { mode: "trusted-proxy", trustedProxy: { userHeader: "x-forwarded-user" } },
    },
  ] as const)("preserves auth rate-limit exemptions: %j", (gateway) => {
    expect(
      collect({
        gateway: {
          ...gateway,
          auth: {
            ...gateway.auth,
            rateLimit: { maxAttempts: 1_000_000, windowMs: 1_000, lockoutMs: 1 },
          },
        },
      }),
    ).not.toContainEqual(finding("gateway.auth_no_rate_limit"));
  });

  it("warns when OPENCLAW_GATEWAY_TOKEN shadows a different configured token source", () => {
    const cfg: OpenClawConfig = {
      gateway: { auth: { token: "config-token" } },
    };
    expect(collect(cfg, cfg, { OPENCLAW_GATEWAY_TOKEN: "env-token" })).toContainEqual(
      finding("gateway.env_token_overrides_config"),
    );
  });
});
