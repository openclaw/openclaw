import { afterEach, expect, it, vi } from "vitest";
import { createParticipationTestAuthority } from "../agents/participation-ceiling.test-support.js";
import { operatorRecoverySnapshotFixture } from "../gateway/server/client-fixtures.test-support.js";
import { resolveCronJobConfigRevision } from "./config-revision.js";
import { resolveCronSession } from "./isolated-agent/session.js";
import { toPublicCronJob } from "./public-job.js";
import { createAccountCronScheduledToolPolicy } from "./scheduled-tool-policy.js";
import { cronTestDeps, cronTestInput } from "./service.fixture-builders.test-support.js";
import { CronService } from "./service.js";
import { setupCronServiceSuite, writeCronStoreSnapshot } from "./service.test-harness.js";
import { resolveCronOperatorExecutionRevision } from "./service/jobs-tool-policy.js";
import type { CronAddOptions } from "./service/state.js";
import { loadCronStore } from "./store.js";
import type { CronJob, CronJobCreate } from "./types.js";

const { logger, makeStorePath } = setupCronServiceSuite({ prefix: "openclaw-cron-declarative-" });
const services = new Set<CronService>();
afterEach(() => {
  services.forEach((service) => service.stop());
  services.clear();
});

function createCronService(storePath: string, cronEnabled = true) {
  const service = new CronService(cronTestDeps({ storePath, cronEnabled, log: logger }));
  services.add(service);
  return service;
}

async function setup() {
  const { storePath } = await makeStorePath();
  const cron = createCronService(storePath);
  await cron.start();
  return { cron, storePath };
}

async function storedJob(storePath: string, id?: string) {
  return (await loadCronStore(storePath)).jobs.find((job) => !id || job.id === id)!;
}

const declaration = (overrides: Partial<CronJobCreate> = {}) =>
  cronTestInput({
    name: "daily report",
    declarationKey: "agent:ops:daily-report",
    displayName: "Daily report",
    owner: { agentId: "ops", sessionKey: "agent:ops:main" },
    payload: { kind: "agentTurn", message: "report" },
    delivery: { mode: "announce", channel: "last" },
    ...overrides,
  });

async function add(cron: CronService, input = declaration(), options?: CronAddOptions) {
  const result = await cron.add(input, options);
  if (!("job" in result)) {
    throw new Error("expected declarative cron result");
  }
  return result;
}

function expectUpdate(result: Awaited<ReturnType<typeof add>>, id: string, job?: unknown) {
  expect(result).toMatchObject({ created: false, updated: true, id, ...(job ? { job } : {}) });
}

const retiredTriggerState = {
  triggerState: { owner: "retired" },
  triggerEvalCount: 7,
  lastTriggerEvalAtMs: 111,
  lastTriggerFireAtMs: 222,
  lastRunAtMs: 333,
};

type TriggerStateOwner = "condition" | "script" | "none";

function ownedDeclaration(
  owner: TriggerStateOwner,
  params: {
    declarationKey?: string;
    script?: string;
    once?: boolean;
    state?: CronJobCreate["state"];
    sameOwnerEdit?: boolean;
  },
): CronJobCreate {
  const script = params.script ?? 'return "original"';
  return declaration({
    declarationKey: params.declarationKey,
    delivery: { mode: "none" },
    trigger:
      owner === "condition"
        ? { script, ...(params.once !== undefined ? { once: params.once } : {}) }
        : undefined,
    payload:
      owner === "script"
        ? { kind: "script", script, ...(params.sameOwnerEdit ? { timeoutSeconds: 45 } : {}) }
        : { kind: "agentTurn", message: "report" },
    ...(params.state ? { state: params.state } : {}),
    ...(params.sameOwnerEdit ? { displayName: "Updated report" } : {}),
  });
}

