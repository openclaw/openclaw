import { expect, it, vi } from "vitest";
import { resolveCronJobConfigRevision } from "../../cron/config-revision.js";
import { resolveCronOperatorExecutionRevision } from "../../cron/service/jobs-tool-policy.js";
import { countOpenClawIdJobs } from "../../cron/service/openclaw-id-impact.js";
import { planCronJobMutation } from "../../cron/store/job-mutations.js";
import { makeCronStreamOperatorSnapshot } from "../../cron/stream-sandbox.test-support.js";
import type { CronStoredJob } from "../../cron/types.js";
import type { ResetScheduler } from "./client-trust.js";
import { linkedClaw, nowSeconds } from "./openclaw-id.test-support.js";
import type { OpenClawIdEffects } from "./service.js";
import {
  formerPeople,
  quiescePredecessor,
  retirePredecessor,
  upgradeImpact,
} from "./upgrade-retirement.js";

const node = `iroh:${"a7".repeat(32)}` as const;
const member = `iroh:${"b8".repeat(32)}` as const;
const orphan = `iroh:${"c9".repeat(32)}` as const;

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
    cancelRuns: vi.fn(async () => 1),
    closeConnections: vi.fn(),
    revokeDeviceTokens: async <T>(tokens: readonly T[]) => [...tokens],
    removeNodePairings: vi.fn(async () => {}),
  } satisfies OpenClawIdEffects;
}

it("retains only reconnect labels, member IDs and roles, and outstanding invite counts", async () => {
  const { record } = await fixture();
  expect(formerPeople(record)).toEqual({
    ownerDevices: [{ label: "phone" }],
    members: [{ accountId: "alex", label: "Alex", role: "operator" }],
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
    { ...scheduler, stopOpenClawIdRuns: async () => {} },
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
  expect(effects.captureConnections).toHaveBeenCalledWith([owner, member, node, orphan]);
  expect(effects.cancelRuns).toHaveBeenCalledWith(["remote"]);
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
