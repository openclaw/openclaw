import { expectDefined } from "@openclaw/normalization-core";
import { expect, it } from "vitest";
import { readAdmittedRunOperatorAuthority } from "../../agents/admitted-run-context.js";
import type { RunEmbeddedAgentParams } from "../../agents/embedded-agent-runner/run/params.js";
import { AUTOMATIONS_TOOL_NAME } from "../../agents/tools/automations-tool-name.js";
import { setRuntimeConfigSnapshot } from "../../config/config.js";
import { readSessionEntryReadOnlyInWorker } from "../../config/sessions/session-entry-read-runtime.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { prepareGatewayOperatorRunAuthority } from "../../gateway/operator-run-authority.js";
import { createOperatorRecoveryFixture } from "../../gateway/operator-run-recovery.test-support.js";
import type { GatewayCronCreatorAuthorityAdmission } from "../../gateway/server-methods/cron-creator-authority-admission.js";
import {
  admission,
  cron as creatorCron,
  createCronFixture,
  SESSION,
  SESSION_ID,
  stateDir,
} from "../../gateway/server-methods/requester-cron-authority.test-support.js";
import { persistDevicePairingStoreState } from "../../infra/device-pairing-store.js";
import { withPluginRuntimeGatewayRequestScope } from "../../plugins/runtime/gateway-request-scope.js";
import { prepareUserProfileCatalog } from "../../state/user-profile-list.js";
import { ensureProfileForEmail } from "../../state/user-profiles.js";
import { createGatewaySchedulerClock } from "../../test-utils/gateway-scheduler-clock.js";
import { readScheduledMemoryParent } from "../execution-context-registry.js";
import { resolveScheduledPrincipal } from "../execution-context.js";
import { createAccountCronScheduledToolPolicy } from "../scheduled-tool-policy.js";
import { onTimer } from "../service/timer.test-support.js";
import type { CronStoredJob } from "../types.js";
import {
  type AutomationCreator,
  createControlUiDevice,
  installOperatorRunFixture,
  withCreatorAutomations,
} from "./run.authority-fixture.test-support.js";
import { prepareAuthorityConfig } from "./run.authority.test-support.js";
import { createOperatorContinuationService } from "./run.operator-continuation.test-support.js";
import { loadRunCronIsolatedAgentTurn, runEmbeddedAgentMock } from "./run.test-harness.js";

const runCronIsolatedAgentTurn = await loadRunCronIsolatedAgentTurn();

function requesterActor() {
  return {
    type: "human",
    source: "profile",
    id: ensureProfileForEmail("bind-requester@example.test").id,
  } as const;
}

const accessor = await installOperatorRunFixture(requesterActor);
const DEVICE = createControlUiDevice();

const channelOwnerTurn = (runId: string): GatewayCronCreatorAuthorityAdmission => ({
  runId,
  callerOrigin: { kind: "unknown" },
  managementEntitlement: { source: "channel-owner" },
});

const groupMemberTurn = (runId: string): GatewayCronCreatorAuthorityAdmission => ({
  runId,
  callerOrigin: { kind: "unknown" },
});

async function seedKeyOnlyJob(
  cron: ReturnType<typeof createCronFixture>["context"]["cron"],
  parentSessionKey = SESSION,
  options: { omitAgentId?: boolean; agentId?: string } = {},
) {
  const created = await cron.add(
    {
      name: "Check the deploy",
      enabled: true,
      ...(options.omitAgentId ? {} : { agentId: options.agentId ?? "main" }),
      owner: { agentId: "main", sessionKey: parentSessionKey, accountId: "default" },
      schedule: { kind: "every", everyMs: 180_000 },
      sessionTarget: "isolated",
      wakeMode: "now",
      payload: { kind: "agentTurn", message: "Check the deploy", toolsAllow: ["read"] },
      delivery: { mode: "none" },
    },
    {
      createdActor: requesterActor(),
      scheduledToolPolicy: createAccountCronScheduledToolPolicy({
        ownerSessionKey: parentSessionKey,
        ownerAccountId: "default",
      }),
    },
  );
  return "job" in created ? created.job : created;
}

