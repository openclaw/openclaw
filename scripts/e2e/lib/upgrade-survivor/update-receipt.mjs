import assert from "node:assert/strict";

export function assertCompletedUpdate(result) {
  const rollback =
    result?.run?.verification?.rollbackOutcome ??
    result?.verification?.rollbackOutcome ??
    result?.rollbackOutcome;
  assert(
    !["succeeded", "failed"].includes(rollback?.status),
    `Update attempted rollback: ${rollback?.status}`,
  );
  if (result?.phase === undefined) {
    assert(result?.status === "ok", `update did not report ok: ${String(result?.status)}`);
    return false;
  }
  assert(
    result.phase === "finished" &&
      result.status === "succeeded" &&
      typeof result.runId === "string" &&
      result.runId.length > 0,
    `update did not finish successfully: ${String(result.phase)}/${String(result.status)}`,
  );
  assert(
    result.steps?.every((step) => step.status === "completed" || step.status === "skipped"),
    "successful update contained an unfinished step",
  );
  return true;
}