it("rejects malformed declared triggers without changing persisted jobs", async () => {
  const { cron } = await setup();
  const rejectsTrigger = () =>
    expect(cron.add(declaration({ trigger: { script: "const x = ;" } }))).rejects.toThrow(
      "cron trigger script has a syntax error: Unexpected token (line 1, column 10)",
    );
  await rejectsTrigger();
  expect(await cron.list()).toEqual([]);
  const validTrigger = { script: "return { fire: true }" };
  const created = await add(cron, declaration({ trigger: validTrigger }));
  await rejectsTrigger();
  expect(await cron.readJob(created.id)).toMatchObject({ trigger: validTrigger });
  expect(await cron.list()).toEqual([expect.objectContaining({ trigger: validTrigger })]);
});

it("keeps an existing create-only declaration byte-for-byte without granting visibility", async () => {
  const { cron, storePath } = await setup();
  const owner = { agentId: "ops", sessionKey: "agent:ops:main", accountId: "default" };
  const first = await add(cron, declaration({ owner, enabled: false }));
  const before = await storedJob(storePath, first.id);
  const proposed = declaration({ owner, name: "rewritten", enabled: true });
  const policy = { keepDeclarationFor: owner, enabledExplicit: true };
  await expect(add(cron, proposed, { ...policy, matchesExisting: () => false })).rejects.toThrow(
    "cron declarationKey is unavailable in the current scope",
  );
  expect(await add(cron, proposed, { ...policy, matchesExisting: () => true })).toMatchObject({
    created: false,
    updated: false,
    id: first.id,
  });
  expect((await loadCronStore(storePath)).jobs).toEqual([before]);
});

it("creates, no-ops, and converges in place while preserving state and enablement", async () => {
  const { cron } = await setup();
  const created = await add(cron, declaration({ declarationKey: "  agent:ops:daily-report  " }), {
    enabledExplicit: true,
  });
  expect(created).toMatchObject({
    created: true,
    job: {
      declarationKey: "agent:ops:daily-report",
      displayName: "Daily report",
      owner: { agentId: "ops", sessionKey: "agent:ops:main" },
      payload: { toolsAllow: ["*"] },
    },
  });
  expect(created).not.toHaveProperty("updated");
  expect(await add(cron, declaration(), { enabledExplicit: true })).toMatchObject({
    created: false,
    updated: false,
    id: created.id,
  });
  await cron.update(created.id, { state: { consecutiveErrors: 2 } });
  expect(await add(cron, declaration(), { enabledExplicit: true })).toMatchObject({
    updated: false,
    job: { enabled: true, state: { consecutiveErrors: 2 } },
  });
  const previousFailure: CronJob["state"] = {
    lastRunAtMs: 1234,
    lastRunStatus: "error",
    lastError: "previous failure",
  };
  await cron.update(created.id, { enabled: false, state: previousFailure });
  const summary = {
    displayName: "Daily summary",
    schedule: { kind: "every", everyMs: 120_000 },
    payload: { kind: "agentTurn", message: "summarize" },
    delivery: { mode: "none" },
  } satisfies Partial<CronJobCreate>;
  const converged = await add(cron, declaration(summary), { enabledExplicit: false });
  expectUpdate(converged, created.id, {
    ...summary,
    id: created.id,
    enabled: false,
    state: previousFailure,
  });
  expect(await add(cron, declaration(summary), { enabledExplicit: true })).toMatchObject({
    created: false,
    updated: true,
    id: created.id,
    enabled: true,
  });
  expect(await cron.update(created.id, { displayName: null })).not.toHaveProperty("displayName");
});

it("keeps fixed-hour declarations stable without a stagger window", async () => {
  const { cron } = await setup();
  const schedule = { kind: "cron", expr: "0 9 * * 1-5", tz: "America/New_York" } as const;
  async function expectStable(input: CronJobCreate["schedule"], updatedAtMs: number) {
    const { snapshotRevision } = await cron.listPage();
    vi.advanceTimersByTime(1_000);
    const repeated = await add(cron, declaration({ schedule: input }));
    expect.soft(repeated.updated).toBe(false);
    expect.soft(repeated.job.updatedAtMs).toBe(updatedAtMs);
    expect.soft((await cron.listPage()).snapshotRevision).toBe(snapshotRevision);
  }

  const created = await add(cron, declaration({ schedule }));
  await expectStable(schedule, created.job.updatedAtMs);
  const daily = { ...schedule, expr: "30 8 * * *", staggerMs: undefined };
  const changed = await add(cron, declaration({ schedule: daily }));
  expectUpdate(changed, created.id);
  await expectStable(daily, changed.job.updatedAtMs);
});

