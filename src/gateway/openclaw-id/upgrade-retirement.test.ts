import { expect, it, vi } from "vitest";
import { createTestOperatorAuthority } from "../../agents/admitted-run-context.test-support.js";
import { addSession, deleteSession, markExited } from "../../agents/bash-process-registry.js";
import { createProcessSessionFixture } from "../../agents/bash-process-registry.test-helpers.js";
import { resolveCronJobConfigRevision } from "../../cron/config-revision.js";
import { resolveCronOperatorExecutionRevision } from "../../cron/service/jobs-tool-policy.js";
import { countOpenClawIdJobs } from "../../cron/service/openclaw-id-impact.js";
import { planCronJobMutation } from "../../cron/store/job-mutations.js";
import { makeCronStreamOperatorSnapshot } from "../../cron/stream-sandbox.test-support.js";
import type { CronStoredJob } from "../../cron/types.js";
import { createExecRequestOwner } from "../../infra/exec-request-context.js";
import { createContext } from "../server-plugin-in-process-dispatch.test-support.js";
import type { ClientTrust, ResetScheduler } from "./client-trust.js";
import { linkedClaw, nowSeconds } from "./openclaw-id.test-support.js";
import { createOpenClawIdRemovalEffects } from "./removal-effects.js";
import type { OpenClawIdEffects } from "./service.js";
import {
  formerPeople,
  formerPeopleProgress,
  quiescePredecessor,
  retirePredecessor,
  upgradeImpact,
} from "./upgrade-retirement.js";

const node = `iroh:${"a7".repeat(32)}` as const;
const member = `iroh:${"b8".repeat(32)}` as const;
const orphan = `iroh:${"c9".repeat(32)}` as const;

const readProfiles = async () => ({
  alex: { id: "alex", displayName: null, email: null, effectiveRole: "reader" },
});

async function fixture() {
  const claw = await linkedClaw();
  const record = structuredClone(claw.authority.current()!);
  const state = record.authority!;
  const now = nowSeconds();
  state.nodes[node] = {
    label: "office",
    listed_seq: 1,
    added_by: "root",
    last_seen: now,
    description: { display_name: "Laptop", platform: "linux", commands: [], caps: [] },
  };
  state.members.alex = { role: "operator", peer_keys: [member], last_seen: {} };
  const cap = {
    claw_id: claw.clawId,
    invite_id: "invite",
    label: "Alex",
    created_at: now,
    expires_at: now + 60,
    secret_hash: "private",
  };
  state.invites.invite = {
    cap: {
      ...cap,
      role: "operator",
      single_use: true,
      audience: { kind: "email", value: "private@example.test" },
    },
    proof_key: "private",
    status: "consumed",
    pending: null,
    approved: { account_id: "alex", device_pub: claw.cert.body.device_pub, peer_key: member },
  };
  const open = {
    cap,
    status: "open",
    proof_key: "private",
    created_by: "root",
    pending: null,
  } as const;
  state.node_invites = {
    open,
    expired: { ...open, cap: { ...cap, expires_at: now } },
    pending: {
      ...open,
      status: "pending",
      pending: { peer_key: orphan, requested_at: now, description: state.nodes[node].description },
    },
  };
  record.token_bindings = [
    { device_id: "browser", role: "operator", peer_key: orphan, bound_at: now },
  ];
  return { record, owner: claw.w1 };
}

function removalEffects() {
  return {
    captureConnections: vi.fn(() => ["remote"]),
    stopPredecessorWork: vi.fn(async () => ({ status: "stopped" as const })),
    closeConnections: vi.fn(),
    revokeDeviceTokens: async <T>(tokens: readonly T[]) => [...tokens],
    removeNodePairings: vi.fn(async () => {}),
  } satisfies OpenClawIdEffects;
}

it("retains only reconnect labels, member IDs and roles, and outstanding invite counts", async () => {
  const { record } = await fixture();
  expect(await formerPeople(record, readProfiles)).toEqual({
    ownerDevices: [{ label: "phone" }],
    members: [{ accountId: "alex", label: "Alex", role: "reader" }],
    nodes: [{ name: "Laptop" }],
    pendingInvites: 2,
  });
  expect(await upgradeImpact(record, undefined)).toEqual({
    ownerDevices: 1,
    members: 1,
    nodes: 1,
    pendingInvites: 2,
    automations: null,
  });
});

it("leaves Gateway roles the ID protocol cannot carry unassigned", async () => {
  const { record } = await fixture();
  const custom = async () => ({
    alex: { id: "alex", displayName: null, email: null, effectiveRole: "TeamLead" },
  });
  expect((await formerPeople(record, custom)).members).toEqual([
    { accountId: "alex", label: "Alex", role: null },
  ]);
});

