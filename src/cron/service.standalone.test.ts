import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, expect, it } from "vitest";
import { admitScheduledOccurrence } from "./execution-context-admission.js";
import { resolveScheduledPrincipal } from "./execution-context.js";
import { disableCronJobsBoundToSessions } from "./job-session-bindings.js";
import { cronTestDeps, cronTestInput } from "./service.fixture-builders.test-support.js";
import { CronService } from "./service.js";
import { setupCronServiceSuite } from "./service.test-harness.js";
import { resolveCronRequesterExecutionRevision } from "./service/jobs-tool-policy.js";
import {
  applyStandaloneCronJob,
  assertStandaloneCronDefinition,
  canOfferStandalone,
} from "./standalone.js";
import { loadCronStore } from "./store.js";
import type { CronDelivery, CronStoredJob } from "./types.js";

const { logger, makeStorePath } = setupCronServiceSuite({ prefix: "cron-standalone-" });
let cron: CronService | undefined;
afterEach(() => cron?.stop());

const parent = {
  sessionKey: "agent:main:discord:group:reports",
  sessionId: "creator-session",
  lifecycleRevision: "creator-lifecycle",
};

const createdActor = { type: "human", source: "profile", id: "profile-1" } as const;

const saver = { profileId: createdActor.id, unsigned: false, scopeLimit: ["operator.write"] };
const makeStandalone = {
  storedOwnerProfileId: createdActor.id,
  ownerProfileId: createdActor.id,
  executionRevision: "unreviewed",
};

const agentTurn = {
  kind: "agentTurn",
  message: "Write the report",
  toolsAllow: ["message"],
} satisfies CronStoredJob["payload"];
const script = {
  kind: "script",
  script: "return { summary: 'Daily report' }",
  toolsAllow: ["message"],
} satisfies CronStoredJob["payload"];

async function createLinkedJob(
  delivery: CronDelivery,
  enabled: boolean,
  payload: CronStoredJob["payload"] = agentTurn,
  toolsAllowExecTarget?: CronStoredJob["toolsAllowExecTarget"],
) {
  const { storePath } = await makeStorePath();
  const service = new CronService(cronTestDeps({ storePath, cronEnabled: false, log: logger }));
  cron = service;
  const job = await service.add(
    cronTestInput({
      name: "Daily report",
      enabled,
      sessionTarget: payload.kind === "script" ? "isolated" : "current",
      sessionKey: parent.sessionKey,
      owner: { agentId: "main", sessionKey: parent.sessionKey, accountId: "creator-account" },
      payload,
      delivery,
      failureAlert: false,
    }),
    {
      createdActor,
      sourceConversation: parent,
      scheduledToolPolicy: {
        version: 1,
        mode: "account",
        ownerSessionKey: parent.sessionKey,
        ownerAccountId: "creator-account",
      },
      saver,
      toolsAllowExecTarget,
      toolsAllowProvenance: {
        version: 1,
        source: "authenticated-requester",
        callerOrigin: { kind: "external", channel: "discord" },
      },
    },
  );
  const read = async () =>
    expectDefined(
      (await loadCronStore(storePath)).jobs.find((entry) => entry.id === job.id),
      "job",
    );
  return { service, id: job.id, read };
}

it.each([
  { enabled: true, payload: agentTurn },
  { enabled: false, payload: script },
])(
  "detaches a saved $payload.kind automation in place (enabled=$enabled)",
  async ({ enabled, payload }) => {
    const delivery = { mode: "webhook", to: "https://example.invalid/report" } as const;
    const { service, id, read } = await createLinkedJob(delivery, enabled, payload);
    const previous = await read();
    expect(canOfferStandalone(previous)).toBe(true);
    expect(canOfferStandalone({ ...previous, runtimeAuthorityRecoveryRequired: true })).toBe(false);
    expect(previous.scheduledToolPolicy?.mode).toBe("account");
    const admit = (job: CronStoredJob) =>
      admitScheduledOccurrence({ cfg: {}, job, agentId: "main", trigger: "cron" });
    const linked = await admit(previous);
    try {
      expect(linked.pause).toEqual({ reason: "removed", parentSessionKey: parent.sessionKey });
    } finally {
      linked.release();
    }
    const proposal = structuredClone(previous);
    applyStandaloneCronJob(proposal);
    const revision = resolveCronRequesterExecutionRevision(proposal);

    await service.update(
      id,
      {},
      {
        makeStandalone: { ...makeStandalone, executionRevision: revision },
        saver,
      },
    );

    await disableCronJobsBoundToSessions({
      cron: service,
      cfg: {},
      sessions: new Map([[parent.sessionKey, { ...parent, agentId: "main" }]]),
      action: "archive",
      prepareGuard: async () => () => {},
    });
    const saved = await read();
    const detached = await admit(saved);
    try {
      expect(detached.pause).toBeUndefined();
      expect(detached.childParent).toBeUndefined();
    } finally {
      detached.release();
    }
    expect(saved).toMatchObject({
      id,
      enabled,
      createdAtMs: previous.createdAtMs,
      createdActor,
      ownerProfileId: "profile-1",
      owner: { agentId: "main" },
      schedule: previous.schedule,
      sessionTarget: "isolated",
      delivery,
      payload,
      accessSource: { kind: "gateway" },
      scopeLimit: saver.scopeLimit,
    });
    expect(saved.accessSource?.unsigned).toBeUndefined();
    expect(saved.state).toEqual(previous.state);
    expect(saved).not.toHaveProperty("originalConversation");
    expect(saved).not.toHaveProperty("sourceConversation");
    expect(saved).not.toHaveProperty("sessionKey");
    expect(saved.owner).not.toHaveProperty("sessionKey");
    expect(saved.owner).not.toHaveProperty("accountId");
    expect(saved).not.toHaveProperty("scheduledToolPolicy");
    expect(saved).not.toHaveProperty("toolsAllowProvenance");
    expect(resolveScheduledPrincipal(saved, { trigger: "cron", agentId: "main" })).toEqual({
      kind: "operator",
      basis: "unlinked-legacy",
    });
  },
);