it.each(["auto-disabled", "stream-exhausted"] as const)(
  "resets %s state when a declaration explicitly re-enables the job",
  async (failure) => {
    const { storePath } = await makeStorePath();
    const input = declaration({
      delivery: { mode: "none" },
      ...(failure === "stream-exhausted"
        ? { schedule: { kind: "stream" as const, command: ["node", "events.mjs"] } }
        : {}),
    });
    const writer = createCronService(storePath);
    const created = await add(writer, input);
    writer.stop();
    const job = await storedJob(storePath);
    job.enabled = failure === "stream-exhausted";
    job.state.consecutiveErrors = 10;
    job.state.scheduleErrorCount = 3;
    if (failure === "auto-disabled") {
      job.state.autoDisabled = {
        reason: "consecutive-failures",
        atMs: Date.now(),
        consecutiveErrors: 10,
      };
    } else {
      job.state.streamRestartExhausted = true;
      job.state.streamConsecutiveFailures = 5;
      job.state.streamError = "source exited repeatedly";
    }
    await writeCronStoreSnapshot({ storePath, jobs: [job] });
    const cron = createCronService(storePath);
    const unchanged = await add(cron, input, { enabledExplicit: false });
    expect(unchanged).toMatchObject({ updated: false, job: { enabled: job.enabled } });
    expect(unchanged.job.state).toEqual(job.state);
    const enabled = await add(cron, input, { enabledExplicit: true });
    expect(enabled).toMatchObject({
      id: created.id,
      updated: true,
      job: { enabled: true, state: { consecutiveErrors: 0, scheduleErrorCount: 0 } },
    });
    const persisted = await storedJob(storePath);
    expect([persisted.state.autoDisabled, persisted.state.streamRestartExhausted]).toEqual([
      undefined,
      undefined,
    ]);
    if (failure === "stream-exhausted") {
      expect([persisted.state.streamConsecutiveFailures, persisted.state.streamError]).toEqual([
        0,
        undefined,
      ]);
    }
    expect((await add(cron, input, { enabledExplicit: true })).updated).toBe(false);
  },
);

it("ignores a new Gateway request ID but persists a changed grant on redeclaration", async () => {
  const { cron, storePath } = await setup();
  const input = declaration({ agentId: "ops" });
  const declare = (sourceRunId: string, grant: string) =>
    add(cron, input, {
      operatorSource: {
        version: 1,
        kind: "gateway",
        agentId: "ops",
        sourceRunId,
        snapshot: operatorRecoverySnapshotFixture("owner", grant),
      },
    });
  const { id } = await declare("first", "original");
  expect((await declare("second", "original")).updated).toBe(false);
  expect((await storedJob(storePath, id)).operatorSource?.source.sourceRunId).toBe("first");
  expectUpdate(await declare("third", "renewed"), id);
  const renewed = await storedJob(storePath, id);
  expect(renewed.operatorSource?.source.snapshot.authPolicy?.grantGeneration).toBe("renewed");
});

