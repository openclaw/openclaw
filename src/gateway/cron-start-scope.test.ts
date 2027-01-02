import { expect, it, onTestFinished } from "vitest";
import { assertRunModelAllowed } from "../agents/admitted-run-context.js";
import { createOperationalRunInstanceRef } from "../agents/operational-run-instance.js";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../config/config.js";
import type { GatewayOperatorRoleDefinition } from "../config/types.gateway.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { admitScheduledOccurrence } from "../cron/execution-context-admission.js";
import { readSignedInRequester } from "../cron/execution-context-registry.js";
import { RUN_KEY, scheduledTestJob } from "../cron/execution-context-run.test-support.js";
import { CronService } from "../cron/service.js";
import { createNoopLogger } from "../cron/service.test-harness.js";
import type { CronStoredJob } from "../cron/types.js";
import { resolveOperatorScopedToolDenylist } from "../security/dangerous-tools.js";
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
  ["writer", "a", ["runs", "runs", "runs", "runs"]],
  ["scheduler", "a", ["runs", "refused", "refused", "refused"]],
  ["reader", "a", ["refused", "refused", "refused", "refused"]],
  ["scheduler", "no", ["runs", "runs", "runs", "runs"]],
  ["reader", "no", ["refused", "refused", "refused", "refused"]],
] as const)(
  "starts what an owner with the %s role and %s saved sign-in may run",
  async (name, signIn, expected) => {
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
      const accessSource = signIn === "a" ? { kind: "gateway" as const } : undefined;
      const mintRun = async (job: CronStoredJob) => {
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
          return minted.result;
        } finally {
          occurrence.release();
        }
      };
      const startTurn = async (job: CronStoredJob) => {
        const result = await mintRun(job);
        return result.status === "ready" ? "runs" : outcome(JSON.stringify(result));
      };
      const results: string[] = [];
      for (const definition of Object.values(JOBS)) {
        const job = scheduledTestJob({ ...definition, ownerProfileId: owner.id, accessSource });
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
        if (accessSource && job.schedule.kind !== "every") {
          const watcher = await admitCronHostRun({ job, context }).then(() => "runs", outcome);
          expect(watcher).toBe(results.at(-1));
        }
      }
      expect(results).toEqual(expected);
      if (name === "writer") {
        const script = (ownerScript?: true) =>
          scheduledTestJob({
            schedule: { kind: "every", everyMs: 60_000 },
            payload: { kind: "script", script: "return 1", toolsAllow: ["*"] },
            ownerProfileId: owner.id,
            accessSource: { kind: "gateway", ownerScript },
          });
        expect((await mintRun(script())).status).toBe("ready");
        expect((await mintRun(script(true))).status).toBe("fail");
      }
    });
  },
);

it.each([
  ["signed in", { kind: "gateway" }, true],
  ["saved without a sign-in", { kind: "gateway", unsigned: true }, false],
  ["older, without a sign-in", undefined, false],
] as const)(
  "uses the owner's role for models, publishing and projects: %s",
  async (_name, accessSource, signedIn) => {
    onTestFinished(clearRuntimeConfigSnapshot);
    const options = { scenario: "minimal", prepareProfileCatalog: true } as const;
    await withOpenClawTestState(options, async () => {
      const cfg: OpenClawConfig = {
        gateway: {
          roles: {
            default: "writer",
            definitions: {
              writer: {
                ...role(["operator.write", "operator.cron"]),
                modelPolicy: { allow: ["openai/allowed"] },
              },
            },
          },
        },
      };
      setRuntimeConfigSnapshot(cfg);
      const owner = await ensureCanonicalUserProfileForEmail("model-limit@example.test");
      const job = scheduledTestJob({
        schedule: { kind: "every", everyMs: 60_000 },
        payload: agentTurn,
        ownerProfileId: owner.id,
        accessSource,
      });
      const occurrence = await admitScheduledOccurrence({
        cfg,
        job,
        agentId: "main",
        trigger: "cron",
      });
      const minted = await occurrence.mint({
        cfg,
        agentId: "main",
        runId: "run-1",
        runSessionKey: RUN_KEY,
        toolsAllow: ["*"],
      });
      try {
        expect(minted.result.status).toBe("ready");
        const operationalRunInstance = createOperationalRunInstanceRef("run-1");
        minted.bind(operationalRunInstance, () => {});
        const run = { operationalRunInstance };
        const requester = readSignedInRequester(run);
        expect(requester?.requesterAccess?.profileId).toBe(signedIn ? owner.id : undefined);
        expect(resolveOperatorScopedToolDenylist(false, requester?.requesterCeiling)).toEqual(
          signedIn ? [] : ["session_project"],
        );
        const admission = { admittedRunContext: run } as Parameters<
          typeof assertRunModelAllowed
        >[0];
        const use = (model: string) => () =>
          assertRunModelAllowed(admission, { provider: "openai", model });
        expect(use("allowed")).not.toThrow();
        if (signedIn) {
          expect(use("other")).toThrow("Your operator role cannot use this model");
        } else {
          expect(use("other")).not.toThrow();
        }
      } finally {
        minted.release();
        occurrence.release();
      }
    });
  },
);
