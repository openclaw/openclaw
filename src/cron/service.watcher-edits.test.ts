import { describe, expect, it, vi } from "vitest";
import { operatorRecoverySnapshotFixture } from "../gateway/server/client-fixtures.test-support.js";
import {
  completeWatcherRun,
  installHarnessCleanup,
  pendingWatcher,
  readHistory,
  watcher,
} from "./service.trigger-eval.test-support.js";
import { resolveCronOperatorExecutionRevision } from "./service/jobs-tool-policy.js";
import type { CronAddOptions } from "./service/state.js";
import type { CronJobCreate } from "./types.js";
describe("once watcher edits", () => {
  installHarnessCleanup();
  const writeSource = {
    version: 1,
    kind: "gateway",
    agentId: "main",
    sourceRunId: "create",
    snapshot: operatorRecoverySnapshotFixture("owner", "device", { scopes: ["operator.write"] }),
  } as const;

  async function finishAfterEdit(
    pending: Awaited<ReturnType<typeof pendingWatcher>>,
    patch: Pick<CronJobCreate, "schedule"> | Pick<CronJobCreate, "delivery">,
    renewed = writeSource,
  ) {
    const { h, jobId } = pending;
    await h.cron.update(jobId, patch, {
      operatorSource: { ...renewed, sourceRunId: "save" },
      directGatewayCapture: true,
      operatorSourceExecutionRevision: resolveCronOperatorExecutionRevision({
        ...h.cron.getJob(jobId)!,
        ...patch,
      }),
    });
    await completeWatcherRun(pending);
    expect(readHistory(h.storePath, jobId)[0]?.completionStatus).toBe("succeeded");
    const saved = (await h.cron.readJob(jobId))!;
    expect(saved).toMatchObject(patch);
    return saved;
  }

  async function expectOneCommandAfterCronEdit(options: CronAddOptions) {
    const pending = await pendingWatcher(
      { payload: { kind: "command", argv: ["check"] } },
      options,
    );
    const saved = await finishAfterEdit(pending, {
      schedule: { kind: "cron", expr: "*/2 * * * * *", staggerMs: 0 },
    });
    expect(saved.enabled).toBe(false);
    expect(saved.state.nextRunAtMs).toBeUndefined();
    vi.setSystemTime(Date.now() + 30_000);
    expect(await pending.h.cron.run(saved.id, "due")).toMatchObject({ ran: false });
  }

  it("does not repeat a successful once command after a cron expression edit", async () => {
    await expectOneCommandAfterCronEdit({
      operatorSource: writeSource,
      directGatewayCapture: true,
    });
  });

  it("disarms a pre-upgrade watcher after the same client edits its cron expression", async () => {
    await expectOneCommandAfterCronEdit({ operatorSource: writeSource });
  });

  const delivery = { mode: "announce", channel: "matrix", to: "old-room" } as const;
  const retarget = { delivery: { ...delivery, to: "new-room" } };

  it("disarms an older scoped watcher after a destination-only save", async () => {
    const scoped = {
      ...writeSource,
      snapshot: { ...writeSource.snapshot, grant: { pluginId: "fixture", grantId: "unchanged" } },
    };
    const pending = await pendingWatcher({ delivery }, { operatorSource: scoped });
    const saved = await finishAfterEdit(pending, retarget, scoped);
    expect(saved.enabled).toBe(false);
    expect(saved.state.nextRunAtMs).toBeUndefined();
  });

  it("keeps the watcher armed when a destination edit reduces permissions", async () => {
    const pending = await pendingWatcher(
      { delivery },
      {
        operatorSource: {
          ...writeSource,
          snapshot: { ...writeSource.snapshot, scopes: ["operator.admin"] },
        },
        directGatewayCapture: true,
      },
    );
    const saved = await finishAfterEdit(pending, retarget);
    expect(saved.enabled).toBe(true);
    expect(saved.state.nextRunAtMs).toBeGreaterThan(Date.now());
  });

  it("keeps the watcher armed when a destination edit replaces an inherited source", async () => {
    const pending = await pendingWatcher(
      { delivery },
      {
        operatorSource: writeSource,
        directGatewayCapture: false,
      },
    );
    const saved = await finishAfterEdit(pending, retarget);
    expect(saved.enabled).toBe(true);
    expect(saved.state.nextRunAtMs).toBeGreaterThan(Date.now());
  });
});
