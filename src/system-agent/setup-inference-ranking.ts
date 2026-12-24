import type { SetupInferenceCandidate } from "./setup-inference-core.js";

function candidateRank(candidate: SetupInferenceCandidate): number | undefined {
  const saved = candidate.kind.startsWith("saved-auth:");
  if (candidate.modelTarget === "utility" || (!saved && candidate.credentials === false)) {
    return undefined;
  }
  if (candidate.kind === "existing-model") {
    return 0;
  }
  if (saved) {
    return 1;
  }
  if (candidate.kind === "codex-cli") {
    return candidate.credentials === true ? 2 : undefined;
  }
  if (candidate.kind === "claude-cli") {
    return 3;
  }
  if (candidate.kind === "openai-api-key") {
    return 4;
  }
  if (candidate.kind === "anthropic-api-key") {
    return 5;
  }
  if (candidate.kind.startsWith("provider-auto:")) {
    switch (candidate.modelRef.split("/", 1)[0]) {
      case "llama-app":
        return 6;
      case "ollama":
        return 7;
      case "lmstudio":
        return 8;
      case "llama-cpp":
        return 9;
      default:
        return undefined;
    }
  }
  return undefined;
}

export function rankSetupInferenceCandidates(
  candidates: readonly SetupInferenceCandidate[],
): SetupInferenceCandidate[] {
  return candidates
    .map((candidate) => ({ candidate, rank: candidateRank(candidate) }))
    .filter(
      (entry): entry is { candidate: SetupInferenceCandidate; rank: number } =>
        entry.rank !== undefined,
    )
    .toSorted(
      (a, b) =>
        a.rank - b.rank ||
        a.candidate.kind.localeCompare(b.candidate.kind) ||
        a.candidate.modelRef.localeCompare(b.candidate.modelRef),
    )
    .map(({ candidate }) => candidate);
}
