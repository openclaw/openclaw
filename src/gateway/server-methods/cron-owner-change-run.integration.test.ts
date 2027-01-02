import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, expect, it, vi } from "vitest";
import { jsonResult } from "../../agents/tools/common.js";
import { getGatewayToolCallerIdentity } from "../../agents/tools/gateway-caller-context.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { admitScheduledOccurrence } from "../../cron/execution-context-admission.js";
import { readSignedInRequester } from "../../cron/execution-context-registry.js";
import { CronService } from "../../cron/service.js";
import { createNoopLogger } from "../../cron/service.test-harness.js";
import { loadCronJobsStore, saveCronJobsStore } from "../../cron/store.js";
import { createCronScriptRuntime } from "../../cron/trigger-script.js";
import type { CronStoredJob } from "../../cron/types.js";
import {
  bindLegacyPluginSdkResourceHost,
  LegacyPluginSdkResourceHost,
} from "../../plugins/legacy-sdk-resource-host.js";
import { runOpenClawStateWriteTransaction } from "../../state/openclaw-state-db.js";
import {
  prepareUserProfileCatalog,
  publishUserProfilesChange,
} from "../../state/user-profile-list.js";
import { ensureProfileForEmail } from "../../state/user-profiles.js";
import { createTestGatewayScheduler } from "../../test-utils/gateway-scheduler-clock.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { captureGatewayAuthPolicy } from "../auth-policy.js";
import { assertCronOwnerSignIn } from "../cron-owner-admission.js";
import { captureGatewayDeviceRevocation } from "../device-revocation.js";
import { operatorRefusalText } from "../operator-refusal.js";
import { dispatchGatewayRequestInProcess } from "../server-in-process-dispatch.js";
import { createContext } from "../server-plugin-in-process-dispatch.test-support.js";
import { gatewayConnect, gatewayProfile } from "../server/client-fixtures.test-support.js";
import type { GatewayClient } from "./types.js";

afterEach(clearRuntimeConfigSnapshot);

const script = { kind: "script", script: "await probe({}); return {};", toolsAllow: ["probe"] };
const command = { kind: "command", argv: ["true"] };
const condition = { script: "await probe({}); return { fire: false };" };

