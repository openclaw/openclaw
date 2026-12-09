import type { RelayAuthRelease } from "../../../scripts/relay-auth-release.mjs";

declare const BROWSER_RELAY_AUTH_RELEASE: RelayAuthRelease | undefined;

export const browserRelayAuthRelease: RelayAuthRelease =
  // oxlint-disable-next-line unicorn/no-typeof-undefined -- Source runs have no bundler-defined identifier.
  typeof BROWSER_RELAY_AUTH_RELEASE === "undefined"
    ? { phase: "grace", clientsAvailableAt: null, graceReleasedAt: null, strictNotBefore: null }
    : BROWSER_RELAY_AUTH_RELEASE;

export const browserRelayAcceptsV2 = browserRelayAuthRelease.phase === "grace";

export function browserRelayAuthStatus(): string {
  if (browserRelayAuthRelease.rehearsal) {
    return "Unreleased browser relay enforcement rehearsal: authentication v3 is required. This build is not a public release.";
  }
  if (!browserRelayAcceptsV2) {
    return "Browser relay authentication v3 is required. Update paired extensions and external CDP clients.";
  }
  return browserRelayAuthRelease.strictNotBefore
    ? `Browser relay authentication v2 and v3 are accepted during migration. A later release may require v3 on or after ${browserRelayAuthRelease.strictNotBefore}.`
    : "Browser relay authentication v2 and v3 are accepted during migration. Enforcement is not scheduled until compatible clients and the grace release are publicly available.";
}