it.each(["gateway", "session"] as const)(
  "keeps the %s requester through declaration convergence",
  async (kind) => {
    const { cron, storePath } = await setup();
    const sessionKey = "agent:ops:main";
    const input = declaration({
      agentId: "ops",
      sessionTarget: `session:${sessionKey}`,
      owner: { agentId: "ops", sessionKey, accountId: "default" },
    });
    const scheduledToolPolicy = createAccountCronScheduledToolPolicy({
      ownerSessionKey: sessionKey,
      ownerAccountId: "default",
    });
    const capture = (profileId: string): NonNullable<CronAddOptions["operatorSource"]> => ({
      version: 1,
      kind: "gateway",
      agentId: "ops",
      sourceRunId: `request-${profileId}`,
      snapshot: operatorRecoverySnapshotFixture(profileId, "original"),
    });
    const initial = capture("owner");
    const operatorSource: NonNullable<CronAddOptions["operatorSource"]> =
      kind === "gateway"
        ? initial
        : {
            version: 1,
            agentId: "ops",
            sessionKey,
            sessionId: "parent-session",
            lifecycleRevision: "parent-revision",
            sourceRunId: initial.sourceRunId,
            snapshot: initial.snapshot,
          };
    const { id } = await add(cron, input, { operatorSource, scheduledToolPolicy });
    const original = (await storedJob(storePath, id)).operatorSource;
    expect(original?.source).toEqual(operatorSource);
    const rescheduled = { ...input, schedule: { kind: "every" as const, everyMs: 7_200_000 } };
    await add(cron, rescheduled, { operatorSource: capture("other-admin"), scheduledToolPolicy });
    expect((await storedJob(storePath, id)).operatorSource?.source).toEqual(original?.source);
    const before = await storedJob(storePath, id);
    const executable = {
      ...rescheduled,
      payload: { kind: "agentTurn" as const, message: "changed instructions" },
    };
    await expect(
      add(cron, executable, { operatorSource: capture("other-admin"), scheduledToolPolicy }),
    ).rejects.toThrow("original requester");
    expect(await storedJob(storePath, id)).toEqual(before);
    await add(cron, executable, { operatorSource: capture("owner"), scheduledToolPolicy });
    expect(await storedJob(storePath, id)).toMatchObject({
      payload: executable.payload,
      operatorSource: { source: { kind: "gateway", snapshot: { profileId: "owner" } } },
    });
  },
);

it.each(["owner", "other-admin"])(
  "retains requester authority on direct service controls from %s",
  async (profileId) => {
    const { cron, storePath } = await setup();
    const original: NonNullable<CronAddOptions["operatorSource"]> = {
      version: 1,
      kind: "gateway",
      agentId: "ops",
      sourceRunId: "original-control",
      snapshot: operatorRecoverySnapshotFixture("owner", "original", {
        scopes: ["operator.read", "operator.write"],
      }),
    };
    const { id } = await add(cron, declaration({ agentId: "ops" }), {
      operatorSource: original,
    });
    const before = await storedJob(storePath, id);
    await cron.update(
      id,
      { enabled: false },
      {
        operatorSource: {
          ...original,
          sourceRunId: "renewed-control",
          snapshot: operatorRecoverySnapshotFixture(profileId, "renewed", {
            scopes: ["operator.admin"],
            localOperator: true,
            controlUiAdmin: true,
          }),
        },
        operatorSourceCaptured: true,
        operatorSourceExecutionRevision: resolveCronOperatorExecutionRevision(before),
      },
    );
    const saved = (await storedJob(storePath, id)).operatorSource!.source;
    expect(saved.snapshot.profileId).toBe("owner");
    expect(saved.snapshot.scopes).toEqual(original.snapshot.scopes);
    expect(saved.snapshot.controlUiAdmin).toBe(false);
    expect(saved.snapshot.localOperator).toBe(false);
    if (profileId !== "owner") {
      expect(saved).toEqual(original);
    }
  },
);

