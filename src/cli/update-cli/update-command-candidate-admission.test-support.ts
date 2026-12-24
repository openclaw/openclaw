import { expect, it } from "vitest";
import {
  createCandidateAdmissionFixtures,
  type CandidateAdmissionFixture,
} from "./update-command-candidate-admission-fixture.test-support.js";
import * as runtimeRecovery from "./update-command-runtime-recovery.test-support.js";

export function registerCandidateAdmissionTests(f: CandidateAdmissionFixture) {
  const {
    nodeVersionSatisfiesEngine,
    invokeUpdateCli,
    lastWriteJsonCall,
    expectNoSideEffects,
    ExitError,
    serviceStop,
    candidateCheck,
    nodeOnlyInstallation,
    nodeServiceCommand,
    nodeServiceRuntime,
  } = f;

  const { prepareCandidateAdmissionFixture, candidateAdmissionVerdict } =
    createCandidateAdmissionFixtures(f);
  const prepare = () =>
    prepareCandidateAdmissionFixture({ marker: true, verdict: candidateAdmissionVerdict() });
  const update = (options: Parameters<typeof invokeUpdateCli>[0] = {}) =>
    invokeUpdateCli({ admission: "auto", yes: true, restart: false, json: true, ...options });

  it("candidate admission: keeps dry-run on installed checks without staging", async () => {
    runtimeRecovery.stubNodeRuntime();
    const { stages, contexts } = await prepare();
    nodeVersionSatisfiesEngine.mockReturnValue(false);

    await update({ restart: undefined, dryRun: true });

    expect(stages).toEqual([]);
    expect(contexts).toEqual([]);
    expect(lastWriteJsonCall()).toMatchObject({
      dryRun: true,
      failures: expect.arrayContaining([
        expect.objectContaining({ reason: "preflight-node-runtime-incompatible" }),
      ]),
    });
    expectNoSideEffects(serviceStop, candidateCheck);
  });

  it("candidate admission: refuses a live same-state node host before staging", async () => {
    const { stages } = await prepare();
    nodeOnlyInstallation.mockResolvedValue(true);
    nodeServiceCommand.mockResolvedValueOnce({
      programArguments: ["node", "openclaw.mjs", "node", "run"],
      environment: { OPENCLAW_SERVICE_KIND: "node" },
    });
    nodeServiceRuntime.mockResolvedValueOnce({ status: "running", pid: 5151 });

    try {
      await expect(update()).rejects.toEqual(new ExitError(1));
    } finally {
      nodeOnlyInstallation.mockResolvedValue(false);
    }

    expect(stages).toEqual([]);
    expect(lastWriteJsonCall()).toMatchObject({
      status: "error",
      reason: "database-migration-owner-live",
    });
    expectNoSideEffects(serviceStop, candidateCheck);
  });
}
