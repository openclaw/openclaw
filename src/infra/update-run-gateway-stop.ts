import type { UpdateRunRecord } from "./update-run-record.js";

export function hasUpdateGatewayStopIntent(run: UpdateRunRecord): boolean {
  const stopped = run.steps.some(
    ({ step, status }) =>
      step === "service-stop" &&
      (status === "completed" || status === "in_progress" || status === "failed"),
  );
  const managed =
    run.target.installationMethod === "managed-service" ||
    run.steps.some(
      ({ step, status }) => step === "managed-service update handoff" && status === "completed",
    );
  return (
    stopped ||
    (managed && (run.phase === "activating" || run.steps.some(({ step }) => step === "activating")))
  );
}

export function findUpdateGatewayStop(
  runs: readonly UpdateRunRecord[],
): { runId: string; started: boolean } | undefined {
  let started = false;
  for (const run of runs) {
    if (
      run.verification.settled === true ||
      (run.status === "succeeded" && run.reason === "manual-gateway-start")
    ) {
      return undefined;
    }
    const stopped = hasUpdateGatewayStopIntent(run);
    started ||=
      (run.verification.serviceRunning === true &&
        (!stopped || run.verification.booted === true)) ||
      run.steps.some(
        ({ step, status }) =>
          ["service-start", "service-running", "managed-service-restart"].includes(step) &&
          status === "completed",
      );
    if (stopped) {
      return { runId: run.runId, started };
    }
  }
  return undefined;
}