it.each([false, true])(
  "preserves saved limits on redeclaration (participant=%s)",
  async (participant) => {
    const { cron, storePath } = await setup();
    const input = declaration({ agentId: "ops" });
    const snapshot = participant
      ? createParticipationTestAuthority({
          kind: "send",
          profileId: "owner",
          sessionKey: "agent:ops:main",
          source: {
            agentId: "ops",
            sessionId: "test",
            lifecycleRevision: null,
            creatorProfileId: "creator",
            root: "/synthetic",
          },
        }).recoverySnapshot!
      : operatorRecoverySnapshotFixture("owner", "original", {
          scopes: ["operator.read", "operator.write"],
        });
    const original: NonNullable<CronAddOptions["operatorSource"]> = {
      version: 1,
      kind: "gateway",
      agentId: "ops",
      sourceRunId: "original",
      snapshot,
    };
    const { id } = await add(cron, input, { operatorSource: original });
    const before = (await storedJob(storePath, id)).operatorSource!.source;
    await add(
      cron,
      { ...input, schedule: { kind: "every", everyMs: 7_200_000 } },
      {
        operatorSource: {
          ...original,
          sourceRunId: "renewed",
          snapshot: operatorRecoverySnapshotFixture("owner", "renewed", {
            scopes: ["operator.admin"],
            controlUiAdmin: true,
            localOperator: true,
          }),
        },
      },
    );
    const saved = (await storedJob(storePath, id)).operatorSource!.source;
    expect(saved.snapshot.scopes).not.toContain("operator.admin");
    expect(saved.snapshot.controlUiAdmin).toBe(before.snapshot.controlUiAdmin);
    expect(saved.snapshot.localOperator).toBe(before.snapshot.localOperator);
    if (participant) {
      expect(saved).toEqual(before);
    } else {
      expect(saved.snapshot.scopes).toEqual(before.snapshot.scopes);
      expect(saved.snapshot.authPolicy?.grantGeneration).toBe("renewed");
    }
  },
);

it.each(["grant", "auth", "device"] as const)(
  "keeps the original requester source when a timing redeclaration changes its %s",
  async (change) => {
    const { cron, storePath } = await setup();
    const input = declaration({ agentId: "ops" });
    const source: NonNullable<CronAddOptions["operatorSource"]> = {
      version: 1,
      kind: "gateway",
      agentId: "ops",
      sourceRunId: "original",
      snapshot: operatorRecoverySnapshotFixture("owner", "original", {
        grant: { pluginId: "fixture-policy", grantId: "original" },
      }),
    };
    const { id } = await add(cron, input, { operatorSource: source });
    const before = (await storedJob(storePath, id)).operatorSource!.source;
    const replacement = operatorRecoverySnapshotFixture("owner", "renewed", {
      grant: { pluginId: "fixture-policy", grantId: change === "grant" ? "different" : "original" },
      ...(change === "auth"
        ? {
            authPolicy: {
              generation: "",
              grantGeneration: "renewed",
              role: "operator",
              authMethod: "trusted-proxy",
              verifiedIdentity: "owner@example.test",
            },
          }
        : {}),
      ...(change === "device" ? { device: { deviceId: "different", key: "ab".repeat(32) } } : {}),
    });
    await add(
      cron,
      { ...input, schedule: { kind: "every", everyMs: 7_200_000 } },
      { operatorSource: { ...source, sourceRunId: "replacement", snapshot: replacement } },
    );
    expect((await storedJob(storePath, id)).operatorSource!.source).toEqual(before);
  },
);

it("requires the saved Shared owner lineage for executable redeclarations", async () => {
  const { cron, storePath } = await setup();
  const input = declaration({ agentId: "ops" });
  const capture = (
    rootPub: string,
    peer: string,
  ): NonNullable<CronAddOptions["operatorSource"]> => ({
    version: 1,
    kind: "gateway",
    agentId: "ops",
    sourceRunId: peer,
    snapshot: operatorRecoverySnapshotFixture("gateway-owner", "original", {
      openclawIdPrincipal: {
        kind: "owner",
        peerKey: `iroh:${peer.repeat(64)}`,
        authority: { clawId: "claw", rootPub, listedSeq: 1 },
      },
    }),
  });
  const { id } = await add(cron, input, { operatorSource: capture("original", "a") });
  const before = await storedJob(storePath, id);
  const executable = {
    ...input,
    payload: { kind: "agentTurn" as const, message: "changed instructions" },
  };
  await expect(
    add(cron, executable, { operatorSource: capture("different", "b") }),
  ).rejects.toThrow("original requester");
  expect(await storedJob(storePath, id)).toEqual(before);
  await add(cron, executable, { operatorSource: capture("original", "b") });
  expect((await storedJob(storePath, id)).payload).toMatchObject(executable.payload);
});

