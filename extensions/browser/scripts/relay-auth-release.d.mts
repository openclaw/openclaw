export type RelayAuthRelease = {
  phase: "grace" | "strict";
  rehearsal?: true;
  extensionVersion?: string;
  mcporterVersion?: string;
  clientsAvailableAt: string | null;
  graceReleasedAt: string | null;
  strictNotBefore: string | null;
};
export function resolveRelayAuthRelease(
  raw?: string,
  builtAt?: string,
  releaseBuild?: boolean,
  privateQa?: boolean,
): RelayAuthRelease;
