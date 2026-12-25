import path from "node:path";
import { expect, it } from "vitest";
import { getActiveCronJobCount } from "../cron/active-jobs.js";
import { CronService } from "../cron/service.js";
import type { CronJobCreate, CronStoredJob } from "../cron/types.js";
import { openOpenClawStateDatabase } from "../state/openclaw-state-db.js";
import { ensureCanonicalUserProfileForEmail } from "../state/user-profile-writes.js";
import { createTestGatewayScheduler } from "../test-utils/gateway-scheduler-clock.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { admitCronHostRun } from "./cron-owner-admission.js";
import { createContext } from "./server-plugin-in-process-dispatch.test-support.js";

const silent = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };
const hourly = { kind: "every", everyMs: 3_600_000 } as const;
const turn = { kind: "agentTurn", message: "Write the report" } as const;
const kinds: Record<string, Pick<CronJobCreate, "schedule" | "payload"> & Partial<CronJobCreate>> =
  {
    "agent turn": { schedule: hourly, payload: turn },
    "main session event": {
      schedule: hourly,
      payload: { kind: "systemEvent", text: "Check the report" },
      sessionTarget: "main",
    },
    command: { schedule: hourly, payload: { kind: "command", argv: ["true"] } },
    script: { schedule: hourly, payload: { kind: "script", script: "return {};" } },
    condition: {
      schedule: hourly,
      payload: turn,
      trigger: { script: "return { fire: true };" },
    },
    "watched command": { schedule: { kind: "on-exit", command: "true" }, payload: turn },
    stream: { schedule: { kind: "stream", command: ["true"] }, payload: turn },
  };

function readRow(id: string): Record<string, unknown> {
  const row = openOpenClawStateDatabase()
    .db.prepare("SELECT job_json FROM cron_jobs WHERE job_id = ?")
    .get(id) as { job_json: string };
  return JSON.parse(row.job_json);
}

it.each(
  Object.keys(kinds).flatMap((kind) => [
    { kind, scopes: ["operator.write"], owner: false },
    { kind, scopes: ["operator.admin"], owner: true },
  ]),
)("runs, edits and saves an old $kind saved with $scopes", async ({ kind, scopes, owner }) => {
  await withOpenClawTestState(
    { scenario: "minimal", prepareProfileCatalog: true },
    async ({ stateDir }) => {
      const { id: profileId } = await ensureCanonicalUserProfileForEmail("person@example.test");
      const context = createContext([], () => ({}));
      const runs: Array<{ owner: boolean | undefined; scopes: readonly string[] | undefined }> = [];
      const record = async (job: CronStoredJob) => {
        const admitted = await admitCronHostRun({ job, context });
        runs.push({ owner: admitted?.grant.owner, scopes: admitted?.scopes });
        return { status: "ok" as const };
      };
      const start = () => {
        const cron = new CronService({
          storePath: path.join(stateDir, "cron", "jobs.json"),
          scheduler: createTestGatewayScheduler(),
          cronEnabled: false,
          cronConfig: { triggers: { enabled: true } },
          defaultAgentId: "main",
          log: silent,
          enqueueSystemEvent: () => {},
          evaluateCronTrigger: async ({ job }) => {
            await record(job);
            return { kind: "evaluated", fire: true };
          },
          runIsolatedAgentJob: ({ job }) => record(job),
          runSessionEvent: ({ job }) => record(job),
          runCommandJob: ({ job }) => record(job),
          runScriptJob: ({ job }) => record(job),
        });
        context.cron = cron;
        return cron;
      };

      const before = start();
      const { id } = await before.add({
        name: "Report",
        enabled: true,
        sessionTarget: "isolated",
        wakeMode: "next-heartbeat",
        ...kinds[kind]!,
      });
      before.stop();
      await before.waitForIdle();
      const { ownerProfileId: _owner, ...current } = readRow(id);
      const snapshot = { profileId, scopes, deviceId: "removed-device" };
      const source = { version: 1, kind: "gateway", agentId: "main", sourceRunId: "old", snapshot };
      openOpenClawStateDatabase()
        .db.prepare("UPDATE cron_jobs SET job_json = ? WHERE job_id = ?")
        .run(
          JSON.stringify({
            ...current,
            ...(kind === "script"
              ? {
                  requiresOperatorSource: true,
                  payload: { ...(current.payload as object), kind: "operatorScript" },
                }
              : {}),
            ...(kind === "stream" ? { streamOperatorSource: snapshot } : {}),
            operatorSource: { source, executionRevision: "old" },
          }),
          id,
        );

      const after = start();
      try {
        await after.run(id, "force");
        expect(after.getJob(id)?.state).toMatchObject({ lastRunStatus: "ok" });
        expect(runs.length).toBeGreaterThan(0);
        for (const run of runs) {
          expect(run).toEqual({ owner, scopes });
        }
        await after.update(
          id,
          { name: "Renamed report" },
          { saver: { profileId, ...(owner ? {} : { scopeLimit: scopes }) } },
        );
      } finally {
        after.stop();
        await after.waitForIdle();
      }
      expect(getActiveCronJobCount()).toBe(0);
      const saved = readRow(id);
      expect(saved).toMatchObject({ name: "Renamed report", ownerProfileId: profileId });
      expect(saved.scopeLimit).toEqual(owner ? undefined : scopes);
      expect(JSON.stringify(saved)).not.toMatch(/operatorSource|OperatorSource|removed-device/u);
    },
  );
});
