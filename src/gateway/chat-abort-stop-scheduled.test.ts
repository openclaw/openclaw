import { afterEach, expect, it, vi } from "vitest";
import { clearCronJobActive, markCronJobActive } from "../cron/active-jobs.js";
import { registerActiveCronTaskRun } from "../cron/service/active-run-cancellation.js";
import { stopWorkStartedBy } from "./chat-abort-stop-work.js";

const scope = { stateIdentityKey: "db", storeKey: "store" };
const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const release of cleanup.splice(0).toReversed()) {
    release();
  }
});

function start(id: string, owner = scope) {
  const marker = markCronJobActive(id, { ...owner, agentId: "main", sessionKey: "shared" });
  cleanup.push(() => clearCronJobActive(id, marker));
  const controller = new AbortController();
  const onCancel = vi.fn();
  const bind = () => {
    const release = registerActiveCronTaskRun({
      runId: `run-${id}`,
      controller,
      activeJobMarker: marker,
      onCancel,
    });
    if (release) {
      cleanup.push(release);
    }
  };
  return { marker, bind, signal: controller.signal, onCancel };
}

it("requests Stop only for suspended jobs in the committing database and scheduler", () => {
  const affected = start("affected");
  const local = start("self-hosted");
  const otherDb = start("other-db", { ...scope, stateIdentityKey: "other" });
  const otherStore = start("other-store", { ...scope, storeKey: "other" });
  for (const run of [affected, local, otherDb, otherStore]) {
    run.bind();
  }
  const stop = () =>
    stopWorkStartedBy({
      ...scope,
      reason: "Schedule access revoked.",
      scheduledJobs: [
        { id: "affected" },
        { id: "other-db" },
        { id: "other-store" },
        { id: "idle" },
      ],
    });
  expect(stop()).toEqual({ stopRequested: 1 });
  expect(affected.signal.reason).toBe("Schedule access revoked.");
  expect(affected.marker).toMatchObject({
    messageSourceAuthorityRevoked: true,
    scheduleMutated: true,
    triggerMutated: true,
  });
  expect(stop()).toEqual({ stopRequested: 1 });
  expect(affected.onCancel).toHaveBeenCalledTimes(1);
  clearCronJobActive("affected", affected.marker);
  expect(stop()).toEqual({ stopRequested: 0 });
  for (const run of [local, otherDb, otherStore]) {
    expect(run.signal.aborted).toBe(false);
    expect(run.marker?.messageSourceAuthorityRevoked).toBeUndefined();
  }
});

it("retains a scheduled Stop requested before the run controller binds", () => {
  const pending = start("pending");
  expect(
    stopWorkStartedBy({ ...scope, reason: "Access lost.", scheduledJobs: [{ id: "pending" }] }),
  ).toEqual({
    stopRequested: 1,
  });
  pending.bind();
  expect(pending.signal.reason).toBe("Access lost.");
});
