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

it("does not flag trusted-proxy browser control, which gets a process-local password", () => {
  expect(
    finding(
      {
        gateway: { auth: { mode: "trusted-proxy", trustedProxy: { userHeader: "x-user" } } },
        browser: { enabled: true },
      },
      "control_no_auth",
    ),
  ).toBeUndefined();
});

it.each([
  ["ws", "203.0.113.10", true],
  ["wss", "203.0.113.10", false],
  ["http", "203.0.113.10", true],
  ["https", "203.0.113.10", false],
  ["ws", "127.0.0.1", false],
])("flags unencrypted remote CDP over %s at %s: %s", (scheme, host, warns) => {
  const cdpUrl = `${scheme}://${host}:9222/devtools/browser/abc`;
  const result = finding({ browser: { profiles: { remote: { cdpUrl } } } }, "remote_cdp_http");
  if (warns) {
    expect(result).toMatchObject({
      severity: "warn",
      detail: expect.stringContaining(`uses ${scheme} CDP (${cdpUrl})`),
    });
  } else {
    expect(result).toBeUndefined();
  }
});

it("warns about a private CDP host without exposing secrets", () => {
  const cdpUrl = "http://169.254.169.254:9222/json/version?token=supersecrettokenvalue1234567890";
  const result = finding(
    {
      browser: {
        ssrfPolicy: { dangerouslyAllowPrivateNetwork: true },
        profiles: { remote: { cdpUrl } },
      },
    },
    "remote_cdp_private_host",
  );
  expect(result).toMatchObject({
    severity: "warn",
    detail: expect.stringContaining("token=supers…7890"),
  });
});