it("omits the peerless local Control UI certificate even with a remote device's label", async () => {
  const { record } = await fixture();
  const [local] = Object.values(record.authority!.owner_devices);
  local!.cert.body.peer_keys = [];
  expect((await formerPeople(record, readProfiles)).ownerDevices).toEqual([]);
  expect(await upgradeImpact(record, undefined)).toMatchObject({ ownerDevices: 0 });
});

it("projects current grants and enrollments without carrying keys or counting a device twice", async () => {
  const { record } = await fixture();
  const snapshot = await formerPeople(record, readProfiles);
  snapshot.ownerDevices.push({ label: "tablet" }, { label: "tablet" });
  snapshot.nodes.push({ name: "Laptop" });
  const before = structuredClone(snapshot);
  const binding = { clawId: "new", generation: "g", rootPin: "pin", bindingDigest: "digest" };
  const device = {
    keys: { ed25519: "ed", mlDsa87: "pq" },
    peerKey: orphan,
    scopeDigest: "scope",
    operationId: "op",
    enrolledAtMs: 1000,
  };
  const registration = { ...binding, grantId: "grant", recoveryKey: "kit" };
  const trust: ClientTrust = {
    binding,
    publicBinding: null,
    revision: 1,
    digest: "digest",
    notices: [],
    subjects: [
      {
        registration: { ...registration, accountId: "owner", role: "owner" },
        devices: [{ ...device, label: "tablet" }],
        pending: null,
      },
    ],
    nodes: [
      {
        ...device,
        nodeId: "node",
        grantId: "nodeGrant",
        keyId: "key",
        peerKey: node,
        description: record.authority!.nodes[node]!.description,
      },
    ],
  };
  const progress = () => formerPeopleProgress(snapshot, trust);
  expect(progress()).toEqual({
    ownerDevices: [
      { label: "phone", state: "waiting" },
      { label: "tablet", state: "reconnected" },
      { label: "tablet", state: "waiting" },
    ],
    members: [{ accountId: "alex", label: "Alex", role: "reader", state: "not_invited" }],
    nodes: [
      { name: "Laptop", state: "paired" },
      { name: "Laptop", state: "waiting" },
    ],
    pendingInvites: 2,
  });
  trust.subjects.push({
    registration: { ...registration, accountId: "alex", role: "member", grantId: "alexGrant" },
    member: { role: "operator", scopeDigest: "scope" },
    devices: [],
    pending: null,
  });
  expect(progress().members[0]?.state).toBe("invited");
  trust.subjects[1]!.devices.push({ ...device, peerKey: member, label: "phone" });
  expect(progress().members[0]?.state).toBe("joined");
  expect(progress().ownerDevices[0]?.state).toBe("waiting");
  trust.subjects[0]!.devices.push({ ...device, peerKey: `iroh:${"d0".repeat(32)}` });
  expect(progress().ownerDevices.map((row) => row.state)).toEqual([
    "reconnected",
    "reconnected",
    "waiting",
  ]);
  trust.subjects.pop();
  expect(progress().members[0]?.state).toBe("not_invited");
  expect(snapshot).toEqual(before);
});

it("stops disconnected predecessor services but not local work or another root for the same profile", async () => {
  const { record, owner } = await fixture();
  const root = record.authority!.anchor.root_pub;
  const services = [root, undefined, "other-root"].map((rootPub, index) => {
    const session = createProcessSessionFixture({
      id: `upgrade-service-${index}`,
      backgrounded: true,
    });
    const requester = createExecRequestOwner({
      runId: session.id,
      initiatingPersonalOperator: createTestOperatorAuthority({
        profileId: "same-owner",
        scopes: [],
        openclawIdPrincipal: rootPub
          ? {
              kind: "owner",
              peerKey: owner,
              authority: { clawId: record.claw_id, rootPub, listedSeq: 1 },
            }
          : undefined,
      }),
    });
    session.accessLossOwners = [requester];
    session.independentService = true;
    requester.signal.addEventListener("abort", () =>
      markExited(session, null, "SIGTERM", "failed"),
    );
    addSession(session);
    return { session, requester };
  });
  try {
    const context = createContext();
    const effects = createOpenClawIdRemovalEffects({
      clients: () => [],
      context: () => context,
      log: context.logGateway,
    });
    await quiescePredecessor(
      record,
      { getLoadedJobs: () => [], stopOpenClawIdRuns: async () => ({ stopRequested: 0 }) },
      effects,
      () => {},
    );
    expect(services.map(({ requester }) => requester.signal.aborted)).toEqual([true, false, false]);
  } finally {
    for (const { session } of services) {
      if (!session.exited) {
        markExited(session, 0, null, "completed");
      }
      deleteSession(session.id);
    }
  }
});

