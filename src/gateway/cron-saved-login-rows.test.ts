import path from "node:path";
import { expect, it, vi } from "vitest";
import {
  bindCronManagementGrant,
  runWithCronCreatorAuthorityCapability,
} from "../agents/cron-creator-authority-context.js";
import { withGatewayToolCallerIdentity } from "../agents/tools/gateway-caller-context.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { getActiveCronJobCount } from "../cron/active-jobs.js";
import { cronJobReadView } from "../cron/job-read-view.js";
import { CronService } from "../cron/service.js";
import type { CronJobCreate, CronStoredJob } from "../cron/types.js";
import {
  claimAgentRunDelegatedAuthority,
  releaseAgentRunDelegatedAuthority,
} from "../infra/agent-run-registry.js";
import { openOpenClawStateDatabase } from "../state/openclaw-state-db.js";
import { ensureCanonicalUserProfileForEmail } from "../state/user-profile-writes.js";
import { createTestGatewayScheduler } from "../test-utils/gateway-scheduler-clock.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import {
  createCronCreatorAuthorityRunScope,
  revokeCronCreatorAuthorityRunScope,
} from "./cron-creator-authority-grant.js";
import { admitCronHostRun } from "./cron-owner-admission.js";
import { cronHandlers } from "./server-methods/cron.js";
import { createCronCallerClient } from "./server-methods/cron.validation.test-support.js";
import { createContext } from "./server-plugin-in-process-dispatch.test-support.js";
import { gatewayConnect, gatewayProfile } from "./server/client-fixtures.test-support.js";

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

