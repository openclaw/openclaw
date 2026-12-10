import type { RelayAuthRelease } from "../../../scripts/relay-auth-release.mjs";

declare const BROWSER_RELAY_AUTH_RELEASE: RelayAuthRelease | undefined;

const release: RelayAuthRelease =
  // oxlint-disable-next-line unicorn/no-typeof-undefined -- Source runs have no bundler-defined identifier.
  typeof BROWSER_RELAY_AUTH_RELEASE === "undefined"
    ? { minimumAuthVersion: 3, v2ExpiresAt: null, phase: "strict", rehearsal: false }
    : BROWSER_RELAY_AUTH_RELEASE;
const startedAt = performance.now();

export function browserRelayAuthNow(): number {
  return release.rehearsal && release.clockAt
    ? Date.parse(release.clockAt) + performance.now() - startedAt
    : Date.now();
}

export function effectiveBrowserRelayAuthRelease(now = browserRelayAuthNow()): RelayAuthRelease {
  const acceptsV2 =
    release.phase === "grace" &&
    release.v2ExpiresAt !== null &&
    now < Date.parse(release.v2ExpiresAt);
  return {
    minimumAuthVersion: acceptsV2 ? 2 : 3,
    v2ExpiresAt: release.v2ExpiresAt,
    phase: acceptsV2 ? "grace" : "strict",
    rehearsal: release.rehearsal,
  };
}

export function browserRelayV2DeadlineDelay(): number | null {
  return release.v2ExpiresAt === null
    ? null
    : Math.min(2_147_483_647, Math.max(0, Date.parse(release.v2ExpiresAt) - browserRelayAuthNow()));
}

export function browserRelayAuthStatus(
  effective: RelayAuthRelease & {
    source?: "build" | "serving-owner";
  } = effectiveBrowserRelayAuthRelease(),
): string {
  const prefix = effective.rehearsal
    ? "Unreleased browser relay rehearsal; not a public release. "
    : "";
  const phase =
    effective.minimumAuthVersion === 2
      ? `Browser relay HMAC authentication v2 expires at ${effective.v2ExpiresAt}; update paired extensions and external CDP clients to v3.`
      : "Browser relay HMAC authentication v3 is required. Update paired extensions and external CDP clients.";
  const observation =
    effective.source === "build"
      ? "Configured build policy only; no authenticated serving relay was observed. "
      : "";
  return `${prefix}${observation}${phase} Legacy bearer/Basic admission is controlled separately by browser.extensionRelay.allowLegacyAuth.`;
}