it("replays all predecessor effects after incomplete token revocation and fences the scheduler commit", async () => {
  const { record, owner } = await fixture();
  const before = structuredClone(record);
  const effects = removalEffects();
  let key = "original";
  const scheduler: ResetScheduler = {
    getLoadedJobs: () => [],
    prepareStoreKey: async () => "original",
    getStoreKey: () => key,
    suspendOpenClawIdJobs: async (_, guard) => {
      key = "changed";
      guard();
      return { enabled: 0, disabled: 0, stopRequested: 0 };
    },
  };
  await quiescePredecessor(
    record,
    { ...scheduler, stopOpenClawIdRuns: async () => ({ stopRequested: 0 }) },
    effects,
    () => {},
  );
  await expect(
    retirePredecessor(
      record,
      scheduler,
      { ...effects, revokeDeviceTokens: async () => [] },
      () => {},
      "original",
    ),
  ).rejects.toThrow(/revocation incomplete/);
  expect(effects.captureConnections).toHaveBeenNthCalledWith(1, [owner, member, orphan]);
  expect(effects.captureConnections).toHaveBeenNthCalledWith(2, [node]);
  expect(effects.stopPredecessorWork).toHaveBeenCalledWith({
    clawId: record.claw_id,
    rootPub: record.authority!.anchor.root_pub,
  });
  expect(effects.closeConnections).toHaveBeenCalledWith(["remote"]);
  await expect(retirePredecessor(record, scheduler, effects, () => {}, "original")).rejects.toThrow(
    /scheduler changed/,
  );
  expect(effects.removeNodePairings).toHaveBeenCalledWith([node]);
  expect(record).toEqual(before);
});

it("pauses only the v1 lineage across retries and restores with a fresh local source", async () => {
  const { record, owner } = await fixture();
  const lineage = { clawId: record.claw_id, rootPub: record.authority!.anchor.root_pub };
  const local = {
    kind: "gateway",
    version: 1,
    agentId: "main",
    sourceRunId: "local",
    snapshot: makeCronStreamOperatorSnapshot({ localOperator: true }),
  } as const;
  const remote = {
    ...local,
    sourceRunId: "remote",
    snapshot: makeCronStreamOperatorSnapshot({
      openclawIdPrincipal: {
        kind: "owner",
        peerKey: owner,
        authority: { ...lineage, listedSeq: 1 },
      },
    }),
  };
  const timer: CronStoredJob = {
    id: "timer",
    name: "timer",
    agentId: "main",
    enabled: true,
    schedule: { kind: "every", everyMs: 60000 },
    sessionTarget: "isolated",
    wakeMode: "now",
    payload: { kind: "agentTurn", message: "test" },
    createdAtMs: 1,
    updatedAtMs: 1,
    state: {},
    operatorSource: { source: remote, executionRevision: "old" },
  };
  const other = {
    ...timer,
    id: "other",
    operatorSource: { source: local, executionRevision: "local" },
  };
  let jobs = [timer, { ...timer, id: "disabled", enabled: false }, other];
  const snapshot = { nowMs: 10, defaultAgentId: "main" };
  const scheduler: ResetScheduler = {
    getLoadedJobs: () => jobs,
    prepareStoreKey: async () => "original",
    getStoreKey: () => "original",
    openClawIdResetImpact: (source) => countOpenClawIdJobs(jobs, source),
    suspendOpenClawIdJobs: async (source, guard) => {
      guard();
      jobs = planCronJobMutation(
        { version: 1, jobs },
        { kind: "suspend-openclaw-id", lineage: source },
        snapshot,
      ).next.jobs;
      return { enabled: 1, disabled: 1, stopRequested: 0 };
    },
  };
  expect(await upgradeImpact(record, scheduler)).toMatchObject({ automations: 1 });
  const retire = () => retirePredecessor(record, scheduler, removalEffects(), () => {}, "original");
  await retire();
  await retire();
  expect(jobs[2]).toEqual(other);
  const job = jobs[0]!;
  expect(job).toMatchObject({
    enabled: false,
    openClawIdSuspension: { ...lineage, wasEnabled: true },
  });
  expect(jobs[1]).toMatchObject({ openClawIdSuspension: { wasEnabled: false } });
  const restored = planCronJobMutation(
    { version: 1, jobs },
    {
      kind: "reauthorize-openclaw-id",
      jobs: [
        {
          id: job.id,
          revision: resolveCronJobConfigRevision(job),
          operatorSource: local,
          operatorSourceExecutionRevision: resolveCronOperatorExecutionRevision(job),
        },
      ],
    },
    snapshot,
  );
  expect(restored.reauthorization).toEqual({
    restored: [{ id: job.id, enabled: true }],
    skipped: [],
  });
  expect(restored.next.jobs[0]).toMatchObject({ enabled: true, operatorSource: { source: local } });
  expect(restored.next.jobs[0]?.openClawIdSuspension).toBeUndefined();
});
