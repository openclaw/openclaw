import path from "node:path";
import { expect, vi } from "vitest";
import {
  bytesToBase64url,
  formatEd25519PublicKey,
  sha256,
  utf8,
  clientRecoveryEnrollmentForRequest,
  clientRecoveryPublicKey,
  createBrowserDevice,
  issueClientRecoveryKit,
  nativeMlDsa87,
  nativeRecoveryMlDsa87,
  proveClientRecoveryEnrollment,
  type ClientRecoveryContext,
} from "../../../packages/openclaw-id-protocol/src/index.js";
import { createDefaultDeps } from "../../cli/deps.js";
import {
  setRuntimeConfigSnapshot,
  clearRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import { admitScheduledOccurrence } from "../../cron/execution-context-admission.js";
import { CronService } from "../../cron/service.js";
import { makeCronStreamOperatorSnapshot } from "../../cron/stream-sandbox.test-support.js";
import type { CronJobCreate } from "../../cron/types.js";
import * as workerAdmission from "../../infra/sqlite-worker-operation-admission.js";
import { sqliteWorkerOwnerProbe } from "../../infra/sqlite-worker-owner-probe.test-support.js";
import { stateTest } from "../../plugin-state/plugin-state-fixtures.test-support.js";
import { closeOpenClawStateDatabaseAsync } from "../../state/openclaw-state-db-cache.js";
import * as stateWriter from "../../state/openclaw-state-worker-store.js";
import { ensureCanonicalGatewayOwnerProfile } from "../../state/user-profile-writes.js";
import { createTestGatewayScheduler } from "../../test-utils/gateway-scheduler-clock.js";
import { restoreCronOperatorSource } from "../cron-operator-source.js";
import { recoveryFixture } from "../operator-run-recovery.test-support.js";
import { createLazyGatewayCronState } from "../server-cron-lazy.js";
import { createContext } from "../server-plugin-in-process-dispatch.test-support.js";
import { createOpenClawIdAuthority } from "./authority.js";
import { readStoredClaw, writeStoredClaw } from "./claw-store.js";
import {
  scheduleLineageOfBinding,
  type ClientRecoveryTrustSource,
} from "./client-recovery-operations.js";
import { createOpenClawIdService } from "./service.js";
import { setOpenClawIdTunnelPrincipalLookup } from "./tunnel-principal.js";

const it = stateTest("openclaw-id-client-recovery");
const digest = (n: number) => bytesToBase64url(new Uint8Array(32).fill(n));
async function provision(
  role: ClientRecoveryContext["role"],
  generation = 1,
  rootPin = digest(generation),
) {
  const identity = {
    role,
    accountId: role,
    generation: `g${generation}`,
    rootPin,
    clawId: "claw",
  };
  const kit = await issueClientRecoveryKit(identity);
  const registration = {
    ...identity,
    bindingDigest: digest(generation + 2),
    grantId: `${role}-${generation}`,
    recoveryKey: await clientRecoveryPublicKey(kit, identity, nativeRecoveryMlDsa87),
  };
  const grant = { role, accountId: role, grantId: registration.grantId, scopeDigest: digest(10) };
  return { kit, registration, grant };
}

async function setup(
  scheduler?: () => CronService | undefined,
  approvedOwner?: Awaited<ReturnType<typeof provision>>,
) {
  const owner = approvedOwner ?? (await provision("owner"));
  const member = await provision("member");
  const connection = {};
  let account = owner;
  const source: ClientRecoveryTrustSource = {
    authenticatedAccount: (caller) =>
      caller === connection ? account.registration.accountId : null,
    approvedRegistration: (id) =>
      id === account.registration.accountId ? account.registration : null,
    liveGrant: () => account.grant,
    approvedReset: () => null,
    publishedReset: () => false,
    notifyOwners: async () => false,
  };
  const store = { read: readStoredClaw, write: writeStoredClaw, clientRecovery: source };
  const open = async () => {
    const authority = createOpenClawIdAuthority(store, undefined, undefined, scheduler);
    await authority.load();
    return authority;
  };
  const authority = await open();
  const recovery = authority.clientRecovery;
  expect(await recovery.register("member")).toBe(false);
  expect(await recovery.register("owner")).toBe(true);
  async function request() {
    const { signer } = await createBrowserDevice(nativeMlDsa87);
    expect(await recovery.prepare({}, signer.keys)).toBeNull();
    const pending = await recovery.prepare(connection, signer.keys);
    if (!pending) {
      throw new Error("expected a request");
    }
    const proof = await proveClientRecoveryEnrollment(
      account.kit,
      await clientRecoveryEnrollmentForRequest(pending),
      signer,
      nativeRecoveryMlDsa87,
    );
    return { pending, proof };
  }
  return {
    connection,
    source,
    owner,
    member,
    open,
    authority,
    recovery,
    request,
    asMember: () => {
      account = member;
    },
  };
}

it("reopens a pending member request and atomically installs one pair and owner notice", async ({
  state,
}) => {
  state.applyEnv();
  const { source, connection, member, open, asMember, recovery, request } = await setup();
  asMember();
  expect(await recovery.register("member")).toBe(true);
  const { pending, proof } = await request();
  await closeOpenClawStateDatabaseAsync();
  const reopened = await open();
  const changed = vi.fn();
  reopened.onPeopleChanged(changed);
  const complete = () => reopened.clientRecovery.complete(connection, pending.operationId, proof);
  expect(await reopened.clientRecovery.complete({}, pending.operationId, proof)).toBe(false);
  expect(
    await reopened.clientRecovery.complete(connection, pending.operationId, proof.device),
  ).toBe(false);
  const grant = { ...member.grant };
  member.grant.grantId = "rejoined";
  expect(await complete()).toBe(false);
  member.grant = grant;
  expect(await Promise.all([complete(), complete()])).toEqual([true, false]);
  expect(changed).toHaveBeenCalledTimes(1);
  await closeOpenClawStateDatabaseAsync();
  const restored = await open();
  expect(await restored.clientRecovery.complete(connection, pending.operationId, proof)).toBe(
    false,
  );
  expect(await restored.clientRecovery.prepare(connection, pending.keys)).toBeNull();
  const record = restored.current();
  expect(record?.authority).toBeNull();
  expect(record?.client_trust?.subjects[1]).toMatchObject({
    registration: member.registration,
    pending: null,
    devices: [
      { keys: pending.keys, scopeDigest: pending.scopeDigest, operationId: pending.operationId },
    ],
  });
  expect(record?.client_trust?.notices).toEqual([
    { type: "notify_owners", event: "kit_used", ref: pending.operationId },
  ]);
  expect(JSON.stringify(record)).not.toContain("secret");
  await restored.clientRecovery.deliverOwnerNotices();
  expect(restored.current()?.client_trust?.notices).toHaveLength(1);
  const notify = vi.fn(async () => true);
  source.notifyOwners = notify;
  await restored.clientRecovery.deliverOwnerNotices();
  expect(notify).toHaveBeenCalledWith("claw", {
    type: "notify_owners",
    event: "kit_used",
    ref: pending.operationId,
  });
  expect((await readStoredClaw())?.client_trust?.notices).toEqual([]);
});

function previewService(authority: ReturnType<typeof createOpenClawIdAuthority>, stateDir: string) {
  return createOpenClawIdService({
    createAuthority: async () => authority,
    getStateDir: () => stateDir,
    getConfig: () => undefined,
    getGatewayServer: () => undefined,
    log: { info() {}, warn() {} },
    scheduledWorkImpact: () => {
      throw new Error("unexpected v1 inventory");
    },
  });
}

function resetCron(
  stateDir: string,
  scheduler: ReturnType<typeof createTestGatewayScheduler>,
  resumeOpenClawIdSuspension?: () => Promise<void>,
  runIsolatedAgentJob?: ConstructorParameters<typeof CronService>[0]["runIsolatedAgentJob"],
  retiringOpenClawIdLineage?: ConstructorParameters<
    typeof CronService
  >[0]["retiringOpenClawIdLineage"],
) {
  return new CronService({
    scheduler,
    storePath: path.join(stateDir, "cron", "jobs.json"),
    cronEnabled: true,
    defaultAgentId: "main",
    log: { debug() {}, info() {}, warn() {}, error() {} },
    enqueueSystemEvent() {},
    admitScheduledOccurrence: ({ job }) =>
      admitScheduledOccurrence({ cfg: {}, job, agentId: "main", trigger: "cron" }),
    runIsolatedAgentJob: runIsolatedAgentJob ?? (async () => ({ status: "ok" })),
    resumeOpenClawIdSuspension,
    retiringOpenClawIdLineage,
  });
}

it("keeps a committed reset closed across restart until exact successor publication", async ({
  state,
}) => {
  state.applyEnv();
  const scheduler = createTestGatewayScheduler();
  let cron = resetCron(state.stateDir, scheduler);
  try {
    const { source, connection, owner, open, recovery, request, authority } = await setup(
      () => cron,
    );
    const first = await request();
    expect(await recovery.complete(connection, first.pending.operationId, first.proof)).toBe(true);
    const { pending, proof } = await request();
    const next = await provision("owner", 2);
    const trust = authority.current()!.client_trust!;
    const reset = {
      operationId: "reset-1",
      predecessor: trust.binding,
      predecessorRevision: trust.revision,
      predecessorDigest: trust.digest,
      successor: next.registration,
    };
    source.approvedReset = () => ({ ...reset, predecessorRevision: 0 });
    expect(await recovery.commitReset()).toBe(false);
    source.approvedReset = () => reset;
    await expect(recovery.commitReset()).rejects.toThrow(/current automation inventory/);
    await cron.status();
    expect(await recovery.commitReset()).toBe(true);
    expect(recovery.status()?.suspension).toEqual({ enabled: 0, disabled: 0, stopRequested: 0 });
    cron.stop();
    await cron.waitForIdle();
    await closeOpenClawStateDatabaseAsync();
    const reopened = await open();
    const api = reopened.clientRecovery;
    const service = previewService(reopened, state.stateDir);
    try {
      expect(await service.resetImpact("local_operator")).toMatchObject({
        ok: false,
        code: "reset_pending",
      });
    } finally {
      await service.stop();
    }
    cron = resetCron(state.stateDir, scheduler, api.resumeSuspension);
    await cron.start();
    expect(api.status()).toMatchObject({ generation: "g2", pendingResetOperationId: "reset-1" });
    expect(reopened.current()?.client_trust?.pendingReset).toMatchObject({
      predecessor: trust.binding,
      predecessorDigest: trust.digest,
      predecessorRevision: trust.revision,
    });
    expect(reopened.current()?.client_trust?.subjects).toEqual([
      { registration: next.registration, pending: null, devices: [] },
    ]);
    expect(await api.complete(connection, pending.operationId, proof)).toBe(false);
    expect(await api.commitReset()).toBe(false);
    expect(await api.confirmPublication()).toBe(false);
    owner.grant = next.grant;
    expect(await api.prepare(connection, pending.keys)).toBeNull();
    source.publishedReset = (id, binding) =>
      id === reset.operationId && binding.bindingDigest === next.registration.bindingDigest;
    expect(await api.confirmPublication()).toBe(true);
    cron.stop();
    await cron.waitForIdle();
    await closeOpenClawStateDatabaseAsync();
    const published = (await open()).clientRecovery;
    expect(published.status()?.pendingResetOperationId).toBeUndefined();
    expect(await published.complete(connection, pending.operationId, proof)).toBe(false);
    expect(await published.prepare(connection, pending.keys)).toMatchObject({
      generation: "g2",
      recoveryKey: next.registration.recoveryKey,
    });
  } finally {
    cron.stop();
    await scheduler.stop();
  }
});

it("keeps the pending request and installs no device or notice on grant loss at writer admission", async ({
  state,
}) => {
  state.applyEnv();
  const { source, connection, recovery, request } = await setup();
  const { pending, proof } = await request();
  const before = await readStoredClaw();
  const dispatch = sqliteWorkerOwnerProbe.command(stateWriter, async (command, args, scope) => {
    if (command.type === "pluginState.replace") {
      source.liveGrant = () => null;
    }
    return scope.execute(command, args);
  });
  try {
    await expect(recovery.complete(connection, pending.operationId, proof)).rejects.toThrow();
    expect(await readStoredClaw()).toEqual(before);
  } finally {
    dispatch.mockRestore();
  }
});

it("replaces only a rejoined member's independently approved grant and key", async ({ state }) => {
  state.applyEnv();
  const { connection, member, asMember, recovery, request, open } = await setup();
  asMember();
  expect(await recovery.register("member")).toBe(true);
  const first = await request();
  expect(await recovery.complete(connection, first.pending.operationId, first.proof)).toBe(true);
  const { pending, proof } = await request();
  const fresh = await provision("member");
  member.registration.grantId = "rejoined";
  member.grant.grantId = "rejoined";
  expect(await recovery.register("member")).toBe(false);
  member.registration.recoveryKey = fresh.registration.recoveryKey;
  member.grant.grantId = "different";
  expect(await recovery.register("member")).toBe(false);
  member.grant.grantId = "rejoined";
  expect(await recovery.register("member")).toBe(true);
  await closeOpenClawStateDatabaseAsync();
  const restored = await open();
  expect(restored.current()?.client_trust?.subjects[1]).toEqual({
    registration: member.registration,
    devices: [],
    pending: null,
  });
  expect(await restored.clientRecovery.complete(connection, pending.operationId, proof)).toBe(
    false,
  );
  const { signer } = await createBrowserDevice(nativeMlDsa87);
  expect(await restored.clientRecovery.prepare(connection, signer.keys)).toMatchObject({
    grantId: "rejoined",
    recoveryKey: fresh.registration.recoveryKey,
  });
});

const timer: CronJobCreate = {
  name: "timer",
  agentId: "main",
  enabled: true,
  schedule: { kind: "every", everyMs: 3600000 },
  sessionTarget: "isolated",
  wakeMode: "now",
  payload: { kind: "agentTurn", message: "keep" },
  delivery: { mode: "none" },
};

function addRemote(
  cron: CronService,
  lineage: import("./schedule-lineage.js").GenerationLineage,
  enabled = true,
) {
  return cron.add(
    { ...timer, enabled },
    {
      operatorSource: {
        kind: "gateway",
        version: 1,
        agentId: "main",
        sourceRunId: "original",
        snapshot: makeCronStreamOperatorSnapshot({
          openclawIdPrincipal: {
            kind: "owner",
            peerKey: `iroh:${"12".repeat(32)}`,
            authority: { ...lineage, grantId: "owner-1" },
          },
        }),
      },
    },
  );
}

it("recovers a reset interrupted at scheduler commit before starting timers, without touching local jobs", async ({
  state,
}) => {
  state.applyEnv();
  const scheduler = createTestGatewayScheduler();
  let cron!: CronService;
  const executed = vi.fn(async () => ({ status: "ok" as const }));
  let installed = true;
  try {
    const { source, authority, recovery, open } = await setup(() => (installed ? cron : undefined));
    cron = resetCron(
      state.stateDir,
      scheduler,
      recovery.resumeSuspension,
      executed,
      () => authority.current()?.client_trust?.pendingReset?.lineage,
    );
    const trust = authority.current()!.client_trust!;
    const next = await provision("owner", 2);
    const lineage = {
      v: 2,
      clawId: trust.binding.clawId,
      generation: trust.binding.generation,
    } as const;
    const local = await cron.add(timer);
    const remote = await addRemote(cron, lineage);
    await cron.start();
    source.approvedReset = () => ({
      operationId: "reset-2",
      predecessor: trust.binding,
      predecessorRevision: trust.revision,
      predecessorDigest: trust.digest,
      successor: next.registration,
    });
    source.publishedReset = () => true;
    const admission = sqliteWorkerOwnerProbe.admission(workerAdmission, (request, grant, admit) => {
      if (request.stage === "commit" && recovery.status()?.pendingResetOperationId) {
        installed = false;
      }
      return admit(request, grant);
    });
    try {
      await expect(recovery.commitReset()).rejects.toThrow(/scheduler changed/);
    } finally {
      admission.mockRestore();
    }
    expect((await readStoredClaw())?.client_trust?.pendingReset).toMatchObject({
      lineage,
      operationId: "reset-2",
      storeKey: cron.getStoreKey(),
    });
    expect(await recovery.confirmPublication()).toBe(false);
    expect((await cron.readJob(remote.id))?.enabled).toBe(true);
    expect(await cron.run(remote.id, "force")).toMatchObject({ ran: false, reason: "disabled" });
    expect(executed).not.toHaveBeenCalled();
    expect(await cron.run(local.id, "force")).toMatchObject({ ran: true });
    expect(executed).toHaveBeenCalledTimes(1);
    cron.stop();
    await cron.waitForIdle();
    await closeOpenClawStateDatabaseAsync();
    const reopened = (await open()).clientRecovery;
    source.approvedReset = () => null;
    cron = resetCron(state.stateDir, scheduler, reopened.resumeSuspension);
    await expect(cron.start()).rejects.toThrow(/suspension pending/);
    await expect(cron.run(remote.id, "force")).rejects.toThrow(/suspension pending/);
    installed = true;
    const interrupted = sqliteWorkerOwnerProbe.command(
      stateWriter,
      async (command, args, scope) => {
        if (command.type === "pluginState.replace") {
          throw new Error("interrupted before receipt");
        }
        return scope.execute(command, args);
      },
    );
    try {
      await expect(cron.start()).rejects.toMatchObject({
        cause: { message: "interrupted before receipt" },
      });
    } finally {
      interrupted.mockRestore();
    }
    expect((await cron.readJob(remote.id))?.enabled).toBe(false);
    expect(await reopened.confirmPublication()).toBe(false);
    cron.stop();
    await cron.waitForIdle();
    await closeOpenClawStateDatabaseAsync();
    const cfg = {
      cron: { enabled: true },
      agents: { defaults: { workspace: path.join(state.stateDir, "workspace") } },
    };
    setRuntimeConfigSnapshot(cfg);
    const context = createContext([], () => cfg);
    context.resolveGatewayContext = () => context;
    context.cron = createLazyGatewayCronState({
      scheduler,
      storePath: path.join(state.stateDir, "cron", "jobs.json"),
      cfg,
      deps: createDefaultDeps(),
      broadcast: () => {},
      resolveGatewayContext: () => context,
    }).cron;
    context.openclawIdService = createOpenClawIdService({
      getConfig: () => undefined,
      getStateDir: () => state.stateDir,
      getGatewayServer: () => undefined,
      log: { info() {}, warn() {} },
      resetScheduler: () => context.cron,
    });
    try {
      await context.cron.start();
      expect((await readStoredClaw())?.client_trust?.pendingReset?.suspension).toEqual({
        enabled: 1,
        disabled: 0,
        stopRequested: 0,
      });
      expect(context.cron.getJob(remote.id)).toMatchObject({
        enabled: false,
        openClawIdSuspension: { ...lineage, wasEnabled: true },
      });
      expect(context.cron.getJob(local.id)).toMatchObject({ enabled: true, name: local.name });
    } finally {
      await context.cron.stopAndDrain?.();
      await context.openclawIdService.stop();
      clearRuntimeConfigSnapshot();
    }
  } finally {
    cron?.stop();
    await scheduler.stop();
  }
});

it("reports active stop requests until the retiring run has actually settled", async ({
  state,
}) => {
  state.applyEnv();
  const scheduler = createTestGatewayScheduler();
  const entered = Promise.withResolvers<AbortSignal>();
  const finish = Promise.withResolvers<void>();
  const cron = resetCron(state.stateDir, scheduler, undefined, async ({ abortSignal }) => {
    if (!abortSignal) {
      throw new Error("missing stop signal");
    }
    entered.resolve(abortSignal);
    await finish.promise;
    return { status: "error", error: "stopped" };
  });
  try {
    const { source, recovery, authority } = await setup(() => cron);
    const trust = authority.current()!.client_trust!;
    const next = await provision("owner", 2);
    const remote = await addRemote(cron, { v: 2, clawId: "claw", generation: "g1" }, false);
    const run = cron.run(remote.id, "force");
    const signal = await Promise.race([
      entered.promise,
      run.then(() => {
        throw new Error("job did not start");
      }),
    ]);
    source.approvedReset = () => ({
      operationId: "active-reset",
      predecessor: trust.binding,
      predecessorRevision: trust.revision,
      predecessorDigest: trust.digest,
      successor: next.registration,
    });
    source.publishedReset = () => true;
    expect(await recovery.commitReset()).toBe(true);
    expect(signal.aborted).toBe(true);
    expect(recovery.status()?.suspension).toEqual({ enabled: 0, disabled: 1, stopRequested: 1 });
    expect(await recovery.confirmPublication()).toBe(false);
    finish.resolve();
    await run;
    await recovery.resumeSuspension();
    expect(recovery.status()?.suspension?.stopRequested).toBe(0);
    expect(await recovery.confirmPublication()).toBe(true);
  } finally {
    finish.resolve();
    cron.stop();
    await scheduler.stop();
  }
});

it("previews a v2-only claw without treating recovery registrations as the complete inventory", async ({
  state,
}) => {
  state.applyEnv();
  const scheduler = createTestGatewayScheduler();
  const cron = resetCron(state.stateDir, scheduler);
  const { authority, source, owner, member, connection, asMember, recovery, request } = await setup(
    () => cron,
  );
  const service = previewService(authority, state.stateDir);
  try {
    const first = await request();
    expect(await recovery.complete(connection, first.pending.operationId, first.proof)).toBe(true);
    asMember();
    expect(await recovery.register("member")).toBe(true);
    const second = await request();
    expect(await recovery.complete(connection, second.pending.operationId, second.proof)).toBe(
      true,
    );
    const { pending } = await request();
    const binding = authority.current()!.client_trust!.binding;
    source.liveGrant = (_, id) =>
      id === owner.registration.accountId ? owner.grant : member.grant;
    const before = structuredClone(authority.current());
    expect(before?.authority).toBeNull();
    expect(before?.binding).toBeNull();
    const preview = () => service.resetImpact("local_operator");
    const inventory = vi.fn(() => ({
      hostname: "synthetic.example.test",
      members: 4,
      ownerDevices: 3,
      memberDevices: 5,
      nodes: 2,
      openInvites: 0,
      pendingApprovals: 1,
    }));
    source.resetInventory = inventory;
    for (const channel of ["mailbox", "tunnel", undefined] as const) {
      expect(await service.resetImpact(channel)).toMatchObject({
        ok: false,
        code: "not_local_operator",
      });
    }
    expect(inventory).not.toHaveBeenCalled();
    await addRemote(cron, { v: 2, clawId: binding.clawId, generation: binding.generation });
    await addRemote(cron, { v: 2, clawId: binding.clawId, generation: "other" }, false);
    const result = await preview();
    expect(inventory).toHaveBeenCalledWith(binding, expect.any(Number));
    expect(result).toEqual({
      claw_id: "claw",
      hostname: "synthetic.example.test",
      members: 4,
      ownerDevices: 3,
      memberDevices: 5,
      nodes: 2,
      openInvites: 0,
      pendingApprovals: 1,
      recovery: {
        ownerKits: 1,
        memberKits: 1,
        ownerDevices: 1,
        memberDevices: 1,
        pendingRequests: 1,
      },
      scheduledWork: { enabled: 1, disabled: 0 },
    });
    const clock = vi.spyOn(Date, "now").mockReturnValue(pending.expiresAtMs);
    try {
      expect(await preview()).toMatchObject({ recovery: { pendingRequests: 0 } });
    } finally {
      clock.mockRestore();
    }
    member.grant.scopeDigest = digest(14);
    expect(await preview()).toMatchObject({
      recovery: { memberKits: 1, memberDevices: 0, pendingRequests: 0 },
    });
    member.grant.grantId = "rejoined";
    expect(await preview()).toMatchObject({
      recovery: { ownerKits: 1, ownerDevices: 1, memberKits: 0, memberDevices: 0 },
    });
    source.resetInventory = () => null;
    expect(await preview()).toMatchObject({
      members: null,
      nodes: null,
      scheduledWork: { enabled: 1, disabled: 0 },
    });
    expect(authority.current()).toEqual(before);
    expect(await readStoredClaw()).toMatchObject(before!);
  } finally {
    await service.stop();
    cron.stop();
    await scheduler.stop();
  }
});

it("distinguishes an unavailable v2 trust owner from an empty inventory after restart", async ({
  state,
}) => {
  state.applyEnv();
  await setup();
  await closeOpenClawStateDatabaseAsync();
  const authority = createOpenClawIdAuthority();
  await authority.load();
  const service = previewService(authority, state.stateDir);
  try {
    expect(await service.resetImpact("local_operator")).toEqual({
      claw_id: "claw",
      hostname: null,
      members: null,
      ownerDevices: null,
      memberDevices: null,
      nodes: null,
      openInvites: null,
      pendingApprovals: null,
      recovery: null,
      scheduledWork: null,
    });
  } finally {
    await service.stop();
  }
});

it("retains a scheduled grant across a jointly signed key change but not a new generation", async ({
  state,
}) => {
  state.applyEnv();
  const config = {
    gateway: { openclawId: { enabled: true } },
    agents: { defaults: { workspace: path.join(state.stateDir, "workspace") } },
  };
  setRuntimeConfigSnapshot(config);
  const scheduler = createTestGatewayScheduler();
  let cron = resetCron(state.stateDir, scheduler);
  const originalKey = await nativeMlDsa87.generate();
  const replacementKey = await nativeMlDsa87.generate();
  const pin = bytesToBase64url(await sha256(originalKey.publicKey));
  const owner = await provision("owner", 1, pin);
  const original = {
    clawId: owner.registration.clawId,
    generation: owner.registration.generation,
    rootPin: pin,
    bindingDigest: owner.registration.bindingDigest,
  };
  const peerKey = `iroh:${"7c".repeat(32)}`;
  let verified = original;
  let grantId = owner.grant.grantId;
  const principal = () => ({
    kind: "owner" as const,
    peerKey,
    authority: { ...scheduleLineageOfBinding(verified), grantId },
  });
  setOpenClawIdTunnelPrincipalLookup((key) => (key === peerKey ? principal() : undefined));
  const context = createContext([], () => config);
  context.resolveGatewayContext = () => context;
  context.cron = cron;
  try {
    const profile = await ensureCanonicalGatewayOwnerProfile("Synthetic owner");
    const fixture = await recoveryFixture(state.stateDir, profile.id, {
      config,
      context,
      openclawIdPrincipal: principal(),
    });
    const job = await cron.add(timer, {
      operatorSource: {
        kind: "gateway",
        version: 1,
        agentId: "main",
        sourceRunId: "captured",
        snapshot: fixture.snapshot,
      },
    });
    const stream = await cron.add(
      { ...timer, enabled: false, schedule: { kind: "stream", command: ["echo"] } },
      { streamOperatorSource: fixture.snapshot },
    );
    const local = await cron.add(timer);
    const unrelated = await addRemote(cron, {
      v: 2,
      clawId: original.clawId,
      generation: "different",
    });
    const legacyRoot = await crypto.subtle.generateKey("Ed25519", false, ["sign", "verify"]);
    const rootPub = formatEd25519PublicKey(
      new Uint8Array(await crypto.subtle.exportKey("raw", legacyRoot.publicKey)),
    );
    const legacy = await cron.add(timer, {
      operatorSource: {
        kind: "gateway",
        version: 1,
        agentId: "main",
        sourceRunId: "v1",
        snapshot: makeCronStreamOperatorSnapshot({
          openclawIdPrincipal: {
            kind: "owner",
            peerKey,
            authority: { clawId: original.clawId, rootPub, listedSeq: 1 },
          },
        }),
      },
    });
    const nextPub = bytesToBase64url(replacementKey.publicKey);
    expect(nextPub).toHaveLength(3456);
    const change = utf8(JSON.stringify({ previous: original, nextPub }));
    for (const signer of [originalKey, replacementKey]) {
      const signature = await nativeMlDsa87.sign(signer.handle, change);
      expect(await nativeMlDsa87.verify(signer.publicKey, change, signature)).toBe(true);
    }
    const upgraded = await provision(
      "owner",
      1,
      bytesToBase64url(await sha256(replacementKey.publicKey)),
    );
    upgraded.registration.bindingDigest = bytesToBase64url(await sha256(change));
    const { source, authority, open } = await setup(() => cron, upgraded);
    verified = authority.current()!.client_trust!.binding;
    expect(verified.rootPin).not.toBe(original.rootPin);
    expect(verified.generation).toBe(original.generation);
    expect(upgraded.grant.grantId).toBe(grantId);
    cron.stop();
    await cron.waitForIdle();
    await closeOpenClawStateDatabaseAsync();
    cron = resetCron(state.stateDir, scheduler);
    context.cron = cron;
    const restored = await open();
    expect(restored.current()?.client_trust?.binding).toEqual(verified);
    const saved = await cron.readJob(job.id);
    if (!saved) {
      throw new Error("job disappeared");
    }
    expect(saved.operatorSource?.source.snapshot.openclawIdPrincipal).toEqual(principal());
    expect(JSON.stringify(saved)).not.toContain(pin);
    expect(JSON.stringify(saved)).not.toContain(bytesToBase64url(originalKey.publicKey));
    const restore = () =>
      restoreCronOperatorSource({
        job: saved,
        context,
        deliveryAttemptFence: null,
        sourceGuard() {},
      });
    const admitted = await restore();
    expect(admitted).toBeDefined();
    admitted?.release();
    grantId = "replacement-grant";
    await expect(restore()).rejects.toThrow();
    grantId = owner.grant.grantId;
    const service = previewService(restored, state.stateDir);
    try {
      expect(await service.resetImpact("local_operator")).toMatchObject({
        scheduledWork: { enabled: 1, disabled: 1 },
      });
    } finally {
      await service.stop();
    }
    const trust = restored.current()!.client_trust!;
    const successor = await provision("owner", 2);
    source.approvedReset = () => ({
      operationId: "reset-keys",
      predecessor: trust.binding,
      predecessorRevision: trust.revision,
      predecessorDigest: trust.digest,
      successor: successor.registration,
    });
    expect(await restored.clientRecovery.commitReset()).toBe(true);
    verified = restored.current()!.client_trust!.binding;
    setOpenClawIdTunnelPrincipalLookup((key) => (key === peerKey ? principal() : undefined));
    await expect(fixture.restore()).rejects.toThrow();
    for (const id of [job.id, stream.id]) {
      expect(await cron.readJob(id)).toMatchObject({
        enabled: false,
        openClawIdSuspension: { v: 2, clawId: original.clawId, generation: original.generation },
      });
    }
    for (const id of [local.id, unrelated.id, legacy.id]) {
      expect(await cron.readJob(id)).toMatchObject({ enabled: true });
    }
  } finally {
    setOpenClawIdTunnelPrincipalLookup(undefined);
    cron.stop();
    await scheduler.stop();
    clearRuntimeConfigSnapshot();
  }
});
