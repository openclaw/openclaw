import { expect, it } from "vitest";
import { collectBrowserSecurityAuditFindings } from "./security-audit.js";

type Config = Parameters<typeof collectBrowserSecurityAuditFindings>[0]["config"];
function finding(config: Config, id: string) {
  return collectBrowserSecurityAuditFindings({
    config,
    sourceConfig: config,
    env: {},
    stateDir: "/tmp/openclaw-state",
    configPath: "/tmp/openclaw.json",
  }).find((entry) => entry.checkId === `browser.${id}`);
}

it.each([true, false])("reports legacy relay authentication only when enabled=%s", (enabled) => {
  const result = finding(
    { browser: { extensionRelay: { allowLegacyAuth: enabled } } },
    "extension_relay_legacy_auth",
  );
  if (enabled) {
    expect(result).toMatchObject({
      severity: "warn",
      remediation: expect.stringContaining("allowLegacyAuth=false"),
    });
  } else {
    expect(result).toBeUndefined();
  }
});

it("flags browser control without auth", () => {
  expect(
    finding(
      {
        gateway: { controlUi: { enabled: false }, auth: {} },
        browser: { enabled: true },
      },
      "control_no_auth",
    ),
  ).toMatchObject({ severity: "critical" });
});

it("does not flag control_no_auth under trusted-proxy mode where browser auth is process-local", () => {
  expect(
    finding(
      {
        gateway: {
          auth: { mode: "trusted-proxy", trustedProxy: { userHeader: "x-forwarded-user" } },
        },
        browser: { enabled: true },
      },
      "control_no_auth",
    ),
  ).toBeUndefined();
});

it("still flags control_no_auth under trusted-proxy when auto-generation is disabled in test env", () => {
  const result = collectBrowserSecurityAuditFindings({
    config: {
      gateway: {
        auth: { mode: "trusted-proxy", trustedProxy: { userHeader: "x-forwarded-user" } },
      },
      browser: { enabled: true },
    },
    sourceConfig: {
      gateway: {
        auth: { mode: "trusted-proxy", trustedProxy: { userHeader: "x-forwarded-user" } },
      },
      browser: { enabled: true },
    },
    env: { NODE_ENV: "test" },
    stateDir: "/tmp/openclaw-state",
    configPath: "/tmp/openclaw.json",
  }).find((entry) => entry.checkId === "browser.control_no_auth");

  expect(result).toMatchObject({ severity: "critical" });
});

it("accepts a SecretRef password under trusted-proxy even when auto-generation is disabled", () => {
  const cfg: Config = {
    gateway: {
      auth: {
        mode: "trusted-proxy",
        trustedProxy: { userHeader: "x-forwarded-user" },
        password: { source: "env", provider: "default", id: "GW_PASS" },
      },
    },
    browser: { enabled: true },
  };
  const result = collectBrowserSecurityAuditFindings({
    config: cfg,
    sourceConfig: cfg,
    env: { NODE_ENV: "test" },
    stateDir: "/tmp/openclaw-state",
    configPath: "/tmp/openclaw.json",
  }).find((entry) => entry.checkId === "browser.control_no_auth");

  expect(result).toBeUndefined();
});

it("tailors remediation to gateway.auth.token for explicit token and none modes", () => {
  for (const mode of ["token", "none"] as const) {
    const result = finding(
      {
        gateway: { auth: { mode, password: "inactive-password" } },
        browser: { enabled: true },
      },
      "control_no_auth",
    );
    expect(result).toMatchObject({
      severity: "critical",
      remediation: expect.stringContaining("gateway.auth.token"),
    });
    expect(result?.remediation).not.toContain("gateway.auth.password");
  }
});

it("still flags control_no_auth in password mode when only an inactive token is configured", () => {
  const result = collectBrowserSecurityAuditFindings({
    config: {
      gateway: { auth: { mode: "password", token: "inactive-token" } },
      browser: { enabled: true },
    },
    sourceConfig: {
      gateway: { auth: { mode: "password", token: "inactive-token" } },
      browser: { enabled: true },
    },
    env: { OPENCLAW_GATEWAY_TOKEN: "inactive-env-token" },
    stateDir: "/tmp/openclaw-state",
    configPath: "/tmp/openclaw.json",
  }).find((entry) => entry.checkId === "browser.control_no_auth");

  expect(result).toMatchObject({
    severity: "critical",
    remediation: expect.stringContaining("gateway.auth.password"),
  });
  expect(result?.remediation).not.toContain("gateway.auth.token");
});

it.each<[string, string, string?]>([
  ["http://example.com:9222", "remote_cdp_http", undefined],
  [
    "http://169.254.169.254:9222/json/version?token=supersecrettokenvalue1234567890",
    "remote_cdp_private_host",
    "token=supers…7890",
  ],
])("warns about remote CDP %s without exposing secrets", (cdpUrl, id, redacted) => {
  const result = finding(
    {
      browser: {
        ...(redacted ? { ssrfPolicy: { dangerouslyAllowPrivateNetwork: true } } : {}),
        profiles: { remote: { cdpUrl, color: "#0066CC" } },
      },
    },
    id,
  );
  expect(result).toMatchObject({
    severity: "warn",
    ...(redacted ? { detail: expect.stringContaining(redacted) } : {}),
  });
});
