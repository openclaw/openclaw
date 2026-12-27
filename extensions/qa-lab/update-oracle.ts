import assert from "node:assert/strict";

type QaReleaseTrial = {
  buildId?: string;
  phase: string;
  outcome?: { status?: string };
};

export function assertServingUpdate(
  candidateBuildId: string | undefined,
  servingBuildId: string | undefined,
  trial?: QaReleaseTrial,
) {
  assert(
    typeof candidateBuildId === "string" && candidateBuildId.length > 0,
    "Candidate has no build ID",
  );
  if (trial) {
    assert(
      trial.phase === "committed" && trial.outcome?.status === "succeeded",
      `Update trial ${trial.phase}; serving ${servingBuildId}, expected ${candidateBuildId}`,
    );
    assert.equal(trial.buildId, candidateBuildId, "Launcher committed a different candidate");
  }
  assert.equal(servingBuildId, candidateBuildId, "Gateway is not serving the candidate build");
}