it.each(["script", "trigger"] as const)(
  "requires fresh requester authority for %s state redeclarations",
  async (kind) => {
    const { cron, storePath } = await setup();
    const input = declaration({
      agentId: "ops",
      ...(kind === "script"
        ? { payload: { kind: "script", script: "return trigger.state" } }
        : { trigger: { script: "return { fire: true }" } }),
      state: { triggerState: { instruction: "original" } },
    });
    const source: NonNullable<CronAddOptions["operatorSource"]> = {
      version: 1,
      kind: "gateway",
      agentId: "ops",
      sourceRunId: "original",
      snapshot: operatorRecoverySnapshotFixture("owner", "original"),
    };
    const { id } = await add(cron, input, { operatorSource: source });
    const before = await storedJob(storePath, id);
    const stateOnly = { ...input, state: { triggerState: { instruction: "changed" } } };
    expect(await add(cron, stateOnly)).toMatchObject({ updated: false });
    expect(await storedJob(storePath, id)).toEqual(before);
    const executable: CronJobCreate = {
      ...stateOnly,
      ...(kind === "script"
        ? { payload: { kind: "script", script: "return { changed: trigger.state }" } }
        : { trigger: { script: "return { fire: false }" } }),
    };
    await expect(add(cron, executable)).rejects.toThrow("original requester");
    await expect(
      add(cron, executable, {
        operatorSource: {
          ...source,
          snapshot: { ...source.snapshot, profileId: "different" },
        },
      }),
    ).rejects.toThrow("original requester");
    expect(await storedJob(storePath, id)).toEqual(before);
    await add(cron, executable, { operatorSource: source });
    expect((await storedJob(storePath, id)).state.triggerState).toEqual(
      stateOnly.state.triggerState,
    );
  },
);

it("keeps the first creator across declaration convergence and restart", async () => {
  const { cron: writer, storePath } = await setup();
  const sourceConversation = {
    sessionKey: "agent:ops:conversation",
    sessionId: "creating-session",
    lifecycleRevision: "generation-1",
  };
  const selections = [
    {
      skillId: "00000000-0000-4000-8000-000000000001",
      revision: "a".repeat(64),
      name: "s_report_00000000000040008000",
      ownerProfileId: "profile-ada",
    },
  ];
  const provenance = { createdActor: { type: "human", id: "profile-ada" }, sourceConversation };
  const created = await add(writer, declaration({ id: "reserved-id" }), {
    createdActor: { type: "human", source: "profile", id: "profile-ada" },
    sourceConversation,
    skillLibrarySelections: selections,
  });
  expect(created.job).toMatchObject(provenance);
  expect(
    await add(writer, declaration(), {
      sourceConversation: { ...sourceConversation, lifecycleRevision: "generation-2" },
    }),
  ).toMatchObject({ created: false, updated: false, job: { sourceConversation } });
  const converged = await add(writer, declaration({ displayName: "Updated report" }), {
    createdActor: { type: "human", source: "profile", id: "profile-bob" },
    sourceConversation: { sessionKey: "agent:ops:other", sessionId: "other-session" },
    skillLibrarySelections: [],
  });
  expectUpdate(converged, created.id, provenance);
  const retarget = { sessionKey: "agent:ops:other" };
  await expect(writer.update(created.id, retarget)).rejects.toThrow("original requester");
  await writer.update(created.id, retarget, {
    operatorSource: {
      version: 1,
      kind: "gateway",
      agentId: "ops",
      sourceRunId: "creator-retarget",
      snapshot: operatorRecoverySnapshotFixture("profile-ada", "creator", {
        scopes: ["operator.write"],
      }),
    },
    operatorSourceCaptured: true,
    operatorSourceExecutionRevision: resolveCronOperatorExecutionRevision({
      ...(await storedJob(storePath, created.id)),
      ...retarget,
    }),
  });
  writer.stop();
  const reader = createCronService(storePath, false);
  await expect(reader.readJob(created.id)).resolves.toMatchObject({
    id: "reserved-id",
    ...provenance,
    skillLibrarySelections: selections,
    declarationKey: "agent:ops:daily-report",
    displayName: "Updated report",
    owner: { agentId: "ops", sessionKey: "agent:ops:main" },
  });
  const job = await storedJob(storePath, created.id);
  expect(toPublicCronJob(job)).not.toHaveProperty("skillLibrarySelections");
  const session = {
    cfg: {},
    sessionKey: "agent:ops:cron:test",
    agentId: "ops",
    nowMs: Date.now(),
    forceNew: true,
    lifecycleTimestamps: {},
  };
  const first = resolveCronSession({
    ...session,
    store: {},
    skillLibrarySelections: job.skillLibrarySelections,
  });
  expect(first.sessionEntry.skillLibrarySelections).toEqual(selections);
});