async function bindFromParent(
  params: AutomationCreator & { jobId: string; senderIsOwner?: boolean },
) {
  return await withCreatorAutomations(
    {
      ...params,
      senderIsOwner: params.senderIsOwner ?? true,
      toolLabel: "parent automations tool",
    },
    (automations) => automations.execute("bind-parent", { action: "bind", jobId: params.jobId }),
  );
}

async function runOccurrence(
  config: OpenClawConfig,
  job: CronStoredJob,
  context: never,
  expectedStatus: "ok" | "error" = "ok",
  force = false,
) {
  let operatorAdmitted = false;
  let memoryParent: ReturnType<typeof readScheduledMemoryParent>;
  let runRowParent: unknown;
  runEmbeddedAgentMock.mockImplementation(async (params: RunEmbeddedAgentParams) => {
    const admitted = await expectDefined(params.preparedRunAdmission, "scheduled admission").admit(
      "gateway",
      params.runId,
    );
    operatorAdmitted = readAdmittedRunOperatorAuthority(admitted) !== undefined;
    memoryParent = readScheduledMemoryParent(admitted.operationalRunInstance);
    const sessionKey = expectDefined(params.sessionKey, "run session key");
    runRowParent = (await readSessionEntryReadOnlyInWorker({ agentId: "main", sessionKey }))
      ?.scheduledMemoryParent;
    return { payloads: [{ text: "Deploy checked" }], meta: { agentMeta: {} } };
  });
  const clock = createGatewaySchedulerClock(Date.now());
  const { cron: execution, state } = createOperatorContinuationService({
    config,
    stateDir,
    clock: clock.clock,
    resolveGatewayContext: () => context,
    runIsolated: runCronIsolatedAgentTurn,
    onEvent: () => {},
  });
  setRuntimeConfigSnapshot(config);
  try {
    await execution.start();
    if (force) {
      await execution.run(job.id, "force");
    } else {
      clock.setTime(expectDefined(execution.getJob(job.id)?.state.nextRunAtMs, "next occurrence"));
      await onTimer(state);
    }
    await execution.waitForIdle();
    const after = expectDefined(execution.getJob(job.id), "settled job");
    expect(after.state.lastRunStatus, after.state.lastError).toBe(expectedStatus);
    return { operatorAdmitted, memoryParent, runRowParent, lastError: after.state.lastError };
  } finally {
    execution.stop();
    await execution.waitForIdle();
  }
}

