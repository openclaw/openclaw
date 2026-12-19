import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { inspectUpdateRepairDriverAdmission } from "./update-repair-driver-admission.js";
import { staleUpdateRunGuidance } from "./update-run-activity.js";
import { createUpdateRunRecordFixture } from "./update-run-record.test-support.js";

const dirs = useAutoCleanupTempDirTracker(afterEach);
afterEach(() => vi.unstubAllEnvs());

it("points a pending activation at Gateway start instead of support", () => {
  const stateDir = dirs.make("pending-activation-");
  vi.stubEnv("OPENCLAW_STATE_DIR", stateDir);
  const writeTrial = (runId: string) => {
    fs.mkdirSync(path.join(stateDir, "git-install", "releases"), { recursive: true });
    fs.writeFileSync(
      path.join(stateDir, "git-install", "releases", ".trial"),
      JSON.stringify({ v: 2, runId, phase: "pending", attempts: 0 }),
    );
  };
  const run = createUpdateRunRecordFixture("pending-run", {
    phase: "activating",
    status: "running",
    createdAtMs: Date.now() - 3_600_000,
    updatedAtMs: Date.now() - 3_600_000,
    finishedAtMs: null,
  });
  const repairRefusal = () => {
    vi.useFakeTimers({ now: run.updatedAtMs + 60_000 });
    try {
      const admission = inspectUpdateRepairDriverAdmission([run], undefined);
      return admission.kind === "conflict" ? admission.message : admission.kind;
    } finally {
      vi.useRealTimers();
    }
  };
  const guidance =
    "prepared and waiting for the next Gateway start; activate it with `openclaw --profile work gateway start` (`openclaw --profile work gateway restart` if the Gateway is running, `openclaw --profile work gateway run` without a Gateway service); if the new version cannot start, the previous version is restored. A node-only host never starts it; run `openclaw --profile work update` there instead";
  vi.stubEnv("OPENCLAW_PROFILE", "work");

  writeTrial("other-run");
  expect(repairRefusal()).toContain("otherwise contact support");
  expect(staleUpdateRunGuidance(run)).toContain("run `openclaw update repair`");

  writeTrial("pending-run");
  expect(repairRefusal()).toBe(`Update pending-run: ${guidance}.`);
  expect(staleUpdateRunGuidance(run)).toBe(guidance);
});

it("keeps a pending activation for repair past the abandonment window only when asked", () => {
  const stateDir = dirs.make("pending-activation-aged-");
  vi.stubEnv("OPENCLAW_STATE_DIR", stateDir);
  fs.mkdirSync(path.join(stateDir, "git-install", "releases"), { recursive: true });
  fs.writeFileSync(
    path.join(stateDir, "git-install", "releases", ".trial"),
    JSON.stringify({ v: 2, runId: "pending-run", phase: "pending", attempts: 0 }),
  );
  const run = createUpdateRunRecordFixture("pending-run", {
    phase: "activating",
    status: "running",
    createdAtMs: Date.now() - 7_200_000,
    updatedAtMs: Date.now() - 7_200_000,
    finishedAtMs: null,
  });

  const repair = inspectUpdateRepairDriverAdmission([run], undefined, undefined, {
    preservePendingActivation: true,
  });
  expect(repair.kind).toBe("conflict");
  expect(repair.kind === "conflict" && repair.message).toContain(
    "prepared and waiting for the next Gateway start",
  );
  // Node-only trial retirement and Doctor keep the inactivity rule.
  expect(inspectUpdateRepairDriverAdmission([run], undefined).kind).toBe("recovery");
});