it("keeps declaration-key uniqueness local to the caller visibility predicate", async () => {
  const { cron } = await setup();
  const key = "shared-key";
  const scopedAdd = (agentId: string, displayName = "Daily report") =>
    add(cron, declaration({ declarationKey: key, owner: { agentId }, displayName }), {
      matchesExisting: (job) => job.owner?.agentId === agentId,
    });
  const agentA = await scopedAdd("alpha");
  const agentB = await scopedAdd("beta");
  expect(agentB.id).not.toBe(agentA.id);
  await expect(cron.add(declaration({ declarationKey: key }))).rejects.toThrow(
    "ambiguous within caller scope",
  );
  const agentAUpdate = await scopedAdd("alpha", "Alpha report");
  expect(agentAUpdate).toMatchObject({
    created: false,
    updated: true,
    id: agentA.id,
    displayName: "Alpha report",
  });
  expect(await cron.list()).toHaveLength(2);
});

it.each(["ordinary update", "declarative convergence"] as const)(
  "persists trigger-state ownership transitions and explicit replacements through %s",
  async (mutationPath) => {
    const { cron, storePath } = await setup();
    type Transition = Parameters<typeof ownedDeclaration>[1];
    const script = 'return "replacement"';
    const nullState = { triggerState: null, triggerEvalCount: 0 };
    const timestamps = { lastTriggerEvalAtMs: 444, lastTriggerFireAtMs: 555 };
    const cases: Array<[string, TriggerStateOwner, TriggerStateOwner, Transition]> = [
      ["condition to script", "condition", "script", {}],
      ["script replacement", "script", "script", { script }],
      ["script removal", "script", "none", {}],
      ["same condition", "condition", "condition", { sameOwnerEdit: true }],
      ["same script", "script", "script", { sameOwnerEdit: true }],
      ["same absent owner", "none", "none", { sameOwnerEdit: true }],
      ["once made explicit false", "condition", "condition", { once: false, sameOwnerEdit: true }],
      ["once enabled", "condition", "condition", { once: true, sameOwnerEdit: true }],
      ["explicit null state", "condition", "condition", { script, state: nullState }],
      ["explicit timestamps", "condition", "script", { state: timestamps }],
    ];
    const expectedJobs: Array<{ id: string; state: CronJob["state"]; name: string }> = [];
    const stateFields = (state?: CronJob["state"]) => ({
      triggerState: state?.triggerState,
      triggerEvalCount: state?.triggerEvalCount,
      lastTriggerEvalAtMs: state?.lastTriggerEvalAtMs,
      lastTriggerFireAtMs: state?.lastTriggerFireAtMs,
      lastRunAtMs: state?.lastRunAtMs,
    });
    for (const [index, [name, previous, next, changes]] of cases.entries()) {
      const declarationKey = `trigger-owner:${index}`;
      const input = ownedDeclaration(previous, { declarationKey, state: retiredTriggerState });
      if (mutationPath === "ordinary update") {
        delete input.declarationKey;
      }
      const created = await cron.add(input);
      expect(created.state, `${name}: create preserves explicit state`).toMatchObject(
        retiredTriggerState,
      );
      const replacement = ownedDeclaration(next, { declarationKey, ...changes });
      if (mutationPath === "ordinary update") {
        await cron.update(created.id, {
          trigger: replacement.trigger ?? null,
          payload: replacement.payload,
          displayName: replacement.displayName,
          ...(changes.state ? { state: changes.state } : {}),
        });
      } else {
        await cron.add(replacement);
      }
      const expected = changes.sameOwnerEdit
        ? retiredTriggerState
        : { lastRunAtMs: 333, ...changes.state };
      const persisted = await storedJob(storePath, created.id);
      expect(stateFields(persisted?.state), `${name}: durable state`).toEqual(
        stateFields(expected),
      );
      expectedJobs.push({ id: created.id, state: expected, name });
    }
    cron.stop();
    const restarted = createCronService(storePath, false);
    for (const expected of expectedJobs) {
      expect(
        stateFields((await restarted.readJob(expected.id))?.state),
        `${expected.name}: restart`,
      ).toEqual(stateFields(expected.state));
    }
  },
);