it.each([
  "unbound",
  "control ui owner binds",
  "control ui owner binds after transfer",
  "control ui account binds another person’s job",
  "control ui owner binds, then the device is revoked",
  "control ui owner binds without an agent id",
  "control ui owner binds without an agent id, then the device is revoked",
  "channel owner binds",
] as const)("a key-only automation that is %s", async (scenario) => {
  const config = await prepareAuthorityConfig({ tools: { allow: [AUTOMATIONS_TOOL_NAME] } });
  const fixture = createCronFixture(undefined, config);
  const { context } = fixture;
  context.resolveGatewayContext = () => context;
  const profile = ensureProfileForEmail(
    scenario === "control ui account binds another person’s job"
      ? "bind-operator@example.test"
      : "bind-requester@example.test",
  );
  const recipient = ensureProfileForEmail("bind-recipient@example.test");
  using _ = { [Symbol.dispose]: (await prepareUserProfileCatalog()).release };
  const recovery = await createOperatorRecoveryFixture({
    stateDir,
    context,
    config,
    profileId: profile.id,
    sessionKey: SESSION,
    sessionId: SESSION_ID,
    device: DEVICE,
  });
  recovery.entry.status = "done";
  recovery.entry.abortedLastRun = false;
  await accessor.replaceSessionEntry(recovery.target, recovery.entry);
  const seeded = await seedKeyOnlyJob(context.cron, SESSION, {
    omitAgentId: scenario.includes("without an agent id"),
  });
  expect(seeded.agentId).toBe(scenario.includes("without an agent id") ? undefined : "main");
  expect(resolveScheduledPrincipal(seeded, { trigger: "cron", agentId: "main" })).toEqual({
    kind: "unbound-parent",
    parent: { agentId: "main", sessionKey: SESSION },
  });
  if (scenario === "control ui owner binds after transfer") {
    await context.cron.update(seeded.id, { enabled: false });
    await context.cron.update(seeded.id, { ownerProfileId: recipient.id });
    expect(context.cron.getJob(seeded.id)).toMatchObject({
      ownerProfileId: recipient.id,
      ownerTransferPending: true,
      enabled: false,
    });
  }
  let bindResult: unknown;
  try {
    if (scenario.startsWith("control ui ")) {
      const original = expectDefined(
        await prepareGatewayOperatorRunAuthority({
          client: recovery.client,
          context,
          sourceAuthority: null,
        }),
        "Control UI operator authority",
      );
      try {
        bindResult = await withPluginRuntimeGatewayRequestScope(
          { client: recovery.client, context, isWebchatConnect: () => false },
          () =>
            bindFromParent({
              config,
              context,
              runId: "control-ui-binds",
              jobId: seeded.id,
              admitted: admission("control-ui-binds", recovery.client),
              operatorAuthority: original.authority,
            }),
        );
      } finally {
        original.release();
      }
    } else if (scenario === "channel owner binds") {
      bindResult = await bindFromParent({
        config,
        context,
        runId: "channel-owner-binds",
        jobId: seeded.id,
        admitted: channelOwnerTurn("channel-owner-binds"),
      });
    }
  } finally {
    context.cron.stop();
    await creatorCron.waitForIdle();
  }
  const job = expectDefined(
    (await fixture.read()).find((entry) => entry.id === seeded.id),
    "stored automation",
  );
  expect(job.createdActor).toEqual(requesterActor());
  expect(job.agentId).toBe(seeded.agentId);
  expect(job.scheduledToolPolicy).toEqual(seeded.scheduledToolPolicy);
  if (scenario === "unbound") {
    expect(job.sourceConversation).toBeUndefined();
  } else {
    expect(job.sourceConversation).toEqual({
      sessionKey: SESSION,
      sessionId: SESSION_ID,
      lifecycleRevision: recovery.entry.lifecycleRevision,
    });
  }
  const capturedOwner =
    scenario.startsWith("control ui owner binds") &&
    scenario !== "control ui owner binds after transfer";
  if (capturedOwner) {
    expect(job.operatorSource?.source).toMatchObject({
      agentId: "main",
      sessionKey: SESSION,
      snapshot: { profileId: profile.id, device: { deviceId: DEVICE.deviceId } },
    });
    expect(job.operatorSource?.source).not.toHaveProperty("sessionId");
  } else {
    expect(job.operatorSource).toBeUndefined();
  }
  if (scenario !== "unbound") {
    expect(bindResult).toMatchObject({
      details: { bound: { operatorSource: job.operatorSource !== undefined } },
    });
  }

  if (scenario.endsWith("then the device is revoked")) {
    persistDevicePairingStoreState({ pendingById: {}, pairedByDeviceId: {} }, stateDir, "both");
    const refused = await runOccurrence(config, job, context as never, "error");
    expect(refused.lastError).toMatch(
      /operator authority that created this automation was refused/,
    );
    expect(runEmbeddedAgentMock).not.toHaveBeenCalled();
    return;
  }
  if (scenario === "control ui owner binds after transfer") {
    expect(job).toMatchObject({
      ownerProfileId: recipient.id,
      ownerTransferPending: true,
      enabled: false,
    });
    expect(job.useTransferredOwnerAccount).toBeUndefined();
    const refused = await runOccurrence(config, job, context as never, "error", true);
    expect(refused.lastError).toContain("fresh execution authority");
    expect(runEmbeddedAgentMock).not.toHaveBeenCalled();
    return;
  }
  if (!capturedOwner) {
    config.gateway = {
      ...config.gateway,
      roles: {
        default: "member",
        definitions: {
          member: { scopes: ["operator.write"], agents: "*", sessions: { others: "write" } },
        },
      },
    };
  }
  const occurrence = await runOccurrence(config, job, context as never);
  if (scenario === "unbound") {
    expect(occurrence.memoryParent).toMatchObject({ sessionKey: SESSION, senderIsOwner: false });
    expect(occurrence.runRowParent).toBeUndefined();
    expect(occurrence.operatorAdmitted).toBe(false);
    return;
  }
  expect(occurrence.runRowParent).toEqual(occurrence.memoryParent);
  if (capturedOwner) {
    expect(occurrence.operatorAdmitted).toBe(true);
    expect(occurrence.memoryParent).toMatchObject({ sessionKey: SESSION, senderIsOwner: true });
  } else {
    expect(occurrence.operatorAdmitted).toBe(false);
    expect(occurrence.memoryParent).toMatchObject({ sessionKey: SESSION, senderIsOwner: false });
  }
});

