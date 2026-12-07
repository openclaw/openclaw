import type { AgentThinkingLevel } from "../config/types.agent-defaults.js";

/** The candidate facts that decide a single fallback attempt's run options. */
export type CandidateRunOptionFacts = {
  authProfileId?: string;
  configuredFallbackProfileId?: string;
  thinking?: AgentThinkingLevel;
};

/**
 * The chain-entry facts that belong on this attempt's run options: the account an
 * explicit `@profile` candidate named and the reasoning level it authored. Absent
 * facts are omitted, so an entry that names neither never overrides the run's own
 * account or level.
 */
export function candidateRunOptionPatch(facts: CandidateRunOptionFacts) {
  return {
    ...(facts.authProfileId ? { authProfileId: facts.authProfileId } : {}),
    ...(facts.configuredFallbackProfileId
      ? { configuredFallbackProfileId: facts.configuredFallbackProfileId }
      : {}),
    ...(facts.thinking ? { thinking: facts.thinking } : {}),
  };
}

/** The local-only auth options a forced fallback retry runs its attempt with. */
export function forceFallbackRetryOptionPatch(runOptions: { authProfileId?: string }) {
  return {
    authProfileFailurePolicy: "local" as const,
    cyberAccessProgram: "daybreak_blue" as const,
    authProfileId: runOptions.authProfileId,
  };
}
