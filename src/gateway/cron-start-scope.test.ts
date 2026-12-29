import { expect, it, onTestFinished } from "vitest";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../config/config.js";
import type { GatewayOperatorRoleDefinition } from "../config/types.gateway.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { admitScheduledOccurrence } from "../cron/execution-context-admission.js";
import { RUN_KEY, scheduledTestJob } from "../cron/execution-context-run.test-support.js";
import { CronService } from "../cron/service.js";
import { createNoopLogger } from "../cron/service.test-harness.js";
import type { CronStoredJob } from "../cron/types.js";
import {
  ensureCanonicalUserProfileForEmail,
  setCanonicalUserProfileRole,
} from "../state/user-profile-writes.js";
import { createTestGatewayScheduler } from "../test-utils/gateway-scheduler-clock.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { runCronHostCommand } from "./cron-host-process.js";
import { admitCronHostRun } from "./cron-owner-admission.js";
import { createContext } from "./server-plugin-in-process-dispatch.test-support.js";

const watched = [process.execPath, "--version"];
const agentTurn = { kind: "agentTurn", message: "work" } as const;
const JOBS = {
  "agent turn on a time schedule": {
    schedule: { kind: "every", everyMs: 60_000 },
    payload: agentTurn,
  },
  "command on a time schedule": {
    schedule: { kind: "every", everyMs: 60_000 },
    payload: { kind: "command", argv: watched },
  },
  "agent turn on on-exit": {
    schedule: { kind: "on-exit", command: process.execPath },
    payload: agentTurn,
  },
  "agent turn on stream": { schedule: { kind: "stream", command: watched }, payload: agentTurn },
} satisfies Record<string, Pick<CronStoredJob, "schedule" | "payload">>;

const role = (scopes: GatewayOperatorRoleDefinition["scopes"]) => ({
  scopes,
  agents: "*" as const,
  sessions: { others: "none" as const },
});

it.each([
  ["writer", ["runs", "runs", "runs", "runs"]],
  ["scheduler", ["runs", "refused", "refused", "refused"]],
  ["reader", ["refused", "refused", "refused", "refused"]],
] as const)("starts only what an owner with the %s role may run", async (name, expected) => {
  onTestFinished(clearRuntimeConfigSnapshot);
  const options = { scenario: "minimal", prepareProfileCatalog: true } as const;
  await withOpenClawTestState(options, async (state) => {
    const email = "start-scope@example.test";
    const cfg: OpenClawConfig = {
      gateway: {
        auth: {
          mode: "trusted-proxy",
          trustedProxy: { userHeader: "x-fixture-user", allowUsers: [email] },
        },
        roles: {
          default: "reader",
          definitions: {
            writer: role(["operator.write"]),
            scheduler: role(["operator.sessions.write", "operator.cron"]),
            reader: role(["operator.read"]),
          },
        },
      },
    };
    setRuntimeConfigSnapshot(cfg);
    const owner = await ensureCanonicalUserProfileForEmail(email);
    await setCanonicalUserProfileRole(owner.id, name);
    const context = createContext([], () => cfg);
    context.cron = new CronService({
      storePath: state.path("cron", "jobs.json"),
      scheduler: createTestGatewayScheduler(),
      cronEnabled: false,
      defaultAgentId: "main",
      log: createNoopLogger(),
      enqueueSystemEvent() {},
      runIsolatedAgentJob: async () => ({ status: "ok" }),
    });
    const outcome = (error: unknown) => {
      expect(String(error)).toContain("Your role on this Gateway does not allow it");
      return "refused";
    };
    const startTurn = async (job: CronStoredJob) => {
      const occurrence = await admitScheduledOccurrence({
        cfg,
        job,
        agentId: "main",
        trigger: "cron",
      });
      try {
        const minted = await occurrence.mint({
          cfg,
          agentId: "main",
          runId: "run-1",
          runSessionKey: RUN_KEY,
          toolsAllow: ["*"],
        });
        minted.release();
        return minted.result.status === "ready" ? "runs" : outcome(JSON.stringify(minted.result));
      } finally {
        occurrence.release();
      }
    };
    const results: string[] = [];
    for (const definition of Object.values(JOBS)) {
      const job = scheduledTestJob({ ...definition, ownerProfileId: owner.id });
      if (job.payload.kind === "command") {
        results.push(
          await runCronHostCommand({ job, deliveryAttemptFence: null }, () => context).then(
            () => "runs",
            outcome,
          ),
        );
        continue;
      }
      results.push(await startTurn(job));
      if (job.schedule.kind !== "every") {
        const watcher = await admitCronHostRun({ job, context }).then(() => "runs", outcome);
        expect(watcher).toBe(results.at(-1));
      }
    }
    expect(results).toEqual(expected);
    const unrecorded = scheduledTestJob({
      ...JOBS["agent turn on a time schedule"],
      ownerProfileId: owner.id,
      scopeLimit: [],
    });
    for (const config of [cfg, {}]) {
      setRuntimeConfigSnapshot(config);
      const occurrence = await admitScheduledOccurrence({
        cfg: config,
        job: unrecorded,
        agentId: "main",
        trigger: "cron",
      });
      const minted = await occurrence.mint({
        cfg: config,
        agentId: "main",
        runId: "run-2",
        runSessionKey: RUN_KEY,
        toolsAllow: ["*"],
      });
      minted.release();
      occurrence.release();
      expect(JSON.stringify(minted.result)).toContain(
        "Change its instructions or tools from your own chat or on the Automations page",
      );
    }
  });
});