async function withOwners(
  run: (fixture: {
    nextOwner: string;
    endNextSignIn: () => void;
    probe: ReturnType<typeof vi.fn>;
    runCommand: ReturnType<typeof vi.fn>;
    add: (definition: object) => Promise<string>;
    update: (person: "first" | "next", id: string, patch: object) => Promise<unknown>;
    runNow: (person: "first" | "next", id: string) => Promise<string | undefined>;
    readJob: (id: string) => ReturnType<CronService["readJob"]>;
    rewrite: (id: string, edit: (job: CronStoredJob) => void) => Promise<void>;
  }) => Promise<void>,
) {
  await withOpenClawTestState({ scenario: "minimal" }, async ({ stateDir }) => {
    const emails = { first: "first@example.test", next: "next@example.test" };
    const trustedProxy = { userHeader: "x-user", allowUsers: Object.values(emails) };
    const config: OpenClawConfig = {
      agents: { defaults: { workspace: path.join(stateDir, "workspace") } },
      gateway: {
        auth: {
          mode: "trusted-proxy",
          identityScopes: {
            [emails.first]: ["operator.admin"],
            [emails.next]: ["operator.admin"],
          },
          trustedProxy,
        },
      },
    };
    setRuntimeConfigSnapshot(config);
    const context = createContext([], () => config);
    const resolveGatewayContext = () => context;
    context.resolveGatewayContext = resolveGatewayContext;
    const scheduler = createTestGatewayScheduler();
    const resourceHost = new LegacyPluginSdkResourceHost();
    resourceHost.bindScheduler(scheduler);
    bindLegacyPluginSdkResourceHost(resolveGatewayContext, resourceHost);
    const connect = (email: string) =>
      ({
        connId: `${email}:${stateDir}`,
        connect: gatewayConnect(["operator.admin"]),
        authenticatedUserId: email,
        authenticatedUserProfile: gatewayProfile(ensureProfileForEmail(email).id),
        authPolicy: captureGatewayAuthPolicy(config, {
          role: "operator",
          authMethod: "trusted-proxy",
          verifiedIdentity: email,
        }),
        internal: {
          authenticatedOperator: true,
          authenticatedControlUi: true,
          controlUiAdmin: true,
          operatorAccessAuthority: null,
        },
      }) satisfies GatewayClient;
    const people = { first: connect(emails.first), next: connect(emails.next) };
    const probe = vi.fn();
    const runCommand = vi.fn(async () => ({ status: "ok" as const }));
    const runtime = createCronScriptRuntime({
      config,
      resolveGatewayContext,
      prepareRuntime: async () => ({
        context: { config, agentId: "main", sessionKey: "agent:main:cron:owner-change" },
        scheduledToolPolicy: undefined,
        createTools: async () => [
          {
            name: "probe",
            label: "Probe",
            description: "Record the run",
            parameters: { type: "object", properties: {} },
            execute: async () => {
              probe(readSignedInRequester(getGatewayToolCallerIdentity())?.requesterProfileId);
              return jsonResult({ recorded: true });
            },
          },
        ],
      }),
    });
    const storePath = path.join(stateDir, "cron", "jobs.json");
    const start = () =>
      new CronService({
        storePath,
        scheduler,
        cronEnabled: false,
        defaultAgentId: "main",
        log: createNoopLogger(),
        enqueueSystemEvent: () => {},
        runIsolatedAgentJob: async () => ({ status: "ok" }),
        runCommandJob: runCommand,
        evaluateCronTrigger: runtime.evaluateTrigger,
        admitScheduledOccurrence: async ({ job }) => {
          await assertCronOwnerSignIn(job, context);
          return admitScheduledOccurrence({ cfg: config, job, agentId: "main", trigger: "cron" });
        },
        runScriptJob: async (input) => {
          const result = await runtime.executePayload(input);
          return result.kind === "completed"
            ? { status: "ok" }
            : { status: "error", error: result.error };
        },
      });
    let cron = start();
    context.cron = cron;
    const rpc = async <T>(person: "first" | "next", method: string, params: unknown) => {
      const capture = captureGatewayDeviceRevocation(context, { role: "operator" }, () => true);
      try {
        return await dispatchGatewayRequestInProcess<T>(method, params, {
          client: people[person],
          context,
          hasCurrentClientAuthority: capture.isCurrent,
        });
      } finally {
        capture.release();
      }
    };
    const profiles = await prepareUserProfileCatalog();
    try {
      await run({
        nextOwner: people.next.authenticatedUserProfile.profileId,
        endNextSignIn: () => {
          trustedProxy.allowUsers = [emails.first];
        },
        probe,
        runCommand,
        add: async (definition) =>
          (
            await rpc<{ id: string }>("first", "cron.add", {
              name: "Owner change",
              agentId: "main",
              enabled: true,
              schedule: { kind: "every", everyMs: 3_600_000 },
              sessionTarget: "isolated",
              wakeMode: "now",
              delivery: { mode: "none" },
              ...definition,
            })
          ).id,
        update: (person, id, patch) => rpc(person, "cron.update", { id, patch }),
        runNow: async (person, id) => {
          await expect(
            rpc(person, "cron.run", { id, mode: "force", waitTimeoutMs: 10_000 }),
          ).resolves.toMatchObject({ ok: true, enqueued: true });
          const state = (await cron.readJob(id))?.state;
          return state?.lastError ?? state?.lastRunStatus;
        },
        readJob: (id) => cron.readJob(id),
        rewrite: async (id, edit) => {
          cron.stop();
          const store = await loadCronJobsStore(storePath);
          edit(
            expectDefined(
              store.jobs.find((job) => job.id === id),
              "saved automation",
            ),
          );
          await saveCronJobsStore(storePath, store);
          cron = start();
          context.cron = cron;
        },
      });
    } finally {
      profiles.release();
      cron.stop();
      await scheduler.stop();
    }
  });
}

const ownerAdvice =
  "This automation is waiting for its new owner to accept it. The new owner can open it on the Automations page and turn it on, or an administrator can take it over there.";
const administratorAdvice =
  "This automation is waiting for its new owner. It runs a command, so an administrator must turn it on. They can take it over on the Automations page first.";

const waitingFor = (owner: string) => (job: CronStoredJob) => {
  job.enabled = false;
  job.ownerProfileId = owner;
  job.ownerTransferPending = true;
};

