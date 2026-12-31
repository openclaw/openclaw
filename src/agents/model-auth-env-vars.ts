import type { ProviderAuthEvidence } from "../secrets/provider-env-vars.js";

export { resolveProviderAuthLookupMaps as resolveProviderEnvAuthLookupMaps } from "../secrets/provider-env-vars.js";

export function listProviderEnvAuthLookupKeys(params: {
  envCandidateMap: Readonly<Record<string, readonly string[]>>;
  authEvidenceMap: Readonly<Record<string, readonly ProviderAuthEvidence[]>>;
}): string[] {
  return Array.from(
    new Set([...Object.keys(params.envCandidateMap), ...Object.keys(params.authEvidenceMap)]),
  ).toSorted((a, b) => a.localeCompare(b));
}