it("rejects concurrent stale-owner updates across service instances sharing SQLite", async () => {
  const { cron: first, storePath } = await setup();
  const second = createCronService(storePath);
  await second.start();
  const input = (state: CronJobCreate["state"], script?: string) =>
    ownedDeclaration("condition", { declarationKey: "trigger-owner:concurrent", state, script });
  const guard = (revision: string) => (current: CronJob) => {
    if (resolveCronJobConfigRevision(current) !== revision) {
      throw new Error("revision conflict");
    }
  };
  const created = await add(first, input(retiredTriggerState));
  await second.readJob(created.id);
  const staleRevision = resolveCronJobConfigRevision(created.job);
  const replacementState = { triggerState: { owner: "replacement" }, triggerEvalCount: 23 };
  const commitGuard = vi.fn();
  await expect(
    first.add(input({ lastTriggerEvalAtMs: -1 }, 'return "invalid"'), { commitGuard }),
  ).rejects.toThrow("cron state.lastTriggerEvalAtMs must be a non-negative Date-valid integer");
  expect(commitGuard).not.toHaveBeenCalled();
  expect((await second.readJob(created.id))?.state).toMatchObject(retiredTriggerState);
  const [replacement, stale] = await Promise.allSettled([
    first.update(created.id, {
      trigger: { script: 'return "replacement"' },
      state: replacementState,
    }),
    second.updateWithPrecondition(
      created.id,
      {
        displayName: "Stale owner",
        trigger: { script: 'return "obsolete"' },
        state: { triggerState: { owner: "obsolete" }, triggerEvalCount: 99 },
      },
      guard(staleRevision),
    ),
  ]);
  expect(replacement.status).toBe("fulfilled");
  expect(stale).toMatchObject({ status: "rejected", reason: new Error("revision conflict") });
  const persisted = await second.readJob(created.id);
  expect(persisted).toMatchObject({ state: replacementState, displayName: "Daily report" });
  expect([persisted?.state.lastTriggerEvalAtMs, persisted?.state.lastTriggerFireAtMs]).toEqual([
    undefined,
    undefined,
  ]);
  expect(persisted?.trigger).toEqual({ script: 'return "replacement"' });
  await second.updateWithPrecondition(
    created.id,
    { displayName: "Current owner" },
    guard(resolveCronJobConfigRevision(persisted!)),
  );
  expect((await first.readJob(created.id))?.state).toMatchObject(replacementState);
});

it("rejects blank metadata and invalid or duplicate reserved ids", async () => {
  const { cron: writer } = await setup();
  const created = await add(writer, declaration({ id: "reserved-id" }), {
    enabledExplicit: true,
  });
  const invalid: Array<[Partial<CronJobCreate>, string]> = [
    [{ declarationKey: undefined, id: "  " }, "id must not be blank"],
    [{ declarationKey: undefined, id: created.id }, "already exists"],
    [{ displayName: "   " }, "displayName must not be blank"],
    ...["nested/job", "..\\job", "nul\0job"].map((id): [Partial<CronJobCreate>, string] => [
      { declarationKey: undefined, id },
      "invalid cron run job id",
    ]),
  ];
  for (const [input, error] of invalid) {
    await expect(writer.add(declaration(input))).rejects.toThrow(error);
  }
  await expect(writer.update(created.id, { displayName: "   " })).rejects.toThrow(
    "displayName must not be blank",
  );
});