it.each([
  { name: "a script", definition: { payload: script }, advice: ownerAdvice },
  {
    name: "a command with a condition",
    definition: { payload: command, trigger: condition },
    advice: administratorAdvice,
  },
])("$name waits for the new owner before a manual run", async ({ definition, advice }) => {
  await withOwners(async ({ add, update, rewrite, runNow, readJob, nextOwner, probe }) => {
    const id = await add(definition);
    await rewrite(id, waitingFor(nextOwner));
    expect(await readJob(id)).toMatchObject({ ownerProfileId: nextOwner, enabled: false });

    for (const person of ["first", "next"] as const) {
      const outcome = await runNow(person, id);
      expect(probe).not.toHaveBeenCalled();
      expect(outcome).toBe(advice);
    }

    await update("next", id, { enabled: true });
    await runNow("first", id);
    expect(probe.mock.calls).toEqual([[nextOwner]]);

    await update("next", id, { enabled: false });
    await runNow("next", id);
    expect(probe).toHaveBeenCalledTimes(2);
  });
});

it.each([
  { name: "exit", schedule: { kind: "on-exit", command: "true" } },
  { name: "output", schedule: { kind: "stream", command: ["true"] } },
])("a script started by a command's $name asks for an administrator", async ({ schedule }) => {
  await withOwners(async ({ add, rewrite, runNow, nextOwner, probe }) => {
    const id = await add({ payload: script, schedule });
    await rewrite(id, waitingFor(nextOwner));
    expect(await runNow("first", id)).toBe(administratorAdvice);
    expect(probe).not.toHaveBeenCalled();
  });
});

it("a removed new owner is named before asking anyone to accept", async () => {
  await withOwners(async ({ add, rewrite, runNow, nextOwner, probe }) => {
    const id = await add({ payload: script });
    await rewrite(id, waitingFor(nextOwner));
    runOpenClawStateWriteTransaction(({ db }) => {
      db.prepare("DELETE FROM user_profiles WHERE id = ?").run(nextOwner);
      publishUserProfilesChange(db, nextOwner);
    });
    expect(await runNow("first", id)).toBe(
      operatorRefusalText("automation-owner-removed", "run this automation"),
    );
    expect(probe).not.toHaveBeenCalled();
  });
});

it("a new owner whose sign-in ended is named before asking them to accept", async () => {
  await withOwners(async ({ add, rewrite, runNow, nextOwner, endNextSignIn, probe }) => {
    const id = await add({ payload: script });
    await rewrite(id, waitingFor(nextOwner));
    endNextSignIn();
    expect(await runNow("first", id)).toBe(
      operatorRefusalText("requester-access-ended", "run this automation"),
    );
    expect(probe).not.toHaveBeenCalled();
  });
});

it("an administrator can take a waiting command back and turn it on", async () => {
  await withOwners(async ({ add, update, rewrite, runNow, readJob, nextOwner, probe }) => {
    const id = await add({ payload: command, trigger: condition });
    const firstOwner = (await readJob(id))?.ownerProfileId;
    await rewrite(id, waitingFor(nextOwner));
    await update("first", id, { ownerProfileId: firstOwner });
    await update("first", id, { enabled: true });
    await runNow("first", id);
    expect(probe.mock.calls).toEqual([[firstOwner]]);
  });
});

it("a script that is on keeps running after an earlier owner change", async () => {
  await withOwners(async ({ add, rewrite, runNow, nextOwner, probe }) => {
    const id = await add({ payload: script });
    await rewrite(id, (job) => {
      job.ownerProfileId = nextOwner;
      job.ownerTransferPending = true;
      delete job.accessSource;
    });
    expect(await runNow("next", id)).toBe("ok");
    expect(probe).toHaveBeenCalledOnce();
  });
});

it("a plain command keeps its manual run after an owner change", async () => {
  await withOwners(async ({ add, rewrite, runNow, nextOwner, runCommand }) => {
    const id = await add({ payload: command });
    await rewrite(id, waitingFor(nextOwner));
    expect(await runNow("first", id)).toBe("ok");
    expect(runCommand).toHaveBeenCalledOnce();
  });
});

const hostCommands = [
  { name: "a command", definition: { payload: command } },
  { name: "a command with a condition", definition: { payload: command, trigger: condition } },
  {
    name: "a watched command",
    definition: { payload: script, schedule: { kind: "on-exit", command: "true" } },
  },
  {
    name: "a stream",
    definition: { payload: script, schedule: { kind: "stream", command: ["true"] } },
  },
];

