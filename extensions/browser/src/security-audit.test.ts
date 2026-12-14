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

const cdpMarkers = {
  username: "fixture-cdp-username",
  password: "fixture-cdp-password",
  path: "fixture-cdp-path-bearer",
  query: "fixture-cdp-query-secret",
  fragment: "fixture-cdp-fragment",
};

function cdpUrlWithMarkers(scheme: string, host: string): string {
  const url = new URL(`${scheme}://${host}:9222/session/${cdpMarkers.path}/devtools/browser/abc`);
  url.username = cdpMarkers.username;
  url.password = cdpMarkers.password;
  url.searchParams.set("token", cdpMarkers.query);
  url.hash = cdpMarkers.fragment;
  return url.href;
}

it.each([
  ["ws", "203.0.113.10", true],
  ["wss", "203.0.113.10", false],
  ["http", "203.0.113.10", true],
  ["https", "203.0.113.10", false],
  ["ws", "127.0.0.1", false],
])("flags unencrypted remote CDP over %s at %s: %s", (scheme, host, warns) => {
  const cdpUrl = cdpUrlWithMarkers(scheme, host);
  const result = finding({ browser: { profiles: { remote: { cdpUrl } } } }, "remote_cdp_http");
  if (warns) {
    for (const marker of Object.values(cdpMarkers)) {
      expect(JSON.stringify(result).includes(marker)).toBe(false);
    }
    expect(result).toMatchObject({
      severity: "warn",
      detail: expect.stringContaining(`uses ${scheme} CDP (${scheme}://${host}:9222)`),
    });
  } else {
    expect(result).toBeUndefined();
  }
});

it.each(["http", "ws"])(
  "warns about a private CDP host over %s without exposing secrets",
  (scheme) => {
    const host = "169.254.169.254";
    const cdpUrl = cdpUrlWithMarkers(scheme, host);
    const result = finding(
      {
        browser: {
          ssrfPolicy: { dangerouslyAllowPrivateNetwork: true },
          profiles: { remote: { cdpUrl } },
        },
      },
      "remote_cdp_private_host",
    );
    for (const marker of Object.values(cdpMarkers)) {
      expect(JSON.stringify(result).includes(marker)).toBe(false);
    }
    expect(result).toMatchObject({
      severity: "warn",
      detail: expect.stringContaining(`private/internal CDP host (${scheme}://${host}:9222)`),
    });
  },
);