it.each([
  "a group member turn",
  "an owner turn without the management grant",
  "another conversation's job",
  "a job that runs as another agent",
  "an already bound job",
  "a trusted operator job",
] as const)("refuses bind from %s and leaves the job unchanged", async (scenario) => {
  const config = await prepareAuthorityConfig({ tools: { allow: [AUTOMATIONS_TOOL_NAME] } });
  const fixture = createCronFixture(undefined, config);
  const { context } = fixture;
  context.resolveGatewayContext = () => context;
  const job =
    scenario === "another conversation's job"
      ? await seedKeyOnlyJob(context.cron, "agent:main:telegram:group:other")
      : scenario === "a job that runs as another agent"
        ? await seedKeyOnlyJob(context.cron, SESSION, { agentId: "worker" })
        : scenario === "a trusted operator job"
          ? await context.cron.add(
              {
                name: "Operator job",
                enabled: true,
                agentId: "main",
                owner: { agentId: "main", sessionKey: SESSION, accountId: "default" },
                schedule: { kind: "every", everyMs: 180_000 },
                sessionTarget: "isolated",
                wakeMode: "now",
                payload: { kind: "agentTurn", message: "Check", toolsAllow: ["read"] },
                delivery: { mode: "none" },
              },
              { scheduledToolPolicy: { version: 1, mode: "trusted" } },
            )
          : await seedKeyOnlyJob(context.cron);
  const jobId = "job" in job ? job.job.id : job.id;
  if (scenario === "an already bound job") {
    await context.cron.update(
      jobId,
      {},
      {
        bindSourceConversation: {
          sessionKey: SESSION,
          sessionId: "earlier-incarnation",
          lifecycleRevision: "earlier",
        },
      },
    );
  }
  const before = (await fixture.read()).find((entry) => entry.id === jobId);
  try {
    const bind = bindFromParent({
      config,
      context,
      runId: "refused-bind",
      jobId,
      admitted:
        scenario === "a group member turn" ||
        scenario === "an owner turn without the management grant"
          ? groupMemberTurn("refused-bind")
          : channelOwnerTurn("refused-bind"),
      senderIsOwner: scenario !== "a group member turn",
    });
    if (scenario === "a group member turn") {
      await expect(bind).resolves.toMatchObject({ details: { gated: true } });
    } else {
      await expect(bind).rejects.toThrow(
        scenario === "an owner turn without the management grant"
          ? /authenticated owner turn/
          : scenario === "another conversation's job"
            ? /not its parent/
            : scenario === "a job that runs as another agent"
              ? /different agent/
              : scenario === "an already bound job"
                ? /already bound/
                : /session key alone/,
      );
    }
    if (scenario === "another conversation's job") {
      const recovery = await createOperatorRecoveryFixture({
        stateDir,
        context,
        config,
        profileId: requesterActor().id,
        sessionKey: SESSION,
        sessionId: SESSION_ID,
        device: DEVICE,
      });
      const original = expectDefined(
        await prepareGatewayOperatorRunAuthority({
          client: recovery.client,
          context,
          sourceAuthority: null,
        }),
        "Control UI operator authority",
      );
      try {
        await expect(
          withPluginRuntimeGatewayRequestScope(
            { client: recovery.client, context, isWebchatConnect: () => false },
            () =>
              withCreatorAutomations(
                {
                  config,
                  context,
                  runId: "cross-chat-edit",
                  admitted: admission("cross-chat-edit", recovery.client),
                  operatorAuthority: original.authority,
                  senderIsOwner: true,
                },
                (automations) =>
                  automations.execute("edit-unbound", {
                    action: "update",
                    jobId,
                    job: { payload: { kind: "agentTurn", message: "Revised instructions" } },
                  }),
              ),
          ),
        ).rejects.toThrow("original requester");
      } finally {
        original.release();
      }
    }
  } finally {
    context.cron.stop();
    await creatorCron.waitForIdle();
  }
  expect((await fixture.read()).find((entry) => entry.id === jobId)).toEqual(before);
});