it.each(
  hostCommands.flatMap((entry) => [
    { ...entry, enabled: true },
    { ...entry, enabled: false },
  ]),
)("an administrator takes over $name (on: $enabled) and turns it on", async (entry) => {
  await withOwners(async ({ add, update, readJob, nextOwner }) => {
    const id = await add(entry.definition);
    if (!entry.enabled) {
      await update("first", id, { enabled: false });
    }
    await update("next", id, { ownerProfileId: nextOwner });
    const taken = await readJob(id);
    expect(taken).toMatchObject({ ownerProfileId: nextOwner, enabled: false });
    expect(taken?.ownerTransferPending).toBeUndefined();
    await update("next", id, { enabled: true });
    expect(await readJob(id)).toMatchObject({ ownerProfileId: nextOwner, enabled: true });
  });
});

it.each([true, false])("a script taken over keeps its setting (on: %s)", async (enabled) => {
  await withOwners(async ({ add, update, readJob, runNow, nextOwner, probe }) => {
    const id = await add({ payload: script, enabled });
    await update("next", id, { ownerProfileId: nextOwner });
    expect(await readJob(id)).toMatchObject({ ownerProfileId: nextOwner, enabled });
    await runNow("next", id);
    expect(probe.mock.calls).toEqual([[nextOwner]]);
  });
});

it.each([
  { failure: operatorRefusalText("requester-access-ended", "run this automation"), kept: false },
  { failure: operatorRefusalText("sign-in-ended", "run this automation"), kept: false },
  {
    failure: operatorRefusalText("automation-owner-unrecorded", "run this automation"),
    kept: false,
  },
  {
    failure:
      "This automation has no owner. An administrator can take it over on the Automations page, then turn it on.",
    kept: false,
  },
  { failure: "This automation did not run. Its conversation is unavailable.", kept: true },
  { failure: "Another worker must take it over.", kept: true },
  { failure: operatorRefusalText("channel-unverified", "run this automation"), kept: true },
])("a takeover keeps the last failure only if it still applies: $failure", async (entry) => {
  await withOwners(async ({ add, update, rewrite, readJob, nextOwner }) => {
    const id = await add({ payload: script });
    await rewrite(id, (job) => {
      job.state.lastError = entry.failure;
    });
    await update("next", id, { ownerProfileId: nextOwner });
    expect((await readJob(id))?.state.lastError).toBe(entry.kept ? entry.failure : undefined);
  });
});

it.each([true, false])(
  "nobody can hand an automation to someone else (on: %s)",
  async (enabled) => {
    await withOwners(async ({ add, update, readJob, nextOwner }) => {
      const id = await add({ payload: script, enabled });
      const before = await readJob(id);
      await expect(update("first", id, { ownerProfileId: nextOwner })).rejects.toThrow(
        "Automations can't be handed over any more. An administrator can take this one over on the Automations page.",
      );
      expect(await readJob(id)).toEqual(before);
    });
  },
);

it("a takeover keeps the lifetime of a one-time automation", async () => {
  await withOwners(async ({ add, update, readJob, nextOwner }) => {
    const id = await add({
      payload: script,
      schedule: { kind: "at", at: new Date(Date.now() + 86_400_000).toISOString() },
      lifetime: "lasting",
    });
    await update("next", id, { ownerProfileId: nextOwner });
    expect(await readJob(id)).toMatchObject({ ownerProfileId: nextOwner, lifetime: "lasting" });
  });
});

it.each([false, true])(
  "an administrator who changes the task becomes its owner (saved owner in the request: %s)",
  async (sent) => {
    await withOwners(async ({ add, update, readJob, runNow, nextOwner, probe }) => {
      const id = await add({ payload: script });
      const ownerProfileId = (await readJob(id))?.ownerProfileId;
      expect(ownerProfileId).not.toBe(nextOwner);
      await update("next", id, {
        payload: { ...script, script: "await probe({}); const edited = {}; return edited;" },
        ...(sent ? { ownerProfileId } : {}),
      });
      expect(await readJob(id)).toMatchObject({ ownerProfileId: nextOwner, enabled: true });
      expect(await runNow("next", id)).toBe("ok");
      expect(probe.mock.calls).toEqual([[nextOwner]]);
    });
  },
);
