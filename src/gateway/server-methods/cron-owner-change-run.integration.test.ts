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
  definition: object,
  run: (fixture: {
    nextOwner: string;
    endNextSignIn: () => void;
    probe: ReturnType<typeof vi.fn>;
    runCommand: ReturnType<typeof vi.fn>;
    disableAndTransfer: () => Promise<void>;
    update: (person: "first" | "next", patch: object) => Promise<unknown>;
    runNow: (person: "first" | "next") => Promise<string | undefined>;
    readJob: () => ReturnType<CronService["readJob"]>;
    rewrite: (
      edit: (job: Awaited<ReturnType<typeof loadCronJobsStore>>["jobs"][number]) => void,
    ) => Promise<void>;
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
        connId: email,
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
      const nextOwner = people.next.authenticatedUserProfile.profileId;
      const { id } = await rpc<{ id: string }>("first", "cron.add", {
        name: "Owner change",
        agentId: "main",
        enabled: true,
        schedule: { kind: "every", everyMs: 3_600_000 },
        sessionTarget: "isolated",
        wakeMode: "now",
        delivery: { mode: "none" },
        ...definition,
      });
      const update = (person: "first" | "next", patch: object) =>
        rpc(person, "cron.update", { id, patch });
      await run({
        nextOwner,
        endNextSignIn: () => {
          trustedProxy.allowUsers = [emails.first];
        },
        probe,
        runCommand,
        update,
        disableAndTransfer: async () => {
          await update("first", { enabled: false });
          await update("first", { ownerProfileId: nextOwner });
        },
        runNow: async (person) => {
          await expect(
            rpc(person, "cron.run", { id, mode: "force", waitTimeoutMs: 10_000 }),
          ).resolves.toMatchObject({ ok: true, enqueued: true });
          const state = (await cron.readJob(id))?.state;
          return state?.lastError ?? state?.lastRunStatus;
        },
        readJob: () => cron.readJob(id),
        rewrite: async (edit) => {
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
  "This automation is waiting for its new owner to accept it. The new owner can open it on the Automations page and turn it on.";
const administratorAdvice =
  "This automation is waiting for its new owner. It runs a command, so an administrator must turn it on in Automations, after choosing themselves as Owner under Edit > Advanced if needed.";

it.each([
  { name: "a script", definition: { payload: script }, advice: ownerAdvice },
  {
    name: "a command with a condition",
    definition: { payload: command, trigger: condition },
    advice: administratorAdvice,
  },
])("$name waits for the new owner before a manual run", async ({ definition, advice }) => {
  await withOwners(definition, async (job) => {
    await job.disableAndTransfer();
    expect(await job.readJob()).toMatchObject({ ownerProfileId: job.nextOwner, enabled: false });

    for (const person of ["first", "next"] as const) {
      const outcome = await job.runNow(person);
      expect(job.probe).not.toHaveBeenCalled();
      expect(outcome).toBe(advice);
    }

    await job.update("next", { enabled: true });
    await job.runNow("first");
    expect(job.probe.mock.calls).toEqual([[job.nextOwner]]);

    await job.update("next", { enabled: false });
    await job.runNow("next");
    expect(job.probe).toHaveBeenCalledTimes(2);
  });
});

it.each([
  { name: "exit", schedule: { kind: "on-exit", command: "true" } },
  { name: "output", schedule: { kind: "stream", command: ["true"] } },
])("a script started by a command's $name asks for an administrator", async ({ schedule }) => {
  await withOwners({ payload: script, schedule }, async (job) => {
    await job.disableAndTransfer();
    expect(await job.runNow("first")).toBe(administratorAdvice);
    expect(job.probe).not.toHaveBeenCalled();
  });
});

it("a removed new owner is named before asking anyone to accept", async () => {
  await withOwners({ payload: script }, async (job) => {
    await job.disableAndTransfer();
    runOpenClawStateWriteTransaction(({ db }) => {
      db.prepare("DELETE FROM user_profiles WHERE id = ?").run(job.nextOwner);
      publishUserProfilesChange(db, job.nextOwner);
    });
    expect(await job.runNow("first")).toBe(
      operatorRefusalText("automation-owner-removed", "run this automation"),
    );
    expect(job.probe).not.toHaveBeenCalled();
  });
});

it("a new owner whose sign-in ended is named before asking them to accept", async () => {
  await withOwners({ payload: script }, async (job) => {
    await job.disableAndTransfer();
    job.endNextSignIn();
    expect(await job.runNow("first")).toBe(
      operatorRefusalText("requester-access-ended", "run this automation"),
    );
    expect(job.probe).not.toHaveBeenCalled();
  });
});

it("an administrator can take a waiting command back and turn it on", async () => {
  await withOwners({ payload: command, trigger: condition }, async (job) => {
    const firstOwner = (await job.readJob())?.ownerProfileId;
    await job.disableAndTransfer();
    await job.update("first", { ownerProfileId: firstOwner });
    await job.update("first", { enabled: true });
    await job.runNow("first");
    expect(job.probe.mock.calls).toEqual([[firstOwner]]);
  });
});

it("a script that is on keeps running after an earlier owner change", async () => {
  await withOwners({ payload: script }, async (job) => {
    await job.rewrite((saved) => {
      saved.ownerProfileId = job.nextOwner;
      saved.ownerTransferPending = true;
      delete saved.accessSource;
    });
    expect(await job.runNow("next")).toBe("ok");
    expect(job.probe).toHaveBeenCalledOnce();
  });
});

it("a plain command keeps its manual run after an owner change", async () => {
  await withOwners({ payload: command }, async (job) => {
    await job.disableAndTransfer();
    expect(await job.runNow("first")).toBe("ok");
    expect(job.runCommand).toHaveBeenCalledOnce();
  });
});