function createHarness(stateDir: string, config: OpenClawConfig = {}) {
  const context = createContext([], () => config);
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
  return { context, runs, start };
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
      const { runs, start } = createHarness(stateDir);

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

const operatorSource = {
  source: {
    version: 1,
    kind: "gateway",
    agentId: "main",
    sourceRunId: "old",
    snapshot: {
      scopes: ["operator.admin"],
      localOperator: true,
      sourceIngress: "internal",
      deviceId: "removed-device",
    },
  },
  executionRevision: "old",
};
const chat = "agent:main:telegram:direct:100";
const accountPolicy = {
  version: 1,
  mode: "account",
  ownerSessionKey: chat,
  ownerAccountId: "default",
};
const unknownOrigin = {
  version: 1,
  source: "final-executable-surface",
  callerOrigin: { kind: "unknown" },
};

async function updateFromTelegram(
  context: ReturnType<typeof createContext>,
  params: {
    profileId: string;
    accountId: string;
    id: string;
    patch: { payload: { kind: "agentTurn"; message?: string; toolsAllow?: string[] } };
  },
) {
  const client = createCronCallerClient("main", params.accountId, chat);
  client.authenticatedUserProfile = gatewayProfile(params.profileId);
  const identity = client.internal!.agentRuntimeIdentity!;
  identity.turnSourceChannel = "telegram";
  context.validateAgentRuntimeApprovalAuthority = () => true;
  const authority = claimAgentRunDelegatedAuthority(identity.operationalRunInstance);
  identity.delegatedAuthority = { kind: "local", ...authority };
  const scope = createCronCreatorAuthorityRunScope(
    identity.operationalRunInstance.runId,
    { kind: "external", channel: "telegram" },
    { source: "channel-owner" },
  );
  const respond = vi.fn();
  try {
    await runWithCronCreatorAuthorityCapability(scope, () =>
      withGatewayToolCallerIdentity({ ...identity, approvalAuthority: authority }, async () => {
        identity.cronManagementGrant = bindCronManagementGrant(scope.runId)!.mint("cron.update");
        const { id, patch } = params;
        await cronHandlers["cron.update"]!({
          req: { type: "req", id: "edit", method: "cron.update", params: { id, patch } },
          params: { id, patch },
          respond,
          context,
          client,
          isWebchatConnect: () => false,
        });
      }),
    );
  } finally {
    revokeCronCreatorAuthorityRunScope(scope);
    releaseAgentRunDelegatedAuthority(authority);
  }
  return respond;
}

it.each([
  { policy: "account", scheduledToolPolicy: accountPolicy, toolsAllowProvenance: unknownOrigin },
  {
    policy: "trusted",
    scheduledToolPolicy: { version: 1, mode: "trusted" },
    toolsAllowProvenance: unknownOrigin,
  },
  { policy: "missing", toolsAllowProvenance: unknownOrigin },
  { policy: "account without provenance", scheduledToolPolicy: accountPolicy },
])(
  "keeps a local operator's old agent job working across an edit from Telegram: $policy policy",
  async ({ policy: _policy, ...tools }) => {
    await withOpenClawTestState(
      { scenario: "minimal", prepareProfileCatalog: true },
      async ({ stateDir }) => {
        const { id: profileId } = await ensureCanonicalUserProfileForEmail("local@example.test");
        const { id: telegramProfileId } =
          await ensureCanonicalUserProfileForEmail("telegram@example.test");
        const config: OpenClawConfig = { commands: { ownerAllowFrom: ["telegram:100"] } };
        const { context, runs, start } = createHarness(stateDir, config);
        const restart = async (previous: CronService) => {
          previous.stop();
          await previous.waitForIdle();
          return start();
        };
        const before = start();
        const { id } = await before.add({
          name: "Report",
          enabled: true,
          schedule: hourly,
          sessionTarget: "isolated",
          wakeMode: "next-heartbeat",
          owner: { agentId: "main", sessionKey: chat, accountId: "default" },
          payload: { ...turn, toolsAllow: ["read", "exec"] },
        });
        before.stop();
        await before.waitForIdle();
        const {
          ownerProfileId: _owner,
          createdActor: _actor,
          scheduledToolPolicy: _policyRow,
          toolsAllowProvenance: _provenance,
          ...row
        } = readRow(id);
        const { source } = operatorSource;
        openOpenClawStateDatabase()
          .db.prepare("UPDATE cron_jobs SET job_json = ? WHERE job_id = ?")
          .run(
            JSON.stringify({
              ...row,
              ...tools,
              operatorSource: {
                ...operatorSource,
                source: { ...source, snapshot: { ...source.snapshot, profileId } },
              },
            }),
            id,
          );
        const runOnce = async (cron: CronService) => {
          await cron.run(id, "force");
          const job = cron.getJob(id) as CronStoredJob;
          expect(job).toMatchObject({
            enabled: true,
            ownerProfileId: profileId,
            state: { lastRunStatus: "ok" },
          });
          expect(job.scopeLimit).toBeUndefined();
          expect(runs.splice(0)).toEqual([{ owner: true, scopes: ["operator.admin"] }]);
          const { payload, scheduledToolPolicy, toolsAllowProvenance } = job;
          return { payload, scheduledToolPolicy, toolsAllowProvenance };
        };

        let cron = start();
        try {
          expect(await runOnce(cron)).toEqual({
            payload: row.payload,
            scheduledToolPolicy: tools.scheduledToolPolicy,
            toolsAllowProvenance: tools.toolsAllowProvenance,
          });

          const editFromTelegram = (editorProfileId: string) =>
            updateFromTelegram(context, {
              profileId: editorProfileId,
              accountId: "default",
              id,
              patch: { payload: { kind: "agentTurn", message: "Write a shorter report" } },
            });
          const refused = await editFromTelegram(telegramProfileId);
          expect(refused.mock.calls[0]?.[0]).toBe(false);
          expect(refused.mock.calls[0]?.[2]).toMatchObject({
            message: expect.stringContaining("take ownership of it on the Automations page first"),
          });
          expect((cron.getJob(id) as CronStoredJob).payload).toEqual(row.payload);

          const respond = await editFromTelegram(profileId);
          expect(respond.mock.calls[0]?.[2]).toBeUndefined();
          expect(respond.mock.calls[0]?.[0]).toBe(true);

          const edited = await runOnce(cron);
          expect(edited.payload).toMatchObject({
            message: "Write a shorter report",
            toolsAllow: ["read", "exec"],
          });
          cron = await restart(cron);
          expect(await runOnce(cron)).toEqual(edited);
        } finally {
          cron.stop();
          await cron.waitForIdle();
        }
        expect(JSON.stringify(readRow(id))).not.toMatch(/operatorSource|removed-device/u);
      },
    );
  },
);

it("keeps a chat owner's old command stream running as its sender", async () => {
  await withOpenClawTestState(
    { scenario: "minimal", prepareProfileCatalog: true },
    async ({ stateDir }) => {
      const config: OpenClawConfig = { commands: { ownerAllowFrom: ["telegram:100"] } };
      const { context, runs, start } = createHarness(stateDir, config);
      const before = start();
      const { id } = await before.add({
        name: "Watch the report",
        enabled: true,
        schedule: { kind: "stream", command: ["true"] },
        sessionTarget: "isolated",
        wakeMode: "next-heartbeat",
        payload: { kind: "command", argv: ["true"] },
      });
      before.stop();
      await before.waitForIdle();
      const {
        ownerProfileId: _owner,
        createdActor: _actor,
        toolsAllowProvenance: _provenance,
        ...row
      } = readRow(id);
      openOpenClawStateDatabase()
        .db.prepare("UPDATE cron_jobs SET job_json = ? WHERE job_id = ?")
        .run(
          JSON.stringify({
            ...row,
            streamOperatorSource: {
              kind: "channel-owner",
              sender: { channelId: "telegram", accountId: "default", senderId: "100" },
            },
          }),
          id,
        );

      const after = start();
      try {
        await after.run(id, "force");
        const job = after.getJob(id) as CronStoredJob;
        expect(job).toMatchObject({ enabled: true, state: { lastRunStatus: "ok" } });
        expect(runs).toEqual([{ owner: true, scopes: expect.arrayContaining(["operator.write"]) }]);
        config.commands = { ownerAllowFrom: ["telegram:200"] };
        await expect(admitCronHostRun({ job, context })).rejects.toThrow();
      } finally {
        after.stop();
        await after.waitForIdle();
      }
    },
  );
});

it("stores a guest's old job as switched off and leaves the others alone", async () => {
  await withOpenClawTestState(
    { scenario: "minimal", prepareProfileCatalog: true },
    async ({ stateDir }) => {
      const { id: profileId } = await ensureCanonicalUserProfileForEmail("owner@example.test");
      const { start } = createHarness(stateDir);
      const open = async (work: (cron: CronService) => Promise<unknown>) => {
        const cron = start();
        try {
          await work(cron);
        } finally {
          cron.stop();
          await cron.waitForIdle();
        }
      };
      const ids: string[] = [];
      await open(async (cron) => {
        for (const name of ["Member", "Guest", "Unreadable"]) {
          const { id } = await cron.add({
            name,
            enabled: true,
            schedule: hourly,
            sessionTarget: "isolated",
            wakeMode: "next-heartbeat",
            payload: turn,
          });
          ids.push(id);
        }
      });
      const [member, guest, unreadable] = ids as [string, string, string];
      const { db } = openOpenClawStateDatabase();
      const write = db.prepare("UPDATE cron_jobs SET job_json = ? WHERE job_id = ?");
      const login = (snapshot: object) => ({
        ...operatorSource,
        source: { ...operatorSource.source, snapshot: { profileId, ...snapshot } },
      });
      write.run(
        JSON.stringify({
          ...readRow(member),
          operatorSource: login({ scopes: ["operator.read"] }),
        }),
        member,
      );
      write.run(
        JSON.stringify({
          ...readRow(guest),
          operatorSource: login({ participationCeiling: { profileId } }),
        }),
        guest,
      );
      write.run("{unreadable", unreadable);
      const readRows = () => db.prepare("SELECT * FROM cron_jobs ORDER BY job_id").all();

      await open((cron) => cron.list({ includeDisabled: true }));
      const converted = readRows();
      expect(readRow(member)).toHaveProperty("operatorSource");
      expect(readRow(guest)).toMatchObject({ enabled: false });
      expect(converted.find((row) => row.job_id === guest)).toMatchObject({
        enabled: 0,
        state_json: expect.stringContaining("created by a guest"),
      });
      expect(converted.find((row) => row.job_id === unreadable)?.job_json).toBe("{unreadable");
      expect(readRow(guest)).not.toHaveProperty("operatorSource");

      await open((cron) => cron.list({ includeDisabled: true }));
      expect(readRows()).toEqual(converted);
    },
  );
});

it("lets a Telegram creator reauthorize an automation after an operator's edit", async () => {
  await withOpenClawTestState(
    { scenario: "minimal", prepareProfileCatalog: true },
    async ({ stateDir }) => {
      const { id: profileId } = await ensureCanonicalUserProfileForEmail("owner@example.test");
      const config: OpenClawConfig = { commands: { ownerAllowFrom: ["telegram:100"] } };
      const { context, runs, start } = createHarness(stateDir, config);
      const toolsAllow = ["read", "exec"];
      const before = start();
      const { id } = await before.add({
        name: "Report",
        agentId: "main",
        enabled: true,
        schedule: hourly,
        sessionTarget: "isolated",
        wakeMode: "next-heartbeat",
        owner: { agentId: "main", sessionKey: chat, accountId: "work" },
        payload: { ...turn, toolsAllow },
      });
      before.stop();
      await before.waitForIdle();
      const row = readRow(id);
      const { source } = operatorSource;
      openOpenClawStateDatabase()
        .db.prepare("UPDATE cron_jobs SET job_json = ? WHERE job_id = ?")
        .run(
          JSON.stringify({
            ...row,
            ownerProfileId: profileId,
            scheduledToolPolicy: { ...accountPolicy, ownerAccountId: "work" },
            toolsAllowProvenance: unknownOrigin,
            operatorSource: {
              ...operatorSource,
              source: { ...source, snapshot: { ...source.snapshot, profileId } },
            },
          }),
          id,
        );
      const cron = start();
      try {
        await cron.update(
          id,
          { payload: { kind: "agentTurn", message: "Edited by an operator" } },
          { saver: { profileId } },
        );
        const edited = cron.getJob(id) as CronStoredJob;
        expect(cronJobReadView(edited).reauthorizationRequired).toBe(true);
        const respond = await updateFromTelegram(context, {
          profileId,
          accountId: "work",
          id,
          patch: { payload: { kind: "agentTurn", toolsAllow } },
        });
        expect(respond.mock.calls[0]?.[2]).toBeUndefined();
        const saved = cron.getJob(id) as CronStoredJob;
        expect(cronJobReadView(saved).reauthorizationRequired).toBe(false);
        expect(saved.payload).toEqual(edited.payload);
        expect(saved.schedule).toEqual(edited.schedule);
        expect(saved.owner).toEqual(edited.owner);
        await cron.run(id, "force");
        expect(cron.getJob(id)?.state).toMatchObject({ lastRunStatus: "ok" });
        expect(runs).toHaveLength(1);
      } finally {
        cron.stop();
        await cron.waitForIdle();
      }
    },
  );
});

it("leaves an old disabled job without a login or person off until an owner enables it", async () => {
  await withOpenClawTestState(
    { scenario: "minimal", prepareProfileCatalog: true },
    async ({ stateDir }) => {
      const { id: profileId } = await ensureCanonicalUserProfileForEmail("owner@example.test");
      const { context, runs, start } = createHarness(stateDir);
      const before = start();
      const { id } = await before.add({
        name: "Report",
        enabled: false,
        schedule: hourly,
        sessionTarget: "isolated",
        wakeMode: "next-heartbeat",
        payload: turn,
      });
      before.stop();
      await before.waitForIdle();
      const row = readRow(id);
      expect(row).not.toHaveProperty("ownerProfileId");
      expect(row).not.toHaveProperty("createdActor");

      const cron = start();
      try {
        const loaded = await cron.readJob(id);
        expect(loaded?.enabled).toBe(false);
        expect(loaded?.state.lastError).toBeUndefined();
        expect(loaded?.state.lastRunStatus).toBeUndefined();

        const params = {
          id,
          patch: { enabled: true, payload: { kind: "agentTurn", message: "Write it again" } },
        };
        const respond = vi.fn();
        await cronHandlers["cron.update"]!({
          req: { type: "req", id: "edit", method: "cron.update", params },
          params,
          respond,
          context,
          client: {
            connect: gatewayConnect(["operator.admin"]),
            authenticatedUserProfile: gatewayProfile(profileId),
          },
          isWebchatConnect: () => false,
        });
        expect(respond.mock.calls[0]?.[2]).toBeUndefined();
        expect(respond.mock.calls[0]?.[0]).toBe(true);
        await cron.run(id, "force");
        expect(cron.getJob(id)).toMatchObject({
          enabled: true,
          payload: { message: "Write it again" },
          state: { lastRunStatus: "ok" },
        });
        expect(cron.getJob(id)).not.toHaveProperty("ownerProfileId");
        expect(runs).toEqual([{ owner: undefined, scopes: undefined }]);
      } finally {
        cron.stop();
        await cron.waitForIdle();
      }
    },
  );
});