it("leaves a linked job untouched when detachment has no matching owner authorization", async () => {
  const { service, id, read } = await createLinkedJob({ mode: "none" }, true);
  const previous = await read();
  const proposal = structuredClone(previous);
  applyStandaloneCronJob(proposal);
  const revision = resolveCronRequesterExecutionRevision(proposal);

  for (const [authorization, executionRevision] of [
    [undefined, revision],
    [{ ...saver, profileId: "different-owner" }, revision],
    [{ ...saver, unsigned: true }, revision],
    [saver, resolveCronRequesterExecutionRevision(previous)],
  ] as const) {
    await expect(
      service.update(
        id,
        {},
        {
          makeStandalone: { ...makeStandalone, executionRevision },
          saver: authorization,
        },
      ),
    ).rejects.toThrow("fresh independent authorization from its current owner");
    expect(await read()).toEqual(previous);
  }
});

it("keeps a conversation-pinned execution target on the linked job", async () => {
  const target = { version: 1, host: "gateway", ask: "always" } as const;
  const { service, id, read } = await createLinkedJob(
    { mode: "none" },
    true,
    { ...agentTurn, toolsAllow: ["exec"] },
    target,
  );
  const previous = await read();
  expect(previous.toolsAllowExecTarget).toEqual(target);
  const grant = expectDefined(previous.toolsAllowExecTargetRequirement, "target requirement");
  expect(grant.recoveryRequired).not.toBe(true);
  expect.soft(canOfferStandalone(previous)).toBe(false);
  expect
    .soft(canOfferStandalone({ ...previous, toolsAllowExecTargetRequirement: undefined }))
    .toBe(false);
  expect.soft(canOfferStandalone({ ...previous, toolsAllowExecTarget: undefined })).toBe(false);
  expect
    .soft(
      canOfferStandalone({
        ...previous,
        toolsAllowExecTarget: undefined,
        toolsAllowExecTargetRequirement: { version: 1, recoveryRequired: true },
      }),
    )
    .toBe(false);
  await expect(service.update(id, {}, { makeStandalone })).rejects.toThrow(
    "restricted execution authority",
  );
  expect(await read()).toEqual(previous);
});

it("refuses to detach an implicit chat announcement", async () => {
  const { service, id, read } = await createLinkedJob({ mode: "announce", channel: "last" }, true);
  const previous = await read();
  await expect(service.update(id, {}, { makeStandalone })).rejects.toThrow(
    "explicit external channel and destination",
  );
  expect(await read()).toEqual(previous);
});

it("requires a fixed sending account for both announcements and separate failure alerts", () => {
  const route = { mode: "announce", channel: "telegram", to: "1234" } as const;
  const pinned = { ...route, accountId: "reports" };
  const job = cronTestInput();
  const silent = { mode: "none" } as const;
  expect.soft(() => assertStandaloneCronDefinition({ ...job, delivery: route })).toThrow(/account/);
  expect
    .soft(() => assertStandaloneCronDefinition({ ...job, delivery: silent, failureAlert: route }))
    .toThrow(/account/);
  assertStandaloneCronDefinition({ ...job, delivery: pinned });
  assertStandaloneCronDefinition({ ...job, delivery: silent, failureAlert: pinned });
});
