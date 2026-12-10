export type RelayAuthRelease = {
  minimumAuthVersion: 2 | 3;
  v2ExpiresAt: string | null;
  phase: "grace" | "strict";
  rehearsal: boolean;
  clockAt?: string;
};
export const STRICT_RELAY_AUTH_RELEASE: Readonly<RelayAuthRelease>;
export function resolveRelayAuthRelease(
  raw?: string,
  releaseBuild?: boolean,
  builtAt?: string,
): RelayAuthRelease;
