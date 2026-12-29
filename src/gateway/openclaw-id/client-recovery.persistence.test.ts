import fs from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual as equal } from "node:util";
import { afterEach, expect, vi } from "vitest";
import {
  beginBrowserChannel,
  MAX_MEMBER_PEER_KEYS,
  proveJoin,
  joinCode,
  type JoinTarget,
  randomBytes,
  bytesToBase64url,
  base64urlToBytes,
  verifyDiscoveryProjection,
  verifyDiscoveryRoute,
  type IrohEndpointKey,
  formatEd25519PublicKey,
  canonicalize,
  gatewayKeyId,
  issueOwnerKit,
  ownerPublicKey,
  prepareClawBinding,
  prepareClawReset,
  proveOwnership,
  type Bytes,
  type GrantInventory,
  clientRecoveryEnrollmentForRequest,
  clientRecoveryPublicKey,
  createBrowserDevice,
  issueClientRecoveryKit,
  nativeMlDsa87,
  nativeRecoveryMlDsa87,
  proveClientRecoveryEnrollment,
  proveDeviceEnrollment,
  deviceEnrollmentCode,
  verifyEnrollmentChallenge,
  type ClientRecoveryRequest,
  type ClientRecoveryContext,
} from "../../../packages/openclaw-id-protocol/src/index.js";
import {
  finishRestoringServices,
  resetRestoredServices,
} from "../../agents/bash-process-control.js";
import { addSession, markExited } from "../../agents/bash-process-registry.js";
import { createProcessSessionFixture } from "../../agents/bash-process-registry.test-helpers.js";
import { resetProcessRegistryForTests } from "../../agents/bash-process-registry.test-support.js";
import { createDefaultDeps } from "../../cli/deps.js";
import {
  setRuntimeConfigSnapshot,
  clearRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import { clearCronJobActive, markCronJobActive } from "../../cron/active-jobs.js";
import { admitScheduledOccurrence } from "../../cron/execution-context-admission.js";
import { CronService } from "../../cron/service.js";
import { makeCronStreamOperatorSnapshot } from "../../cron/stream-sandbox.test-support.js";
import type { CronJobCreate } from "../../cron/types.js";
import { GatewayOperatorAccessUnavailableError } from "../../infra/operator-authority-error.js";
import * as workerAdmission from "../../infra/sqlite-worker-operation-admission.js";
import { sqliteWorkerOwnerProbe } from "../../infra/sqlite-worker-owner-probe.test-support.js";
import { stateTest } from "../../plugin-state/plugin-state-fixtures.test-support.js";
import { encodeGitHubPublicationRequester } from "../../state/github-publication-requester.js";
import { closeOpenClawStateDatabaseAsync } from "../../state/openclaw-state-db-cache.js";
import { captureOpenClawStateReadContext } from "../../state/openclaw-state-worker-context.js";
import * as stateWriter from "../../state/openclaw-state-worker-store.js";
import { prepareUserProfileRoleAuthority } from "../../state/user-channel-identity-operations.js";
import { ensureCanonicalGatewayOwnerProfile } from "../../state/user-profile-writes.js";
import { createTestGatewayScheduler } from "../../test-utils/gateway-scheduler-clock.js";
import type { OpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { captureGatewayAuthPolicy } from "../auth-policy.js";
import { restoreCronOperatorSource } from "../cron-operator-source.js";
import { GitHubPublicationRecoveryPendingError } from "../github-publication-failure.js";
import { admitGitHubPublicationRequester } from "../github-publication-requester.js";
import {
  restoreGatewayOperatorSource,
  restoreScheduledAutomationOperator,
} from "../operator-run-recovery.js";
import { recoveryFixture } from "../operator-run-recovery.test-support.js";
import { checkGatewayWsBrowserOrigin } from "../origin-check.js";
import { createLazyGatewayCronState } from "../server-cron-lazy.js";
import { openclawIdHandlers } from "../server-methods/openclaw-id.js";
import type { GatewayRequestContext } from "../server-methods/types.js";
import { createContext } from "../server-plugin-in-process-dispatch.test-support.js";
import { gatewayConnect } from "../server/client-fixtures.test-support.js";
import { disconnectDisallowedGatewayPolicyClients } from "../server/ws-origin-policy.js";
import { createOpenClawIdAuthority } from "./authority.js";
import { createCeremonyRelay, type EnrollRelay } from "./ceremony-relay.js";
import { clawOriginOfRecord } from "./claw-origin.js";
import * as clawStore from "./claw-store.js";
import { readStoredClaw, writeStoredClaw } from "./claw-store.js";
import { fullClaw } from "./claw-store.test-support.js";
import {
  scheduleLineageOfBinding,
  type ClientRecoveryTrustSource,
} from "./client-recovery-operations.js";
import type { DeliveryHead } from "./client-trust.js";
import { createDeviceEnrollment } from "./device-enrollment.js";
import { gatewayKeyPath } from "./gateway-key.js";
import type { GrantPublisher } from "./grant-publisher.js";
import type { BindingApproval, LocalBindingOwner } from "./joint-binding.js";
import { expireLivePeers } from "./live-activity.js";
import { ownerScopeDigest } from "./live-authority-inventory.js";
import * as authorityKey from "./live-authority-key.js";
import type { LiveAuthorityInputs } from "./live-authority.js";
import { createRegistrationLease } from "./registration-lease.js";
import { createOpenClawIdRemovalEffects } from "./removal-effects.js";
import type { ScheduleLineage } from "./schedule-lineage.js";
import { createOpenClawIdService } from "./service.js";
import type { BrowserChannelAdmission, BrowserChannelStart } from "./tunnel-channel-owner.js";
import { loadOrCreateEndpointKey } from "./tunnel-child/keyfile.js";
import {
  admitRecordedOpenClawIdPrincipal,
  guardBrowserChannel,
  isOpenClawIdTunnelPrincipalCurrent,
  onOpenClawIdTunnelPrincipalsChanged,
  setOpenClawIdTunnelPrincipalLookup,
} from "./tunnel-principal.js";

const it = stateTest("openclaw-id-client-recovery");
const digest = (n: number) => bytesToBase64url(new Uint8Array(32).fill(n));
async function provision(
  role: ClientRecoveryContext["role"],
  generation = 1,
  rootPin = digest(generation),
  ownerKit?: string,
) {
  const identity = {
    role,
    accountId: role,
    generation: `g${generation}`,
    rootPin,
    clawId: "claw",
  };
  const kit = ownerKit ?? (await issueClientRecoveryKit(identity));
  const registration = {
    ...identity,
    bindingDigest: digest(generation + 2),
    grantId: `${role}-${generation}`,
    recoveryKey: await clientRecoveryPublicKey(kit, identity, nativeRecoveryMlDsa87),
  };
  const grant = { role, accountId: role, grantId: registration.grantId, scopeDigest: digest(10) };
  return { kit, registration, grant };
}

async function gatewaySigner() {
  const { publicKey, handle } = await nativeMlDsa87.generate();
  return {
    publicKey: bytesToBase64url(publicKey),
    sign: async (message: Bytes) => bytesToBase64url(await nativeMlDsa87.sign(handle, message)),
  };
}

async function signApproval(
  approval: BindingApproval,
  kit: string,
  gateway: Awaited<ReturnType<typeof gatewaySigner>>,
  prior?: Awaited<ReturnType<typeof gatewaySigner>>,
) {
  const plan = await prepareClawBinding(approval.request);
  expect(plan.bindingDigest).toBe(approval.bindingDigest);
  return canonicalize({
    binding: plan.binding,
    owner: await proveOwnership(kit, plan.owner, nativeRecoveryMlDsa87),
    gateway: await gateway.sign(plan.gateway),
    ...(prior && plan.currentOwner && plan.currentGateway
      ? {
          currentOwner: await proveOwnership(kit, plan.currentOwner, nativeRecoveryMlDsa87),
          currentGateway: await prior.sign(plan.currentGateway),
        }
      : {}),
  });
}

async function setup(scheduler?: () => CronService | undefined, publication?: GrantPublisher) {
  const host = await gatewaySigner();
  let signing = host;
  const issued = await issueOwnerKit(
    { clawId: "claw", generation: "g1", accountId: "owner" },
    await gatewayKeyId(host.publicKey),
    nativeRecoveryMlDsa87,
  );
  const owner = await provision("owner", 1, issued.context.rootPin, issued.kit);
  const member = await provision("member", 1, issued.context.rootPin);
  const local: {
    inputs: ReturnType<LocalBindingOwner["inputs"]>;
    approved: BindingApproval | null;
    custody: boolean;
  } = {
    custody: true,
    approved: null,
    inputs: {
      kind: "setup",
      initial: { ...issued.context, hostname: "synthetic.example.test" },
      audience: "gateway.local",
      ownerKey: issued.publicKey,
      gatewayKey: host.publicKey,
      inventory: {
        subjects: [
          {
            grant: owner.grant,
            registration: { ...owner.registration, bindingDigest: null },
            devices: [],
          },
        ],
        nodes: [],
      },
    },
  };
  const connection = {};
  let account = owner;
  const lease = {
    run: Symbol("original run"),
    holder: Symbol("current registration") as symbol | null,
  };
  const source: ClientRecoveryTrustSource = {
    exclusiveRegistration: {
      get run() {
        return lease.run;
      },
      current(binding) {
        return lease.holder
          ? {
              run: lease.run,
              instance: lease.holder,
              bindingDigest: binding.bindingDigest,
              clawId: binding.clawId,
            }
          : null;
      },
    },
    authenticatedAccount: (caller) =>
      caller === connection ? account.registration.accountId : null,
    approvedRegistration: (id) =>
      id === account.registration.accountId ? account.registration : null,
    binding: {
      inputs: () => local.inputs,
      hasSigningKeyCustody: () => local.custody,
      approves: (approval) =>
        approval.request.challenge === local.approved?.request.challenge &&
        approval.bindingDigest === local.approved.bindingDigest,
    },
    liveGrant: (_, id) =>
      id === owner.grant.accountId
        ? owner.grant
        : id === member.grant.accountId
          ? member.grant
          : null,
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
  expect(await recovery.register("owner")).toBe(false);
  if (publication) {
    source.publication = {
      ...publication,
      sign: async (_digest, bytes) => base64urlToBytes(await signing.sign(bytes)),
      inputs(binding) {
        const data = publication.inputs(binding);
        if (!data) {
          return null;
        }
        const registration = { ...owner.registration, bindingDigest: binding.bindingDigest };
        return {
          ...data,
          inventory: {
            subjects: [
              { grant: owner.grant, registration, devices: [] },
              ...data.inventory.subjects,
            ],
            nodes: data.inventory.nodes,
          },
        };
      },
    };
  }
  const approval = await recovery.prepareBinding();
  if (!approval) {
    throw new Error("expected setup approval");
  }
  local.approved = approval;
  const setupProof = await signApproval(approval, issued.kit, host);
  expect(await recovery.commitBinding(setupProof)).toBe(true);
  expect(await recovery.commitBinding(setupProof)).toBe(false);
  owner.registration.bindingDigest = approval.bindingDigest;
  member.registration.bindingDigest = approval.bindingDigest;
  async function prepareUpgrade(active = authority) {
    const trust = active.current()!.client_trust!;
    const successor = await gatewaySigner();
    const inventory: GrantInventory = source.publication?.inputs(trust.binding)?.inventory ?? {
      subjects: trust.subjects.map(({ registration, devices }) => ({
        grant: registration.role === "owner" ? owner.grant : member.grant,
        registration,
        devices: devices.map(({ keys, scopeDigest }) => ({ keys, scopeDigest })),
      })),
      nodes: [{ nodeId: "node", grantId: "node-1", keyId: digest(30), scopeDigest: digest(31) }],
    };
    local.inputs = {
      kind: "upgrade",
      audience: "gateway.local",
      inventory,
      ownerKey: await ownerPublicKey(issued.kit, issued.context, 1, nativeRecoveryMlDsa87),
      gatewayKey: successor.publicKey,
    };
    const challenge = await active.clientRecovery.prepareBinding();
    if (!challenge) {
      throw new Error("expected upgrade approval");
    }
    const proof = await signApproval(challenge, issued.kit, successor, host);
    signing = successor;
    return { challenge, proof, inventory };
  }
  let endpoint = 30;
  async function request() {
    const { signer } = await createBrowserDevice(nativeMlDsa87);
    const selection = { method: "kit" as const, peerKey: peer(++endpoint) };
    expect(await recovery.prepare({}, signer.keys, selection)).toBeNull();
    const pending = await recovery.prepare(connection, signer.keys, selection);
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
    local,
    registration: lease,
    host,
    signer: () => signing,
    prepareUpgrade,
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
    asOwner: () => {
      account = owner;
    },
  };
}

for (const restart of [false, true]) {
  it(`approves a second waiting device with its original code ${restart ? "after a restart" : "while the first commits"}`, async ({
    state,
  }) => {
    state.applyEnv();
    const f = await setup();
    f.asMember();
    expect(await f.recovery.register("member")).toBe(true);
    const accounts = new WeakMap<object, string>();
    f.source.authenticatedAccount = (connection) => accounts.get(connection) ?? null;
    const { signer: owner } = await createBrowserDevice(nativeMlDsa87);
    const { signer: member } = await createBrowserDevice(nativeMlDsa87);
    const items: Awaited<ReturnType<EnrollRelay["listEnrollments"]>> = [
      {
        requestId: "first",
        accountId: "owner",
        method: "approval",
        keys: owner.keys,
        peerKey: peer(71),
      },
      {
        requestId: "second",
        accountId: "member",
        method: "approval",
        keys: member.keys,
        peerKey: peer(72),
      },
    ];
    const proofs = new Map<string, unknown>();
    const postResult = vi.fn<EnrollRelay["postResult"]>(async () => {});
    const relay: EnrollRelay = {
      listEnrollments: async () => items,
      postChallenge: async (_claw, _holder, id, request) => {
        items.find((item) => item.requestId === id)!.operationId = request.operationId;
        proofs.set(
          id,
          await proveDeviceEnrollment(request, request.accountId === "owner" ? owner : member),
        );
      },
      readProof: async (_claw, _holder, id) => proofs.get(id) ?? null,
      postResult,
    };
    const signer = {
      gatewayKey: f.host.publicKey,
      gatewayKeyId: await gatewayKeyId(f.host.publicKey),
      sign: async (bytes: Bytes) => base64urlToBytes(await f.host.sign(bytes)),
    };
    const createEnrollment = (authority: typeof f.authority) =>
      createDeviceEnrollment({
        relay,
        account: (connection, account) => accounts.set(connection, account),
        holder: () => "holder",
        signer: () => signer,
        trust: () => authority.current()?.client_trust,
        recovery: authority.clientRecovery,
        notify() {},
      });
    const signal = new AbortController().signal;
    let enrollment = createEnrollment(f.authority);
    await enrollment.serve(signal);
    const first = enrollment.pending()!;
    const second = enrollment.pending("member")!;
    expect(second.operationId).toBe(items[1]!.operationId);
    const approveFirst = enrollment.approve(first.operationId, first.code, () => {});
    if (restart) {
      expect(await approveFirst).toEqual({ ok: true });
      await closeOpenClawStateDatabaseAsync();
      enrollment = createEnrollment(await f.open());
      await enrollment.serve(signal);
      expect(enrollment.pending("member")).toEqual(second);
    }
    const approveSecond = enrollment.approve(second.operationId, second.code, () => {}, signal, {
      kind: "member",
      accountId: "member",
      peerKey: peer(73),
    });
    expect(await Promise.all([approveFirst, approveSecond])).toEqual([{ ok: true }, { ok: true }]);
    expect((await readStoredClaw())?.client_trust?.subjects).toMatchObject([
      { devices: [{ operationId: first.operationId }], pending: null },
      { devices: [{ operationId: second.operationId }], pending: null },
    ]);
    expect(postResult).not.toHaveBeenCalled();
  });
}

it("commits an owner approval given before the new device confirms its code", async ({ state }) => {
  state.applyEnv();
  const f = await setup();
  const accounts = new WeakMap<object, string>();
  f.source.authenticatedAccount = (connection) => accounts.get(connection) ?? null;
  const { signer: device } = await createBrowserDevice(nativeMlDsa87);
  const items: Awaited<ReturnType<EnrollRelay["listEnrollments"]>> = [
    {
      requestId: "first",
      accountId: "owner",
      method: "approval",
      keys: device.keys,
      peerKey: peer(73),
    },
  ];
  let proof: unknown = null;
  const proofRead = vi.fn(async () => proof);
  const relay: EnrollRelay = {
    listEnrollments: async () => items,
    postChallenge: async (_claw, _holder, _id, request) => {
      items[0]!.operationId = request.operationId;
    },
    readProof: proofRead,
    postResult: async () => {},
  };
  const signer = {
    gatewayKey: f.host.publicKey,
    gatewayKeyId: await gatewayKeyId(f.host.publicKey),
    sign: async (bytes: Bytes) => base64urlToBytes(await f.host.sign(bytes)),
  };
  const enrollment = createDeviceEnrollment({
    relay,
    account: (connection, account) => accounts.set(connection, account),
    holder: () => "holder",
    signer: () => signer,
    trust: () => f.authority.current()?.client_trust,
    recovery: f.authority.clientRecovery,
    notify() {},
  });
  await enrollment.serve(new AbortController().signal);
  const { operationId, code } = enrollment.pending()!;
  let settled = false;
  const approval = enrollment
    .approve(operationId, code, () => {})
    .finally(() => {
      settled = true;
    });
  await vi.waitFor(() => expect(proofRead).toHaveBeenCalled());
  expect(settled).toBe(false);
  const owner = () =>
    f.authority
      .current()!
      .client_trust!.subjects.find((s) => s.registration.accountId === "owner")!;
  expect(owner().devices).toHaveLength(0);
  proof = await proveDeviceEnrollment(owner().pending!, device);
  expect(await approval).toEqual({ ok: true });
  expect(owner()).toMatchObject({
    devices: [expect.objectContaining({ operationId, peerKey: peer(73) })],
    pending: null,
  });
});

it("denies only the matching new member device and retires the challenge across restart", async ({
  state,
}) => {
  state.applyEnv();
  const { connection, asMember, recovery, open } = await setup();
  asMember();
  expect(await recovery.register("member")).toBe(true);
  const { signer } = await createBrowserDevice(nativeMlDsa87);
  const pending = (await recovery.prepare(connection, signer.keys, {
    method: "approval",
    peerKey: peer(73),
  }))!;
  const original = recovery.status();
  expect(await recovery.deny({ ...pending, operationId: "different" }, () => {})).toBe(false);
  expect(await recovery.deny(pending, () => {})).toBe(true);
  expect(await recovery.deny(pending, () => {})).toBe(false);
  expect(recovery.status()).toEqual(original);
  await closeOpenClawStateDatabaseAsync();
  const reopened = await open();
  expect(reopened.current()?.client_trust?.subjects[1]).toMatchObject({
    devices: [],
    pending: null,
  });
});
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
  expect(
    await restored.clientRecovery.prepare(connection, pending.keys, {
      method: "kit",
      peerKey: peer(19),
    }),
  ).toBeNull();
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

function discoveryStub() {
  const discovery = { head: null as DeliveryHead | null, revision: 1 };
  const publication: GrantPublisher = {
    inputs: () => ({
      membershipRevision: discovery.revision,
      inventory: { subjects: [], nodes: [] },
      members: [],
      owners: [],
      nodes: [],
      serverKey: peer(1),
    }),
    sign: async () => {
      throw new Error("unexpected signer");
    },
    read: async () => discovery.head,
    send: async () => {
      discovery.head = (await readStoredClaw())!.client_trust!.delivery!.pending!.target;
      return discovery.head;
    },
  };
  async function publish(authority: ReturnType<typeof createOpenClawIdAuthority>) {
    discovery.revision = authority.current()!.client_trust!.revision;
    await authority.clientRecovery.publish(new AbortController().signal);
  }
  return { discovery, publication, publish };
}

async function armSignedReset(
  context: Awaited<ReturnType<typeof setup>>,
  discovery: ReturnType<typeof discoveryStub>["discovery"],
) {
  const signal = new AbortController().signal;
  const successor = await gatewaySigner();
  const issued = await issueOwnerKit(
    { clawId: "claw", generation: "g2", accountId: "owner" },
    await gatewayKeyId(successor.publicKey),
    nativeRecoveryMlDsa87,
  );
  const fresh = await provision("owner", 2, issued.context.rootPin, issued.kit);
  const current = context.signer();
  context.source.publication!.sign = async (_, bytes) =>
    base64urlToBytes(await successor.sign(bytes));
  let outcome: Awaited<
    ReturnType<NonNullable<ClientRecoveryTrustSource["resetOwner"]>["readOutcome"]>
  > = "unapplied";
  context.source.resetOwner = {
    inputs: () => ({
      replacement: {
        generation: "g2",
        rootPin: issued.context.rootPin,
        ownerKey: issued.publicKey,
        gatewayKey: successor.publicKey,
        recoveryKey: fresh.registration.recoveryKey,
        grantId: fresh.grant.grantId,
        scopeDigest: fresh.grant.scopeDigest,
      },
      audience: "gateway.local",
      serverKey: peer(2),
      inviteIds: [],
      approvalIds: [],
      sessionIds: [],
    }),
    directLocalOwner: () => true,
    verifiesPublishedListing: () => true,
    confirmsImpact: () => true,
    acknowledgesSavedKit: () => true,
    approvesAccount: () => true,
    verifiesKeyCustodyAndFreshness: () => true,
    readOutcome: async () => outcome,
    async publishIfApproved(record) {
      const plan = await prepareClawReset(record.request);
      const proof = await plan.prepareProof(record.evidence, nativeMlDsa87);
      const verified = await proof.verify(record.proof);
      if (!verified) {
        throw new Error("unverified reset publication");
      }
      discovery.head = {
        checkpoint: verified.checkpoint,
        route: verified.route,
        serverKey: verified.serverKey,
      };
      outcome = {
        operationId: record.request.operationId,
        resetDigest: proof.resetDigest,
        head: discovery.head,
      };
    },
  };
  async function prepare(recovery = context.recovery) {
    const approval = await recovery.prepareReset("local_operator", signal);
    if (!approval) {
      return null;
    }
    const plan = await prepareClawReset(approval.request);
    const proof = await plan.prepareProof(approval.evidence, nativeMlDsa87);
    const text = canonicalize({
      binding: plan.binding,
      owner: await proveOwnership(issued.kit, proof.owner, nativeRecoveryMlDsa87),
      gateway: await successor.sign(proof.gateway),
      currentGateway: await current.sign(proof.currentGateway),
    });
    return { approval, commit: () => recovery.commitReset({ proof: text, signal }) };
  }
  async function commit(recovery = context.recovery) {
    const prepared = await prepare(recovery);
    if (!prepared) {
      throw new Error("missing reset plan");
    }
    return { approval: prepared.approval, committed: await prepared.commit() };
  }
  return { prepare, commit, fresh, issued, signal };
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
    const { discovery, publication, publish } = discoveryStub();
    const context = await setup(() => cron, publication);
    const { connection, owner, open, recovery, request, authority } = context;
    await publish(authority);
    const { pending, proof } = await request();
    const reset = await armSignedReset(context, discovery);
    await cron.status();
    const stale = await reset.prepare();
    expect(stale).not.toBeNull();
    await request();
    expect(await stale!.commit()).toBe(false);
    const trust = authority.current()!.client_trust!;
    const { approval, committed } = await reset.commit();
    expect(committed).toBe(true);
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
    cron = resetCron(state.stateDir, scheduler, () => api.resumeSuspension());
    await cron.start();
    expect(api.status()).toMatchObject({
      generation: "g2",
      pendingResetOperationId: approval.request.operationId,
    });
    expect(reopened.current()?.client_trust?.pendingReset).toMatchObject({
      predecessor: trust.binding,
      predecessorDigest: trust.digest,
      predecessorRevision: trust.revision,
    });
    const successor = reopened.current()!.client_trust!.binding;
    expect(reopened.current()?.client_trust?.subjects).toEqual([
      {
        registration: { ...reset.fresh.registration, bindingDigest: successor.bindingDigest },
        pending: null,
        devices: [],
      },
    ]);
    expect(await api.complete(connection, pending.operationId, proof)).toBe(false);
    expect(await api.commitReset({ proof: "{}", signal: reset.signal })).toBe(false);
    reset.fresh.registration.bindingDigest = successor.bindingDigest;
    Object.assign(owner, reset.fresh);
    expect(
      await api.prepare(connection, pending.keys, { method: "kit", peerKey: peer(19) }),
    ).toBeNull();
    await expect(api.publish(reset.signal)).resolves.toMatchObject({ state: "published" });
    cron.stop();
    await cron.waitForIdle();
    await closeOpenClawStateDatabaseAsync();
    const published = (await open()).clientRecovery;
    expect(published.status()?.pendingResetOperationId).toBeUndefined();
    expect(await published.complete(connection, pending.operationId, proof)).toBe(false);
    expect(
      await published.prepare(connection, pending.keys, { method: "kit", peerKey: peer(19) }),
    ).toMatchObject({
      generation: "g2",
      recoveryKey: reset.fresh.registration.recoveryKey,
    });
  } finally {
    cron.stop();
    await scheduler.stop();
  }
});
it("requires the active registration through device enrollment admission", async ({ state }) => {
  state.applyEnv();
  const { recovery, connection, request, registration } = await setup();
  const { pending, proof } = await request();
  const before = await readStoredClaw();
  registration.holder = null;
  expect(await recovery.complete(connection, pending.operationId, proof)).toBe(false);
  expect(
    await recovery.prepare(connection, pending.keys, { method: "kit", peerKey: peer(19) }),
  ).toBeNull();
  registration.holder = Symbol("reacquired");
  const dispatch = sqliteWorkerOwnerProbe.command(stateWriter, async (command, args, scope) => {
    if (command.type === "pluginState.replace") {
      registration.holder = null;
    }
    return scope.execute(command, args);
  });
  try {
    await expect(recovery.complete(connection, pending.operationId, proof)).rejects.toThrow();
  } finally {
    dispatch.mockRestore();
  }
  expect(await readStoredClaw()).toEqual(before);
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
  expect(
    await restored.clientRecovery.prepare(connection, signer.keys, {
      method: "kit",
      peerKey: peer(19),
    }),
  ).toMatchObject({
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
    const { discovery, publication, publish } = discoveryStub();
    const recoveryContext = await setup(() => (installed ? cron : undefined), publication);
    const { authority, recovery, open } = recoveryContext;
    cron = resetCron(
      state.stateDir,
      scheduler,
      () => recovery.resumeSuspension(),
      executed,
      () => authority.current()?.client_trust?.pendingReset?.lineage,
    );
    const trust = authority.current()!.client_trust!;
    const lineage = {
      v: 2,
      clawId: trust.binding.clawId,
      generation: trust.binding.generation,
    } as const;
    const local = await cron.add(timer);
    const remote = await addRemote(cron, lineage);
    await cron.start();
    await publish(authority);
    const reset = await armSignedReset(recoveryContext, discovery);
    const prepared = await reset.prepare();
    if (!prepared) {
      throw new Error("missing reset plan");
    }
    const admission = sqliteWorkerOwnerProbe.admission(workerAdmission, (request, grant, admit) => {
      if (request.stage === "commit" && recovery.status()?.pendingResetOperationId) {
        installed = false;
      }
      return admit(request, grant);
    });
    try {
      await expect(prepared.commit()).rejects.toThrow(/scheduler changed/);
    } finally {
      admission.mockRestore();
    }
    expect((await readStoredClaw())?.client_trust?.pendingReset).toMatchObject({
      lineage,
      operationId: prepared.approval.request.operationId,
      storeKey: cron.getStoreKey(),
    });
    await expect(recovery.publish(reset.signal)).rejects.toThrow();
    expect((await cron.readJob(remote.id))?.enabled).toBe(true);
    expect(await cron.run(remote.id, "force")).toMatchObject({ ran: false, reason: "disabled" });
    expect(executed).not.toHaveBeenCalled();
    expect(await cron.run(local.id, "force")).toMatchObject({ ran: true });
    expect(executed).toHaveBeenCalledTimes(1);
    cron.stop();
    await cron.waitForIdle();
    await closeOpenClawStateDatabaseAsync();
    const reopened = (await open()).clientRecovery;
    cron = resetCron(state.stateDir, scheduler, () => reopened.resumeSuspension());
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
    await expect(reopened.publish(reset.signal)).rejects.toThrow();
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
    const { discovery, publication, publish } = discoveryStub();
    const context = await setup(() => cron, publication);
    const { recovery, authority } = context;
    await publish(authority);
    const remote = await addRemote(cron, { v: 2, clawId: "claw", generation: "g1" }, false);
    const run = cron.run(remote.id, "force");
    const signal = await Promise.race([
      entered.promise,
      run.then(() => {
        throw new Error("job did not start");
      }),
    ]);
    const reset = await armSignedReset(context, discovery);
    expect((await reset.commit()).committed).toBe(true);
    expect(signal.aborted).toBe(true);
    expect(recovery.status()?.suspension).toEqual({ enabled: 0, disabled: 1, stopRequested: 1 });
    await expect(recovery.publish(reset.signal)).rejects.toThrow();
    finish.resolve();
    await run;
    await recovery.resumeSuspension();
    expect(recovery.status()?.suspension?.stopRequested).toBe(0);
    await expect(recovery.publish(reset.signal)).resolves.toMatchObject({ state: "published" });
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

it("retains a scheduled grant across a jointly signed key change", async ({ state }) => {
  state.applyEnv();
  const config = {
    gateway: { openclawId: { enabled: true } },
    agents: { defaults: { workspace: path.join(state.stateDir, "workspace") } },
  };
  setRuntimeConfigSnapshot(config);
  const scheduler = createTestGatewayScheduler();
  let cron = resetCron(state.stateDir, scheduler);
  const {
    owner,
    member,
    authority,
    open,
    prepareUpgrade,
    local: control,
    recovery,
    connection,
    request,
    asMember,
  } = await setup(() => cron);
  const original = authority.current()!.client_trust!.binding;
  const pin = original.rootPin;
  const originalKey = authority.current()!.client_trust!.publicBinding!.ownerKey;
  const peerKey = `iroh:${"7c".repeat(32)}`;
  let verified = original;
  const grantId = owner.grant.grantId;
  const principal = () => ({
    kind: "owner" as const,
    peerKey,
    authority: { ...scheduleLineageOfBinding(verified), grantId: owner.grant.grantId },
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
    await cron.add(
      { ...timer, enabled: false, schedule: { kind: "stream", command: ["echo"] } },
      { streamOperatorSource: fixture.snapshot },
    );
    await cron.add(timer);
    await addRemote(cron, {
      v: 2,
      clawId: original.clawId,
      generation: "different",
    });
    const legacyRoot = await crypto.subtle.generateKey("Ed25519", false, ["sign", "verify"]);
    const rootPub = formatEd25519PublicKey(
      new Uint8Array(await crypto.subtle.exportKey("raw", legacyRoot.publicKey)),
    );
    await cron.add(timer, {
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
    const ownerDevice = await request();
    expect(
      await recovery.complete(connection, ownerDevice.pending.operationId, ownerDevice.proof),
    ).toBe(true);
    asMember();
    expect(await recovery.register("member")).toBe(true);
    const pending = await request();
    const before = authority.current()!.client_trust!;
    const { challenge, proof } = await prepareUpgrade();
    control.approved = challenge;
    expect(
      await Promise.all([recovery.commitBinding(proof), recovery.commitBinding(proof)]),
    ).toEqual([true, false]);
    const updated = authority.current()!.client_trust!;
    verified = updated.binding;
    expect(verified.rootPin).toBe(pin);
    expect(verified.bindingDigest).toBe(challenge.bindingDigest);
    expect(verified.generation).toBe(original.generation);
    expect(updated.publicBinding).toMatchObject({
      revision: 1,
      keyRevision: 1,
      predecessorDigest: original.bindingDigest,
      grantDigest: challenge.request.grantDigest,
    });
    expect(updated.publicBinding?.grantDigest).not.toBe(before.publicBinding?.grantDigest);
    expect(updated.subjects).toEqual(
      before.subjects.map(({ registration, devices }) => ({
        registration: { ...registration, bindingDigest: challenge.bindingDigest },
        devices,
        pending: null,
      })),
    );
    expect(await recovery.complete(connection, pending.pending.operationId, pending.proof)).toBe(
      false,
    );
    cron.stop();
    await cron.waitForIdle();
    await closeOpenClawStateDatabaseAsync();
    cron = resetCron(state.stateDir, scheduler);
    context.cron = cron;
    const restored = await open();
    expect(restored.current()?.client_trust).toEqual(updated);
    expect(await restored.clientRecovery.commitBinding(proof)).toBe(false);
    const { signer } = await createBrowserDevice(nativeMlDsa87);
    const fresh = await restored.clientRecovery.prepare(connection, signer.keys, {
      method: "kit",
      peerKey: peer(19),
    });
    if (!fresh) {
      throw new Error("missing post-upgrade challenge");
    }
    expect(fresh.bindingDigest).toBe(verified.bindingDigest);
    const recovered = await proveClientRecoveryEnrollment(
      member.kit,
      await clientRecoveryEnrollmentForRequest(fresh),
      signer,
      nativeRecoveryMlDsa87,
    );
    expect(await restored.clientRecovery.complete(connection, fresh.operationId, recovered)).toBe(
      true,
    );
    const saved = await cron.readJob(job.id);
    if (!saved) {
      throw new Error("job disappeared");
    }
    expect(saved.operatorSource?.source.snapshot.openclawIdPrincipal).toEqual(principal());
    expect(JSON.stringify(saved)).not.toContain(pin);
    expect(JSON.stringify(saved)).not.toContain(originalKey);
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
    owner.grant.grantId = "replacement-grant";
    await expect(restore()).rejects.toThrow();
    owner.grant.grantId = grantId;
    const service = previewService(restored, state.stateDir);
    try {
      expect(await service.resetImpact("local_operator")).toMatchObject({
        scheduledWork: { enabled: 1, disabled: 1 },
      });
    } finally {
      await service.stop();
    }
  } finally {
    setOpenClawIdTunnelPrincipalLookup(undefined);
    cron.stop();
    await scheduler.stop();
    clearRuntimeConfigSnapshot();
  }
});

it("suspends only the retiring generation's scheduled work after a signed reset", async ({
  state,
}) => {
  state.applyEnv();
  const config = {
    gateway: { openclawId: { enabled: true } },
    agents: { defaults: { workspace: path.join(state.stateDir, "workspace") } },
  };
  setRuntimeConfigSnapshot(config);
  const scheduler = createTestGatewayScheduler();
  const cron = resetCron(state.stateDir, scheduler);
  const { discovery, publication, publish } = discoveryStub();
  const context = await setup(() => cron, publication);
  const { owner, authority } = context;
  const original = authority.current()!.client_trust!.binding;
  const peerKey = `iroh:${"7c".repeat(32)}`;
  let verified = original;
  const principal = () => ({
    kind: "owner" as const,
    peerKey,
    authority: { ...scheduleLineageOfBinding(verified), grantId: owner.grant.grantId },
  });
  setOpenClawIdTunnelPrincipalLookup((key) => (key === peerKey ? principal() : undefined));
  const gateway = createContext([], () => config);
  gateway.resolveGatewayContext = () => gateway;
  gateway.cron = cron;
  try {
    await publish(authority);
    const profile = await ensureCanonicalGatewayOwnerProfile("Synthetic owner");
    const fixture = await recoveryFixture(state.stateDir, profile.id, {
      config,
      context: gateway,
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
    const reset = await armSignedReset(context, discovery);
    expect((await reset.commit()).committed).toBe(true);
    verified = authority.current()!.client_trust!.binding;
    expect(verified.generation).toBe("g2");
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

it("rejects an upgrade after the current registration is superseded and restores a complete installation without setup", async ({
  state,
}) => {
  state.applyEnv();
  const { registration, local, prepareUpgrade, recovery, open, source } = await setup();
  const before = await readStoredClaw();
  const attempt = await prepareUpgrade();
  local.approved = attempt.challenge;
  const dispatch = sqliteWorkerOwnerProbe.command(stateWriter, async (command, args, scope) => {
    if (command.type === "pluginState.replace") {
      registration.holder = Symbol("replacement");
    }
    return scope.execute(command, args);
  });
  try {
    await expect(recovery.commitBinding(attempt.proof)).rejects.toThrow(
      /Failed to replace plugin state namespace/,
    );
  } finally {
    dispatch.mockRestore();
  }
  const registrationOwner = source.exclusiveRegistration!;
  const current = registrationOwner.current.bind(registrationOwner);
  registrationOwner.current = (binding) => current({ ...binding, bindingDigest: digest(88) });
  expect(await recovery.prepareBinding()).toBeNull();
  registrationOwner.current = (binding) => ({ ...current(binding)!, run: Symbol("another run") });
  expect(await recovery.prepareBinding()).toBeNull();
  registrationOwner.current = current;
  registration.holder = null;
  expect(await recovery.prepareBinding()).toBeNull();
  expect(await readStoredClaw()).toEqual(before);
  await closeOpenClawStateDatabaseAsync();
  registration.run = Symbol("restored run");
  registration.holder = Symbol("acquired");
  local.approved = null;
  const restored = await open();
  expect(await recovery.prepareBinding()).toBeNull();
  expect(restored.current()).toEqual(before);
  expect(restored.clientRecovery.status()).toEqual(recovery.status());
  const fresh = await prepareUpgrade(restored);
  local.approved = fresh.challenge;
  expect(await restored.clientRecovery.commitBinding(fresh.proof)).toBe(true);
});

it("requires fresh local approval, signing key custody and both roles, not possession of copied keys", async ({
  state,
}) => {
  state.applyEnv();
  const { local, source, owner, recovery, prepareUpgrade, open } = await setup();
  const before = await readStoredClaw();
  expect(await recovery.prepareBinding()).toBeNull();
  const unapproved = await prepareUpgrade();
  await expect(recovery.commitBinding(unapproved.proof)).rejects.toThrow(/approval/);
  local.approved = unapproved.challenge;
  expect(await recovery.commitBinding(unapproved.proof)).toBe(false);
  const expired = await prepareUpgrade();
  local.approved = expired.challenge;
  const clock = vi.spyOn(Date, "now").mockReturnValue(expired.challenge.expiresAtMs);
  try {
    await expect(recovery.commitBinding(expired.proof)).rejects.toThrow(/approval/);
  } finally {
    clock.mockRestore();
  }
  const copied = await prepareUpgrade();
  local.approved = copied.challenge;
  local.custody = false;
  await expect(recovery.commitBinding(copied.proof)).rejects.toThrow(/approval/);
  expect(await recovery.prepareBinding()).toBeNull();
  local.custody = true;
  const partial = await prepareUpgrade();
  local.approved = partial.challenge;
  expect(
    await recovery.commitBinding(partial.proof.replace('"currentGateway":', '"missing":')),
  ).toBe(false);
  const changed = await prepareUpgrade();
  local.approved = changed.challenge;
  source.liveGrant = () => ({ ...owner.grant, grantId: "new-grant" });
  await expect(recovery.commitBinding(changed.proof)).rejects.toThrow(/approval/);
  source.liveGrant = () => owner.grant;
  if (!local.inputs) {
    throw new Error("missing binding");
  }
  local.inputs.ownerKey = owner.registration.recoveryKey;
  expect(await recovery.prepareBinding()).toBeNull();
  const outstanding = await prepareUpgrade();
  local.approved = outstanding.challenge;
  await closeOpenClawStateDatabaseAsync();
  expect(await (await open()).clientRecovery.commitBinding(outstanding.proof)).toBe(false);
  expect(await readStoredClaw()).toEqual(before);
});

it("rechecks complete inventory at SQLite admission and leaves all registrations intact on failure", async ({
  state,
}) => {
  state.applyEnv();
  const { recovery, prepareUpgrade, local, asMember, request } = await setup();
  asMember();
  expect(await recovery.register("member")).toBe(true);
  await request();
  const original = await readStoredClaw();
  const { proof, challenge, inventory } = await prepareUpgrade();
  local.approved = challenge;
  const dispatch = sqliteWorkerOwnerProbe.command(stateWriter, async (command, args, scope) => {
    if (command.type === "pluginState.replace") {
      inventory.nodes[0]!.scopeDigest = digest(18);
    }
    return scope.execute(command, args);
  });
  try {
    await expect(recovery.commitBinding(proof)).rejects.toThrow();
  } finally {
    dispatch.mockRestore();
  }
  expect(await recovery.commitBinding(proof)).toBe(false);
  expect(await readStoredClaw()).toEqual(original);
  if (!local.inputs) {
    throw new Error("missing input");
  }
  local.inputs.inventory = { ...inventory, subjects: inventory.subjects.slice(0, 1) };
  expect(await recovery.prepareBinding()).toBeNull();
});

type RuntimeStart = Parameters<typeof import("./tunnel-runtime.js").startTunnelRuntime>[0] & {
  answerBrowserChannel?: (
    start: BrowserChannelStart,
  ) => Promise<{ challenge: Bytes; finish(frame: Bytes): Promise<BrowserChannelAdmission> } | null>;
};
const tunnel = vi.hoisted(() => ({ push: vi.fn(), start: vi.fn<(input: RuntimeStart) => void>() }));
// mock-isolation: The tunnel child is external transport; tests observe its start input and membership pushes.
vi.mock("./tunnel-runtime.js", () => ({
  startTunnelRuntime: async (input: RuntimeStart) => {
    tunnel.start(input);
    return {
      settings: input.settings,
      supervisor: {
        status: () => ({ state: "running", endpointKey: input.boundEndpointKey() ?? peer(1) }),
      },
      pushMembership: tunnel.push,
      stop: async () => {},
    };
  },
}));
function peer(n: number): IrohEndpointKey {
  return `iroh:${n.toString(16).padStart(2, "0").repeat(32)}`;
}

it("recovers an exact Discovery acknowledgment on startup and keeps route and grant predecessors independent", async ({
  state,
}) => {
  state.applyEnv();
  const listing: NonNullable<ReturnType<GrantPublisher["inputs"]>> = {
    membershipRevision: 7,
    inventory: { subjects: [], nodes: [] },
    members: [],
    owners: [],
    nodes: [],
    serverKey: peer(1),
  };
  let remote: Awaited<ReturnType<GrantPublisher["read"]>> = null;
  const sent: Parameters<GrantPublisher["send"]>[1][] = [];
  const receipts: (string | undefined)[] = [];
  let offline = false;
  const publication: GrantPublisher = {
    inputs: () => listing,
    sign: async () => {
      throw new Error("missing signer");
    },
    read: async () => remote,
    send: async (_, evidence, _signal, receipt) => {
      if (offline) {
        throw new Error("offline");
      }
      receipts.push(receipt);
      const trust = (await readStoredClaw())!.client_trust!;
      expect(trust.delivery?.pending?.evidence).toEqual(evidence);
      const pinned = { binding: trust.publicBinding!, bindingDigest: trust.binding.bindingDigest };
      const verified =
        evidence.publication !== undefined
          ? await verifyDiscoveryProjection(
              { ...pinned, previous: remote?.checkpoint ?? null },
              evidence.publication,
              evidence.projection,
              nativeMlDsa87,
            )
          : remote;
      const routing = evidence.route
        ? await verifyDiscoveryRoute(
            { ...pinned, previous: remote?.route ?? null },
            evidence.route,
            nativeMlDsa87,
          )
        : null;
      if (!verified || (!routing && !remote)) {
        throw new Error("unverified");
      }
      remote = {
        checkpoint: verified.checkpoint,
        route: routing?.checkpoint ?? remote!.route,
        serverKey: routing?.serverKey ?? remote!.serverKey,
      };
      sent.push(evidence);
      if (sent.length === 5) {
        registration.holder = null;
      }
      if (sent.length === 1) {
        throw new Error("lost acknowledgment");
      }
      return remote;
    },
  };
  const { recovery, open, owner, member, prepareUpgrade, local, registration } = await setup(
    undefined,
    publication,
  );
  const signal = new AbortController().signal;
  await expect(recovery.publish(signal)).rejects.toThrow("lost acknowledgment");
  const initial = (await readStoredClaw())!.client_trust!.delivery!.pending!.target;
  expect(initial.checkpoint.membershipRevision).toBe(7);
  expect(JSON.stringify(sent)).not.toContain(owner.registration.recoveryKey);
  expect(JSON.stringify(sent)).not.toContain(owner.kit);
  await closeOpenClawStateDatabaseAsync();
  const restored = await open();
  const service = createOpenClawIdService({
    createAuthority: async () => restored,
    getStateDir: () => state.stateDir,
    getConfig: () => ({
      enabled: true,
      relayUrl: "https://relay.test",
      discoveryUrl: "https://discovery.test",
    }),
    getGatewayServer: () => undefined,
    log: { info() {}, warn() {} },
  });
  try {
    await service.reconcileRuntimePolicy();
    await vi.waitFor(
      () =>
        expect(restored.current()?.client_trust?.delivery).toEqual({
          accepted: initial,
          pending: null,
        }),
      { timeout: 15000 },
    );
    expect(sent).toHaveLength(1);
    expect((await service.linkStatus()).publication).toMatchObject({
      state: "published",
      refreshAt: expect.any(Number),
    });
    offline = true;
    listing.membershipRevision++;
    expect(await service.publish()).toMatchObject({ state: "failed" });
    expect((await service.linkStatus()).publication).toMatchObject({
      state: "failed",
      retryAt: expect.any(Number),
    });
  } finally {
    await service.stop();
  }
  offline = false;
  listing.membershipRevision++;
  const publish = () => restored.clientRecovery.publish(signal);
  await publish();
  const advanced = restored.current()!.client_trust!.delivery!.accepted!;
  expect(advanced.checkpoint.membershipRevision).toBe(9);
  listing.serverKey = peer(2);
  await publish();
  expect(Object.keys(sent[2]!)).toEqual(["route"]);
  const routed = restored.current()!.client_trust!.delivery!.accepted!;
  expect(routed.route.revision).toBe(1);
  expect(routed.checkpoint).toEqual(advanced.checkpoint);
  listing.membershipRevision++;
  listing.inventory = {
    subjects: [
      ...listing.inventory.subjects,
      { grant: member.grant, registration: null, devices: [] },
    ],
    nodes: [{ nodeId: "node", grantId: "node-1", keyId: digest(30), scopeDigest: digest(31) }],
  };
  listing.nodes = [{ grantId: "node-1", peer: peer(3) }];
  await expect(publish()).rejects.toThrow();
  listing.members = [{ grantId: member.grant.grantId, role: "operator", peers: [] }];
  remote = initial;
  await expect(publish()).rejects.toThrow();
  expect(sent).toHaveLength(3);
  remote = routed;
  await publish();
  const updated = restored.current()!.client_trust!.delivery!.accepted!;
  expect(updated.route).toEqual(routed.route);
  expect(updated.checkpoint.membershipRevision).toBe(10);
  expect(sent[3]).not.toHaveProperty("route");
  expect(JSON.stringify(sent[3])).not.toContain(member.grant.grantId);
  expect(sent[3]?.publication && JSON.parse(sent[3].projection).projection).toEqual({
    members: [{ accountId: "member", role: "operator" }],
    memberPeerKeys: [],
    ownerPeerKeys: [],
    nodePeerKeys: [peer(3)],
  });

  const { proof, challenge } = await prepareUpgrade(restored);
  local.approved = challenge;
  expect(await restored.clientRecovery.commitBinding(proof)).toBe(true);
  registration.holder = null;
  await expect(publish()).rejects.toThrow();
  expect(sent).toHaveLength(4);
  await closeOpenClawStateDatabaseAsync();
  registration.run = Symbol("restart");
  const reopened = await open();
  const resume = () => reopened.clientRecovery.publish(signal);
  await expect(resume()).rejects.toThrow();
  expect(sent).toHaveLength(4);
  registration.holder = Symbol("predecessor");
  await expect(resume()).rejects.toThrow();
  expect(sent).toHaveLength(5);
  expect((await readStoredClaw())?.client_trust?.delivery?.accepted).toEqual(updated);
  registration.holder = Symbol("successor");
  await resume();
  expect(sent).toHaveLength(5);
  const rotated = reopened.current()!.client_trust!.delivery!.accepted!;
  expect(rotated.checkpoint).toMatchObject({
    membershipRevision: 10,
    grantDigest: updated.checkpoint.grantDigest,
    projectionDigest: updated.checkpoint.projectionDigest,
    bindingDigest: challenge.bindingDigest,
  });
  expect(rotated.route.revision).toBe(2);
  expect(receipts[4]).toBe(proof);
  expect(sent[4]).not.toHaveProperty("receipt");
});

it("keeps a signed reset closed through interrupted suspension and lost publication until exact readback and fresh enrollment", async ({
  state,
}) => {
  state.applyEnv();
  const scheduler = createTestGatewayScheduler();
  let cron = resetCron(state.stateDir, scheduler);
  let installed = true;
  try {
    const signal = new AbortController().signal;
    let remote: Awaited<ReturnType<GrantPublisher["read"]>> = null;
    const { source, authority, recovery, open, owner, host, connection, registration } =
      await setup(() => (installed ? cron : undefined), {
        inputs: () => ({
          membershipRevision: 1,
          inventory: { subjects: [], nodes: [] },
          members: [],
          owners: [],
          nodes: [],
          serverKey: peer(1),
        }),
        sign: async () => {
          throw new Error("unexpected signer");
        },
        read: async () => remote,
        send: async () => {
          remote = authority.current()!.client_trust!.delivery!.pending!.target;
          return remote;
        },
      });
    await recovery.publish(signal);
    const initial = authority.current()!.client_trust!;
    const lineage = scheduleLineageOfBinding(initial.binding);
    const local = await cron.add(timer);
    const retired = await addRemote(cron, lineage);
    await cron.start();
    const successor = await gatewaySigner();
    const issued = await issueOwnerKit(
      { clawId: "claw", generation: "g2", accountId: "owner" },
      await gatewayKeyId(successor.publicKey),
      nativeRecoveryMlDsa87,
    );
    const fresh = await provision("owner", 2, issued.context.rootPin, issued.kit);
    const publisher = source.publication!;
    publisher.sign = async (_, bytes) => base64urlToBytes(await successor.sign(bytes));
    let approved = "";
    let saved = false;
    let account = true;
    let custody = true;
    let outcome: Awaited<
      ReturnType<NonNullable<ClientRecoveryTrustSource["resetOwner"]>["readOutcome"]>
    > = null;
    const publishIfApproved = vi.fn<
      NonNullable<ClientRecoveryTrustSource["resetOwner"]>["publishIfApproved"]
    >(async (record) => {
      const stored = (await readStoredClaw())!.client_trust!;
      expect(stored.pendingReset?.suspension?.stopRequested).toBe(0);
      expect(JSON.stringify(record)).not.toContain(fresh.registration.recoveryKey);
      expect(JSON.stringify(record)).not.toContain(fresh.kit);
      const plan = await prepareClawReset(record.request);
      const proof = await plan.prepareProof(record.evidence, nativeMlDsa87);
      const verified = await proof.verify(record.proof);
      if (!verified) {
        throw new Error("unverified");
      }
      remote = {
        checkpoint: verified.checkpoint,
        route: verified.route,
        serverKey: verified.serverKey,
      };
      outcome = {
        operationId: record.request.operationId,
        resetDigest: proof.resetDigest,
        head: remote,
      };
      throw new Error("lost reset acknowledgment");
    });
    source.resetOwner = {
      inputs: () => ({
        replacement: {
          generation: "g2",
          rootPin: issued.context.rootPin,
          ownerKey: issued.publicKey,
          gatewayKey: successor.publicKey,
          recoveryKey: fresh.registration.recoveryKey,
          grantId: fresh.grant.grantId,
          scopeDigest: fresh.grant.scopeDigest,
        },
        audience: "gateway.local",
        serverKey: peer(2),
        inviteIds: ["invite"],
        approvalIds: [],
        sessionIds: [],
      }),
      directLocalOwner: () => true,
      verifiesPublishedListing: (_, head) =>
        head.checkpoint.publicationDigest ===
        initial.delivery?.accepted?.checkpoint.publicationDigest,
      confirmsImpact: (plan) => plan.resetDigest === approved,
      acknowledgesSavedKit: () => saved,
      approvesAccount: () => account,
      verifiesKeyCustodyAndFreshness: () => custody,
      readOutcome: async () => outcome,
      publishIfApproved,
    };
    async function prepare() {
      const approval = await recovery.prepareReset("local_operator");
      if (!approval) {
        throw new Error("missing plan");
      }
      const plan = await prepareClawReset(approval.request);
      const proof = await plan.prepareProof(approval.evidence, nativeMlDsa87);
      const text = canonicalize({
        binding: plan.binding,
        owner: await proveOwnership(issued.kit, proof.owner, nativeRecoveryMlDsa87),
        gateway: await successor.sign(proof.gateway),
        currentGateway: await host.sign(proof.currentGateway),
      });
      return { approval, commit: () => recovery.commitReset({ proof: text, signal }) };
    }
    expect(await recovery.prepareReset("tunnel")).toBeNull();
    registration.holder = null;
    expect(await recovery.prepareReset("local_operator")).toBeNull();
    expect((await cron.readJob(local.id))?.enabled).toBe(true);
    registration.holder = Symbol("current");
    const canceled = await prepare();
    recovery.cancelReset(canceled.approval.request.operationId);
    expect(await canceled.commit()).toBe(false);
    const attempt = await prepare();
    expect(attempt.approval.impact.affected.map((job) => job.id)).toEqual([retired.id]);
    await expect(attempt.commit()).rejects.toThrow(/approval/);
    expect(await attempt.commit()).toBe(false);
    async function consent() {
      const proposal = await prepare();
      approved = proposal.approval.resetDigest;
      return proposal;
    }
    await expect((await consent()).commit()).rejects.toThrow(/approval/);
    saved = true;
    account = false;
    await expect((await consent()).commit()).rejects.toThrow(/approval/);
    account = true;
    custody = false;
    await expect((await consent()).commit()).rejects.toThrow(/approval/);
    custody = true;
    const offline = await consent();
    remote = null;
    await expect(offline.commit()).rejects.toThrow(/predecessor/);
    expect(await recovery.prepareReset("local_operator")).toBeNull();
    remote = initial.delivery!.accepted;
    const released = await consent();
    registration.holder = null;
    await expect(released.commit()).rejects.toThrow(/approval/);
    registration.holder = Symbol("reacquired");
    const displaced = await consent();
    const loseAtWrite = sqliteWorkerOwnerProbe.command(
      stateWriter,
      async (command, args, scope) => {
        if (command.type === "pluginState.replace") {
          registration.holder = Symbol("superseding");
        }
        return scope.execute(command, args);
      },
    );
    try {
      await expect(displaced.commit()).rejects.toThrow(/Failed to replace plugin state namespace/);
    } finally {
      loseAtWrite.mockRestore();
    }
    expect((await readStoredClaw())?.client_trust).toEqual(initial);
    const stale = await consent();
    await cron.remove(retired.id);
    const other = await addRemote(cron, lineage);
    await expect(stale.commit()).rejects.toThrow(/approval/);
    expect(await stale.commit()).toBe(false);
    expect(authority.current()?.client_trust).toEqual(initial);
    const confirmed = await consent();
    const admission = sqliteWorkerOwnerProbe.admission(workerAdmission, (request, grant, admit) => {
      if (request.stage === "commit" && recovery.status()?.pendingResetOperationId) {
        installed = false;
      }
      return admit(request, grant);
    });
    try {
      await expect(confirmed.commit()).rejects.toThrow(/scheduler changed/);
    } finally {
      admission.mockRestore();
    }
    expect(JSON.stringify(await readStoredClaw())).not.toContain(issued.kit);
    expect(JSON.stringify(await readStoredClaw())).not.toContain(owner.kit);
    cron.stop();
    await cron.waitForIdle();
    await closeOpenClawStateDatabaseAsync();
    installed = true;
    const reopened = (await open()).clientRecovery;
    expect(reopened.status()?.revision).toBe(1);
    cron = resetCron(state.stateDir, scheduler, () => reopened.resumeSuspension());
    await cron.start();
    expect((await cron.readJob(other.id))?.enabled).toBe(false);
    expect((await cron.readJob(local.id))?.enabled).toBe(true);
    const { signer } = await createBrowserDevice(nativeMlDsa87);
    expect(
      await reopened.prepare(connection, signer.keys, { method: "kit", peerKey: peer(19) }),
    ).toBeNull();
    await expect(reopened.publish(signal)).rejects.toThrow();
    expect(publishIfApproved).not.toHaveBeenCalled();
    outcome = "unapplied";
    registration.holder = null;
    await expect(reopened.publish(signal)).rejects.toThrow();
    expect(publishIfApproved).not.toHaveBeenCalled();
    registration.holder = Symbol("restored");
    const publishing = reopened.publish(signal);
    const concurrent = reopened.publish(signal);
    await Promise.all([
      expect(publishing).rejects.toThrow(/lost reset acknowledgment/),
      expect(concurrent).rejects.toThrow(/lost reset acknowledgment/),
    ]);
    expect(publishIfApproved).toHaveBeenCalledOnce();
    await closeOpenClawStateDatabaseAsync();
    const final = (await open()).clientRecovery;
    const target = (await readStoredClaw())!.client_trust!.delivery!.pending!.target;
    const exact = {
      operationId: confirmed.approval.request.operationId,
      resetDigest: approved,
      head: target,
    };
    outcome = { ...exact, resetDigest: digest(99) };
    await expect(final.publish(signal)).rejects.toThrow();
    expect(
      await final.prepare(connection, signer.keys, { method: "kit", peerKey: peer(19) }),
    ).toBeNull();
    outcome = exact;
    registration.holder = null;
    await expect(final.publish(signal)).rejects.toThrow();
    expect(final.status()?.pendingResetOperationId).toBe(exact.operationId);
    registration.holder = Symbol("successor registration");
    await expect(final.publish(signal)).resolves.toMatchObject({ state: "published" });
    expect(publishIfApproved).toHaveBeenCalledTimes(1);
    expect(final.status()?.pendingResetOperationId).toBeUndefined();
    fresh.registration.bindingDigest = target.checkpoint.bindingDigest;
    Object.assign(owner, fresh);
    const request = await final.prepare(connection, signer.keys, {
      method: "kit",
      peerKey: peer(19),
    });
    if (!request) {
      throw new Error("expected fresh enrollment");
    }
    const enrollment = await proveClientRecoveryEnrollment(
      issued.kit,
      await clientRecoveryEnrollmentForRequest(request),
      signer,
      nativeRecoveryMlDsa87,
    );
    expect(await final.complete(connection, request.operationId, enrollment)).toBe(true);
  } finally {
    cron.stop();
    await cron.waitForIdle();
  }
});

function liveFixture(stateDir: string) {
  let loseUpdateReply = true;
  const connection = {};
  const memberConnection = {};
  const identity = { accountId: "owner", clawId: "example", generation: "g1" };
  const context = {
    ...identity,
    hostname: "example.test",
    grantId: "grant-1",
    audience: "local.test",
  };
  let approved: BindingApproval | undefined;
  const run = Symbol("run");
  let instance: symbol | null = Symbol("instance");
  let stale = false;
  let unlinked = false;
  let holder = "synthetic";
  let pendingPin: string | undefined;
  let leaseSigner: Parameters<LiveAuthorityInputs["exclusiveRegistration"]>[0] | undefined;
  let server = peer(18);
  let remote: Awaited<ReturnType<LiveAuthorityInputs["publication"]["read"]>> = null;
  let authorized = false;
  let accepted = 0;
  let sends = 0;
  const inputs: LiveAuthorityInputs = {
    localSetup: (c) => (c === connection ? context : null),
    authenticatedAccount: (c) =>
      c === connection ? identity.accountId : c === memberConnection ? "alice" : null,
    approvesSetup: (c, a) => c === connection && equal(a, approved),
    exclusiveRegistration: (signer) => {
      leaseSigner = signer;
      return {
        run,
        current: ({ clawId, bindingDigest }) =>
          instance && (pendingPin ?? remote?.checkpoint.bindingDigest) === bindingDigest
            ? { run, instance, clawId, bindingDigest }
            : null,
        subscribe: () => () => {},
        stop: async () => {},
        status: () =>
          unlinked
            ? { state: "unlinked", clawId: identity.clawId }
            : instance
              ? { state: "held", holder, remainingMs: 1 }
              : { state: stale ? "stale" : "held_elsewhere" },
      };
    },
    serverKey: () => server,
    notifyOwners: async () => false,
    publication: {
      read: async () => remote,
      async send(_, evidence, _signal, receipt, request) {
        sends++;
        if (!authorized) {
          throw new Error("fresh authorization required");
        }
        if (remote && approved && evidence.publication && !receipt && !request) {
          const plan = await prepareClawBinding(approved.request);
          const next = await verifyDiscoveryProjection(
            {
              binding: plan.binding,
              bindingDigest: plan.bindingDigest,
              previous: remote.checkpoint,
            },
            evidence.publication,
            evidence.projection,
            nativeMlDsa87,
          );
          if (!next) {
            throw new Error("invalid update");
          }
          remote = { ...remote, checkpoint: next.checkpoint };
          if (loseUpdateReply) {
            throw new Error("lost update reply");
          }
          return remote;
        }
        if (
          !approved ||
          !equal(request, approved.request) ||
          !request ||
          !receipt ||
          !evidence.publication ||
          !evidence.route
        ) {
          throw new Error("missing setup evidence");
        }
        const plan = await prepareClawBinding(request);
        if (!(await plan.verify(receipt, nativeMlDsa87))) {
          throw new Error("invalid receipt");
        }
        const state = { binding: plan.binding, bindingDigest: plan.bindingDigest, previous: null };
        const verified = await verifyDiscoveryProjection(
          state,
          evidence.publication,
          evidence.projection,
          nativeMlDsa87,
        );
        const route = await verifyDiscoveryRoute(state, evidence.route, nativeMlDsa87);
        if (!verified || !route) {
          throw new Error("invalid listing");
        }
        remote = {
          checkpoint: verified.checkpoint,
          route: route.checkpoint,
          serverKey: route.serverKey,
        };
        accepted++;
        throw new Error("lost reply");
      },
    },
  };
  let discovery = true;
  const open = (resetScheduler?: () => CronService) =>
    createOpenClawIdService({
      resetScheduler,
      v2: inputs,
      getStateDir: () => stateDir,
      getGatewayServer: () => undefined,
      getConfig: () => ({
        enabled: true,
        relayUrl: "https://relay.example.test",
        discoveryUrl: discovery ? "https://example.test" : undefined,
        loaderDomain: "example.test",
      }),
      log: { info: vi.fn(), warn: vi.fn() },
    });
  return {
    open,
    discovery: (value: boolean) => {
      discovery = value;
    },
    inputs,
    setRemote: (target: NonNullable<typeof remote>) => {
      remote = target;
    },
    pin: () => leaseSigner?.pin(),
    rotate: (next = holder, successor?: string) => {
      pendingPin = successor;
      holder = next;
      instance = Symbol("reacquired");
    },
    unlink: () => {
      instance = null;
      unlinked = true;
    },
    release: () => {
      instance = null;
    },
    stale: (value: boolean) => {
      stale = value;
    },
    route: (value: IrohEndpointKey) => {
      server = value;
    },
    connection,
    memberConnection,
    identity,
    approve: (a: BindingApproval) => {
      approved = a;
    },
    authorize: () => {
      authorized = true;
    },
    acknowledgeUpdates: () => {
      loseUpdateReply = false;
    },
    counts: () => ({ accepted, sends }),
  };
}
async function enrollFirstOwner(
  f: ReturnType<typeof liveFixture>,
  service: ReturnType<ReturnType<typeof liveFixture>["open"]>,
) {
  const api = (await service.liveAuthority())!;
  const key = (await api.setupKey(f.connection))!;
  const initial = await issueOwnerKit(f.identity, key.gatewayKeyId, nativeRecoveryMlDsa87);
  const setupApproval = (await api.prepareSetup(f.connection, {
    ownerKey: initial.publicKey,
    rootPin: initial.context.rootPin,
    recoveryKey: await clientRecoveryPublicKey(initial.kit, initial.context, nativeRecoveryMlDsa87),
  }))!;
  f.approve(setupApproval);
  const plan = await prepareClawBinding(setupApproval.request);
  expect(
    await api.commitSetup(f.connection, {
      bindingDigest: plan.bindingDigest,
      ownerProof: await proveOwnership(initial.kit, plan.owner, nativeRecoveryMlDsa87),
    }),
  ).toBe(true);
  f.authorize();
  await service.publish();
  expect(await service.publish()).toMatchObject({ state: "published" });
  const { signer: first } = await createBrowserDevice(nativeMlDsa87);
  const request = (await api.prepareDevice(f.connection, first.keys, {
    method: "kit",
    peerKey: peer(19),
  }))!;
  const proof = await proveClientRecoveryEnrollment(
    initial.kit,
    await clientRecoveryEnrollmentForRequest(request),
    first,
    nativeRecoveryMlDsa87,
  );
  expect(await api.commitDevice(f.connection, request.operationId, proof)).toBe(true);
  await service.publish();
  expect(await service.publish()).toMatchObject({ state: "published" });
  return { api, initial, plan, request, first };
}

it("publishes a newer device on restart after losing a refresh acknowledgment", async ({
  state,
}) => {
  state.applyEnv();
  const f = liveFixture(state.stateDir);
  let service = f.open();
  try {
    const { api, initial } = await enrollFirstOwner(f, service);
    expect(await service.publish()).toMatchObject({ state: "failed", retryable: true });
    const { signer } = await createBrowserDevice(nativeMlDsa87);
    const request = (await api.prepareDevice(f.connection, signer.keys, {
      method: "kit",
      peerKey: peer(20),
    }))!;
    const proof = await proveClientRecoveryEnrollment(
      initial.kit,
      await clientRecoveryEnrollmentForRequest(request),
      signer,
      nativeRecoveryMlDsa87,
    );
    expect(await api.commitDevice(f.connection, request.operationId, proof)).toBe(true);
    expect((await readStoredClaw())?.client_trust).toMatchObject({
      revision: 3,
      delivery: { pending: { target: { checkpoint: { membershipRevision: 2 } } } },
    });
    await service.stop();
    await closeOpenClawStateDatabaseAsync();
    f.acknowledgeUpdates();
    service = f.open();
    const live = (await service.liveAuthority())!;
    expect(await service.publish()).toMatchObject({ state: "published", snapshotSeq: 3 });
    expect(live.browserMembership()?.admitted).toEqual([peer(19), peer(20)]);
    expect((await readStoredClaw())?.client_trust?.delivery).toMatchObject({
      accepted: { checkpoint: { membershipRevision: 3 } },
      pending: null,
    });
  } finally {
    await service.stop();
  }
});

it("resumes a stored GitHub requester after v2 authority hydration", async ({ state }) => {
  state.applyEnv();
  const f = liveFixture(state.stateDir);
  let service = f.open();
  const loading = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const load = authorityKey.loadV2GatewaySigner;
  try {
    const { api } = await enrollFirstOwner(f, service);
    const principal = api.browserMembership()!.principal(peer(19))!;
    expect(principal.kind).toBe("owner");
    const profile = await ensureCanonicalGatewayOwnerProfile("Synthetic owner");
    const { target } = await recoveryFixture(state.stateDir, profile.id, { localOperator: true });
    const stored = encodeGitHubPublicationRequester({
      version: 1,
      actor: { kind: "operator", profileId: profile.id },
      authenticationSource: "non-member",
      scopes: ["operator.admin"],
      openclawIdPrincipal: principal,
      grant: null,
    });
    const recover = () =>
      admitGitHubPublicationRequester(target, {
        stored,
        getCommittedRuntimeConfig: () => ({ gateway: { openclawId: { enabled: true } } }),
      });
    await service.stop();
    f.discovery(false);
    using signerLoad = vi.spyOn(authorityKey, "loadV2GatewaySigner");
    signerLoad.mockImplementationOnce(async (...args) => {
      loading.resolve();
      await resume.promise;
      return load(...args);
    });
    service = f.open();
    const starting = service.reconcileRuntimePolicy();
    await loading.promise;
    await expect(recover()).rejects.toBeInstanceOf(GitHubPublicationRecoveryPendingError);
    resume.resolve();
    await starting;
    const recovered = await recover();
    try {
      expect(encodeGitHubPublicationRequester(recovered.requester.snapshot)).toBe(stored);
      expect(recovered.requester.assertCurrent).not.toThrow();
    } finally {
      recovered.release();
    }
  } finally {
    resume.resolve();
    await service.stop();
  }
});

it("forgets a retired v2 installation on startup and accepts ordinary setup again", async ({
  state,
}) => {
  state.applyEnv();
  const f = liveFixture(state.stateDir);
  let service = f.open();
  try {
    const { api } = await enrollFirstOwner(f, service);
    const accountUnlinkUrl = "https://claws.example.test/?unlink=example";
    expect(await service.linkSummary("local_operator")).toMatchObject({
      version: 2,
      linked: true,
      accountUnlinkUrl,
    });
    expect(await service.linkSummary("tunnel")).not.toMatchObject({ accountUnlinkUrl });
    expect(await service.unlink.preview("local_operator")).toEqual({ accountUnlinkUrl });
    expect(await service.unlink.preview("tunnel")).toMatchObject({
      ok: false,
      code: "not_local_operator",
    });
    expect(await service.unlink.run("local_operator", f.identity.clawId)).toMatchObject({
      ok: false,
      code: "not_available",
    });
    await expect(api.retire(f.identity.clawId)).rejects.toThrow("not retired");
    expect(api.status()).toBeDefined();
    await service.stop();
    await closeOpenClawStateDatabaseAsync();
    let lease: ReturnType<typeof createRegistrationLease>;
    f.inputs.exclusiveRegistration = (signer) => {
      lease = createRegistrationLease({
        signer,
        audience: "local.test",
        retryMs: 1000,
        transport: {
          challenge: async () => digest(7),
          lease: async () => ({ status: "unlinked" }),
        },
      });
      return lease;
    };
    service = f.open();
    const cancelRuns = vi.fn(async (_ids: readonly string[]) => 1);
    const captureConnections = vi.fn(() => ["remote-run"]);
    const stopPredecessorWork = vi.fn(async () => ({ status: "stopped" as const }));
    service.bindEffects(async () => ({
      captureConnections,
      cancelRuns,
      stopPredecessorWork,
      closeConnections: vi.fn(),
      revokeDeviceTokens: async (tokens) => [...tokens],
    }));
    const restored = (await service.liveAuthority())!;
    expect(restored.status()?.clawId).toBe(f.identity.clawId);
    lease!.start();
    await vi.waitFor(() => expect(restored.status()).toBeUndefined(), { timeout: 5000 });
    expect(await readStoredClaw()).toBeUndefined();
    expect(captureConnections).toHaveBeenCalledWith([peer(19)]);
    expect(cancelRuns).toHaveBeenCalledWith(["remote-run"]);
    expect(stopPredecessorWork).toHaveBeenCalledWith({
      v: 2,
      clawId: f.identity.clawId,
      generation: f.identity.generation,
    });
    expect(restored.browserMembership()).toBeNull();
    expect(await service.linkSummary()).toEqual({ version: 2, linked: false });
    expect(await restored.setupKey(f.connection)).not.toBeNull();
    await service.stop();
    await closeOpenClawStateDatabaseAsync();
    service = f.open();
    expect((await service.liveAuthority())?.status()).toBeUndefined();
  } finally {
    await service.stop();
  }
});

for (const outcome of ["rejected", "acknowledgement lost"] as const) {
  it(`recovers a retired v2 installation after a clear failure: ${outcome}`, async ({ state }) => {
    state.applyEnv();
    setRuntimeConfigSnapshot({
      gateway: {
        roles: {
          definitions: {
            reader: { scopes: ["operator.read"], agents: "*", sessions: { others: "invited" } },
          },
        },
      },
    });
    const f = liveFixture(state.stateDir);
    let service = f.open();
    try {
      const { api } = await enrollFirstOwner(f, service);
      const owner = { kind: "owner" as const };
      const assertCurrent = () => {};
      const { revision, digest: stateDigest } = await api.membership.list(owner, assertCurrent);
      const invite = await api.membership.mutate(
        owner,
        {
          action: "inviteMember",
          role: "reader",
          audience: { kind: "email", value: "unclaimed@example.test" },
          placeholder: true,
          expiresAtMs: Date.now() + 60_000,
          revision,
          digest: stateDigest,
        },
        assertCurrent,
      );
      if (!("profileId" in invite) || !invite.profileId) {
        throw new Error("Missing invitation placeholder");
      }
      const { profileId } = invite;
      expect(await prepareUserProfileRoleAuthority(profileId)).toBeDefined();
      await service.stop();
      await closeOpenClawStateDatabaseAsync();
      const acquire = vi.fn(async () => ({ status: "unlinked" }) as const);
      let lease: ReturnType<typeof createRegistrationLease>;
      f.inputs.exclusiveRegistration = (signer) => {
        lease = createRegistrationLease({
          signer,
          audience: "local.test",
          retryMs: 250,
          transport: { challenge: async () => digest(7), lease: acquire },
        });
        return lease;
      };
      const clear = clawStore.clearStoredClaw;
      let blocked = outcome === "rejected";
      using attempts = vi.spyOn(clawStore, "clearStoredClaw").mockImplementation(async (guard) => {
        if (blocked) {
          throw new Error("storage unavailable");
        }
        await clear(guard);
        if (outcome === "acknowledgement lost") {
          throw new Error("acknowledgement lost");
        }
      });
      service = f.open();
      const stopPredecessorWork = vi.fn(async () => ({ status: "stopped" as const }));
      service.bindEffects(async () => ({
        captureConnections: () => [],
        closeConnections: () => {},
        revokeDeviceTokens: async (tokens) => [...tokens],
        stopPredecessorWork,
      }));
      const restored = (await service.liveAuthority())!;
      lease!.start();
      if (blocked) {
        await vi.waitFor(() =>
          expect(service.status()).toMatchObject({
            state: "failed",
            reason: expect.stringMatching(/unlink/i),
          }),
        );
        expect((await readStoredClaw())?.claw_id).toBe(f.identity.clawId);
        expect(await restored.setupKey(f.connection)).toBeNull();
        expect(await prepareUserProfileRoleAuthority(profileId)).toBeDefined();
        blocked = false;
      }
      await vi.waitFor(
        async () => {
          expect(await service.linkSummary()).toEqual({ version: 2, linked: false });
        },
        { timeout: 5000 },
      );
      expect(await readStoredClaw()).toBeUndefined();
      expect(stopPredecessorWork).toHaveBeenCalledWith({
        v: 2,
        clawId: f.identity.clawId,
        generation: f.identity.generation,
      });
      expect(await restored.setupKey(f.connection)).not.toBeNull();
      expect(acquire).toHaveBeenCalledOnce();
      if (outcome === "acknowledgement lost") {
        expect(attempts).toHaveBeenCalledOnce();
      }
      await service.stop();
      await closeOpenClawStateDatabaseAsync();
      service = f.open();
      expect((await service.liveAuthority())?.status()).toBeUndefined();
      expect(await prepareUserProfileRoleAuthority(profileId)).toBeUndefined();
    } finally {
      await service.stop();
      clearRuntimeConfigSnapshot();
    }
  });
}

it("delivers a saved kit-use notice when the restarted Gateway acquires registration", async ({
  state,
}) => {
  state.applyEnv();
  const f = liveFixture(state.stateDir);
  let service = f.open();
  try {
    const { request } = await enrollFirstOwner(f, service);
    await service.stop();
    await closeOpenClawStateDatabaseAsync();
    const notify = vi.fn(async () => true);
    f.inputs.notifyOwners = notify;
    let lease: ReturnType<typeof createRegistrationLease>;
    f.inputs.exclusiveRegistration = (signer) => {
      lease = createRegistrationLease({
        signer,
        audience: "local.test",
        retryMs: 1_000,
        transport: {
          challenge: async () => digest(7),
          async lease(clawId, _statement, signal) {
            const head = await f.inputs.publication.read(clawId, signal);
            return {
              status: "granted",
              holder: "0f8fad5b-d9cb-469f-a165-70867728950e",
              validForMs: 30_000,
              current: { projection: head?.checkpoint, route: head?.route },
            };
          },
        },
      });
      return lease;
    };
    service = f.open();
    await service.liveAuthority();
    expect((await readStoredClaw())?.client_trust?.notices).toHaveLength(1);
    expect(notify).not.toHaveBeenCalled();
    lease!.start();
    await vi.waitFor(() => expect(lease.status().state).toBe("held"));
    await vi.waitFor(
      async () => expect((await readStoredClaw())?.client_trust?.notices).toEqual([]),
      { timeout: 5000 },
    );
    expect(notify).toHaveBeenCalledExactlyOnceWith(f.identity.clawId, {
      type: "notify_owners",
      event: "kit_used",
      ref: request.operationId,
    });
  } finally {
    await service.stop();
  }
});

it("requires live owner approval for the signed peer and reports success only after publication", async ({
  state,
  onTestFinished,
}) => {
  state.applyEnv();
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const f = liveFixture(state.stateDir);
  const relay = createCeremonyRelay("https://example.test", async () => {
    throw new Error("No network");
  });
  relay.listEnrollments = async () => [];
  f.inputs.ceremony = { relay, audience: "local.test", loaderOrigin: null };
  const service = f.open();
  try {
    const { api, plan, request } = await enrollFirstOwner(f, service);
    const { signer: second } = await createBrowserDevice(nativeMlDsa87);
    expect(
      await api.prepareDevice(f.connection, second.keys, { method: "approval", peerKey: peer(19) }),
    ).toBeNull();
    using serve = vi.spyOn(api.enrollment, "serve");
    const poll = async () => {
      serve.mockClear();
      vi.advanceTimersToNextTimer();
      await serve.mock.results[0]?.value;
      expect(serve).toHaveBeenCalledTimes(1);
    };

    const item = {
      requestId: "second-device",
      accountId: f.identity.accountId,
      keys: second.keys,
      method: "approval" as const,
      peerKey: peer(20),
    };
    let challenge: ClientRecoveryRequest | undefined;
    let deviceProof: unknown = null;
    let result: boolean | undefined;
    relay.listEnrollments = async () => (result === undefined ? [item] : []);
    relay.postChallenge = async (_claw, _holder, _id, value, signature) => {
      expect(
        await verifyEnrollmentChallenge(value, plan.binding.gatewayKey, signature, nativeMlDsa87),
      ).toBe(true);
      challenge = value;
      vi.advanceTimersToNextTimer();
    };
    relay.readProof = async () => deviceProof;
    relay.postResult = async (_claw, _holder, _id, value) => {
      result = value.ok;
    };
    await poll();
    if (!challenge) {
      throw new Error("Missing signed challenge");
    }
    const { operationId } = challenge;
    const code = await deviceEnrollmentCode(challenge);
    expect(api.enrollment.pending()).toMatchObject({ operationId, code, role: "owner" });
    const leaving = new AbortController();
    const waiting = api.enrollment.approve(operationId, code, () => {}, leaving.signal);
    await vi.waitFor(() => expect(api.enrollment.pending()).toBeNull());
    expect(api.status()?.revision).toBe(2);
    leaving.abort();
    await expect(waiting).rejects.toThrow();
    expect(api.enrollment.pending()).toMatchObject({ operationId, code, role: "owner" });
    deviceProof = await proveDeviceEnrollment(challenge, second);
    expect(await api.commitDevice(f.connection, operationId, deviceProof)).toBe(false);
    await poll();
    expect(api.enrollment.pending()).toMatchObject({ operationId, code, role: "owner" });
    const different = `${code.startsWith("A") ? "B" : "A"}${code.slice(1)}`;
    expect(await api.enrollment.approve(operationId, different, () => {})).toEqual({
      ok: false,
      refused: "no_matching_request",
    });
    expect(await api.enrollment.approve(operationId, code.replace("-", "_"), () => {})).toEqual({
      ok: false,
      refused: "no_matching_request",
    });
    expect(await api.enrollment.approve("other", code, () => {})).toEqual({
      ok: false,
      refused: "no_matching_request",
    });
    await expect(
      api.enrollment.approve(operationId, code, () => {
        throw new Error("Disconnected");
      }),
    ).rejects.toThrow("Disconnected");
    const incumbent = api.browserMembership()!;
    expect(incumbent.admitted).toEqual([peer(19)]);
    const context = createContext([], () => ({ gateway: { openclawId: { enabled: true } } }));
    const params = { operationId, code: code.toLowerCase() };
    const method = "openclawId.enrollment.approve";
    const approve = async (local: boolean) => {
      const respond = vi.fn();
      await openclawIdHandlers[method]!({
        req: { id: "approve", type: "req", method, params },
        params,
        client: {
          connect: gatewayConnect(["operator.admin"]),
          internal: local
            ? { isLocalClient: true }
            : {
                openclawIdPeerKey: peer(19),
                openclawIdPrincipal: {
                  kind: "owner",
                  peerKey: peer(19),
                  authority: {
                    v: 2,
                    clawId: f.identity.clawId,
                    generation: f.identity.generation,
                    grantId: request.grantId,
                  },
                },
              },
        },
        isWebchatConnect: () => false,
        respond,
        context: { ...context, openclawIdService: service },
      });
      return respond.mock.calls[0];
    };
    expect(await approve(false)).toMatchObject([false, undefined, expect.anything()]);
    expect(await approve(true)).toEqual([true, { ok: true }]);
    expect(incumbent.isCurrent()).toBe(true);
    const committed = (await readStoredClaw())!;
    expect(committed.client_trust).toMatchObject({
      revision: 3,
      delivery: { accepted: { checkpoint: { membershipRevision: 2 } } },
    });
    expect(clawOriginOfRecord(committed)).toBe("https://example.test");
    expect(await api.enrollment.approve(operationId, code, () => {})).toEqual({
      ok: false,
      refused: "no_matching_request",
    });
    await poll();
    expect(result).toBeUndefined();
    await service.publish();
    expect(await service.publish()).toMatchObject({ state: "published" });
    await poll();
    expect(result).toBe(true);
    expect(incumbent.isCurrent()).toBe(true);
    expect(api.browserMembership()?.admitted).toEqual([peer(19), peer(20)]);
    expect((await readStoredClaw())?.client_trust?.notices).toHaveLength(1);
    // Another copy of this claw takes over: its address no longer admits anyone here.
    const connected = api.browserMembership()!;
    f.release();
    expect(connected.isCurrent()).toBe(false);
    expect(connected.principal(peer(19))).toBeUndefined();
    expect(api.browserMembership()).toBeNull();
  } finally {
    await service.stop();
  }
});
it("resumes the approved live reset on fresh leases before and after Discovery applies it", async ({
  state,
}) => {
  await checkLiveReset(state, false);
});

it("stops the old claw's work on a reset after its last device expired", async ({ state }) => {
  await checkLiveReset(state, true);
});

it("replays unfinished reset cleanup after a Gateway restart", async ({ state }) => {
  await checkLiveReset(state, false, true);
});

/** A command that survived a Gateway restart, with no record of who started it. */
function runUnknownCommand() {
  const session = createProcessSessionFixture({ id: "unknown", backgrounded: true });
  const cancel = vi.fn(async () => {});
  // SAFETY: stopping and listing read only these durable functions.
  Object.assign(session, {
    unitWithoutRequester: "unknown.service",
    sessionKey: "agent:main:main",
    durable: { cancel, observe: async () => {} },
  });
  addSession(session);
  finishRestoringServices();
  // SAFETY: a stop with no active reply reads only these members of the Gateway context.
  const context = {
    resolveGatewayContext: () => undefined,
    logGateway: { warn: vi.fn(), info: vi.fn() },
  } as unknown as GatewayRequestContext;
  return {
    cancel,
    end: () => markExited(session, 0, null, "completed"),
    effects: createOpenClawIdRemovalEffects({
      clients: () => [],
      context: () => context,
      log: { warn: vi.fn() },
    }),
  };
}

afterEach(() => {
  resetProcessRegistryForTests();
  resetRestoredServices();
});

async function checkLiveReset(state: OpenClawTestState, noDevices: boolean, interrupted = false) {
  state.applyEnv();
  const f = liveFixture(state.stateDir);
  const scheduler = createTestGatewayScheduler();
  let cron = resetCron(state.stateDir, scheduler);
  let activeJob: ReturnType<typeof markCronJobActive>;
  let holder = "first";
  let issued: Awaited<ReturnType<typeof issueOwnerKit>>;
  let approval: { operationId: string; resetDigest: string; owner: string } | undefined;
  const applied = Promise.withResolvers<void>();
  const outcomeRead = Promise.withResolvers<void>();
  const sends: string[] = [];
  const createReset = vi.fn<NonNullable<LiveAuthorityInputs["ceremony"]>["relay"]["createReset"]>(
    async (_, __, { gatewayKeyId: keyId }) => {
      issued = await issueOwnerKit(
        { ...f.identity, generation: "g2" },
        keyId,
        nativeRecoveryMlDsa87,
      );
      return { requestId: "original-request", code: "ABCD2345" };
    },
  );
  f.inputs.ceremony = {
    audience: "local.test",
    loaderOrigin: "https://loader.example.test",
    relay: {
      listEnrollments: async () => [],
      postChallenge: async () => {},
      readProof: async () => null,
      postResult: async () => {},
      createReset,
      async readReset() {
        return approval
          ? { state: "approved", approval }
          : {
              state: "keys",
              keys: {
                generation: "g2",
                ownerKey: issued.publicKey,
                rootPin: issued.context.rootPin,
                recoveryKey: await clientRecoveryPublicKey(
                  issued.kit,
                  issued.context,
                  nativeRecoveryMlDsa87,
                ),
                acknowledged: { impact: true, savedKit: true },
              },
            };
      },
      async postPlan(_, __, ___, { plan, evidence }) {
        const reset = await prepareClawReset(plan);
        const proof = await reset.prepareProof(evidence, nativeMlDsa87);
        approval = {
          operationId: plan.operationId,
          resetDigest: proof.resetDigest,
          owner: await proveOwnership(issued.kit, proof.owner, nativeRecoveryMlDsa87),
        };
      },
      async publish(_, current, requestId) {
        sends.push(`${current}:${requestId}`);
        const target = (await readStoredClaw())!.client_trust!.delivery!.pending!.target;
        f.setRemote(target);
        applied.resolve();
        throw new Error("lost acknowledgment");
      },
      async readOutcome() {
        outcomeRead.resolve();
        if (holder === "first" || (holder === "second" && sends.length > 0)) {
          throw new Error("offline");
        }
        if (sends.length === 0) {
          return null;
        }
        const target = (await readStoredClaw())!.client_trust!.delivery!.pending!.target;
        return {
          resetDigest: approval!.resetDigest,
          checkpoints: { projection: target.checkpoint, route: target.route },
        };
      },
    },
  };
  const cleanup = Promise.withResolvers<void>();
  const unknown = runUnknownCommand();
  let stuck = false;
  let attempts = 0;
  let mostAttempts = 0;
  const stopPredecessorWork = vi.fn(async (lineage: ScheduleLineage) => {
    mostAttempts = Math.max(mostAttempts, ++attempts);
    await new Promise((resolve) => {
      setTimeout(resolve, 50);
    });
    attempts -= 1;
    if (interrupted) {
      await cleanup.promise;
    }
    if (stuck) {
      return { status: "unconfirmed" as const };
    }
    return unknown.effects.stopPredecessorWork!(lineage);
  });
  let service = f.open(() => cron);
  const bindWork = () =>
    service.bindEffects(async () => ({
      captureConnections: () => [],
      closeConnections: () => {},
      revokeDeviceTokens: async (tokens) => [...tokens],
      stopPredecessorWork,
      countUnknownCommands: unknown.effects.countUnknownCommands,
    }));
  bindWork();
  const restart = async (next: string) => {
    await service.stop();
    cron.stop();
    await closeOpenClawStateDatabaseAsync();
    holder = next;
    f.rotate(next, (await readStoredClaw())?.client_trust?.binding.bindingDigest);
    cron = resetCron(state.stateDir, scheduler);
    service = f.open(() => cron);
    bindWork();
    await service.resumeResetSuspension();
    await cron.start();
    return (await service.liveAuthority())!;
  };
  try {
    await cron.start();
    const enrolled = await enrollFirstOwner(f, service);
    const { initial, plan } = enrolled;
    let api = enrolled.api;
    const { signer: another } = await createBrowserDevice(nativeMlDsa87);
    const request = (await api.prepareDevice(f.connection, another.keys, {
      method: "kit",
      peerKey: peer(20),
    }))!;
    const proof = await proveClientRecoveryEnrollment(
      initial.kit,
      await clientRecoveryEnrollmentForRequest(request),
      another,
      nativeRecoveryMlDsa87,
    );
    expect(await api.commitDevice(f.connection, request.operationId, proof)).toBe(true);
    const { signer: replacement } = await createBrowserDevice(nativeMlDsa87);
    const replacing = (await api.prepareDevice(f.connection, replacement.keys, {
      method: "kit",
      peerKey: peer(19),
    }))!;
    const replacementProof = await proveClientRecoveryEnrollment(
      initial.kit,
      await clientRecoveryEnrollmentForRequest(replacing),
      replacement,
      nativeRecoveryMlDsa87,
    );
    expect(await api.commitDevice(f.connection, replacing.operationId, replacementProof)).toBe(
      true,
    );
    await service.publish();
    expect(await service.publish()).toMatchObject({ state: "published" });
    expect(api.browserMembership()?.admitted).toEqual([peer(19), peer(20)]);
    if (noDevices) {
      await service.stop();
      const stored = (await readStoredClaw())!;
      const windows = { ownerDeviceSeconds: 1, memberPeerKeySeconds: 1, nodeSeconds: 1 };
      const idle = await expireLivePeers(stored.client_trust!, windows, Number.MAX_SAFE_INTEGER);
      await writeStoredClaw({ ...stored, client_trust: idle! });
      service = f.open(() => cron);
      bindWork();
      api = (await service.liveAuthority())!;
      await service.publish();
      expect(await service.publish()).toMatchObject({ state: "published" });
      expect((await readStoredClaw())!.client_trust!.subjects.flatMap((s) => s.devices)).toEqual(
        [],
      );
    }
    const oldJob = await addRemote(cron, {
      v: 2,
      clawId: f.identity.clawId,
      generation: f.identity.generation,
    });
    expect(api.status()?.revision).toBe(noDevices ? 5 : 4);
    const localJob = await cron.add(timer);
    activeJob = markCronJobActive(oldJob.id, {
      stateIdentityKey: captureOpenClawStateReadContext().admission.identity.key,
      storeKey: cron.getStoreKey(),
    });
    const waitForState = (reset: typeof api.reset, expected: "publication_pending" | "published") =>
      new Promise<void>((resolve) => {
        const check = () => {
          if (reset.status().state === expected) {
            unsubscribe();
            resolve();
          }
        };
        const unsubscribe = reset.subscribe(check);
        check();
      });
    using readOutcome = vi.spyOn(f.inputs.ceremony.relay, "readOutcome");
    const invalidated = new AbortController();
    invalidated.abort();
    const refused = vi.fn();
    const params = { action: "start" };
    await openclawIdHandlers["openclawId.reset"]!({
      req: { id: "reset", type: "req", method: "openclawId.reset", params },
      params,
      client: { connect: gatewayConnect(["operator.admin"]), internal: { isLocalClient: true } },
      isWebchatConnect: () => false,
      respond: refused,
      signal: invalidated.signal,
      context: {
        ...createContext([], () => ({ gateway: { openclawId: { enabled: true } } })),
        openclawIdService: service,
      },
    });
    expect(refused).toHaveBeenCalledWith(false, undefined, expect.anything());
    expect(createReset).not.toHaveBeenCalled();
    expect(api.reset.status().state).toBe("idle");
    await api.reset.start(() => {});
    expect(createReset.mock.calls[0]?.[2].impact.scheduledWork).toEqual({
      suspended: 1,
      retained: 1,
    });
    await waitForState(api.reset, "publication_pending");
    await vi.waitFor(() =>
      expect(stopPredecessorWork).toHaveBeenCalledExactlyOnceWith({
        v: 2,
        clawId: f.identity.clawId,
        generation: "g1",
      }),
    );
    expect(sends).toEqual([]);
    expect((await cron.readJob(oldJob.id))?.enabled).toBe(false);
    expect((await cron.readJob(localJob.id))?.enabled).toBe(true);
    expect(api.status()?.suspension?.stopRequested).toBe(1);
    expect(readOutcome).not.toHaveBeenCalled();
    let pending: typeof api;
    if (interrupted) {
      await service.stop();
      clearCronJobActive(oldJob.id, activeJob);
      activeJob = undefined;
      const callsBeforeRestart = stopPredecessorWork.mock.calls.length;
      pending = await restart("second");
      await vi.waitFor(() =>
        expect(stopPredecessorWork.mock.calls.length).toBeGreaterThan(callsBeforeRestart),
      );
      expect((await readStoredClaw())!.client_trust!.pendingReset).toBeTruthy();
      expect(sends).toEqual([]);
      stuck = true;
      cleanup.resolve();
      await vi.waitFor(() => expect(service.stopUnconfirmed()).toBe(true));
      const respond = vi.fn();
      const query = { action: "status" };
      await openclawIdHandlers["openclawId.reset"]!({
        req: { id: "status", type: "req", method: "openclawId.reset", params: query },
        params: query,
        client: { connect: gatewayConnect(["operator.admin"]), internal: { isLocalClient: true } },
        isWebchatConnect: () => false,
        respond,
        context: {
          ...createContext([], () => ({ gateway: { openclawId: { enabled: true } } })),
          openclawIdService: service,
        },
      });
      expect(respond).toHaveBeenCalledWith(true, {
        ...pending.reset.status(),
        error: expect.stringContaining("OpenClaw keeps trying"),
      });
      expect(sends).toEqual([]);
      stuck = false;
    } else {
      clearCronJobActive(oldJob.id, activeJob);
      activeJob = undefined;
      await outcomeRead.promise;
      expect(api.status()?.suspension?.stopRequested).toBe(0);
      pending = await restart("second");
    }
    expect(pending.reset.status()).toMatchObject({
      state: "publication_pending",
      requestId: "original-request",
      operationId: approval!.operationId,
    });
    expect(f.pin()?.bindingDigest).toBe(pending.status()?.bindingDigest);
    expect(f.pin()?.bindingDigest).not.toBe(plan.bindingDigest);
    expect(pending.browserMembership()).toBeNull();
    await expect(pending.reset.start(() => {})).rejects.toThrow(/in progress/);
    await applied.promise;
    const recovering = await restart("third");
    await waitForState(recovering.reset, "published");
    expect(unknown.cancel).not.toHaveBeenCalled();
    expect(service.stopUnconfirmed()).toBe(false);
    expect(await service.unknownCommands()).toEqual({ count: 1, endedAccess: "g1" });
    expect(mostAttempts).toBe(1);
    expect(sends).toEqual(["second:original-request"]);
    expect(createReset).toHaveBeenCalledOnce();
    const settled = await restart("fourth");
    expect(settled.status()).toMatchObject({ revision: 1, generation: "g2" });
    expect(settled.status()?.pendingResetOperationId).toBeUndefined();
    expect(f.pin()?.bindingDigest).toBe(settled.status()?.bindingDigest);
    // The reset removes every device, including the replaced browser, and ends the old kit.
    expect((await readStoredClaw())!.client_trust!.subjects).toMatchObject([{ devices: [] }]);
    const { signer } = await createBrowserDevice(nativeMlDsa87);
    const rejoin = await settled.prepareDevice(f.connection, signer.keys, {
      method: "kit",
      peerKey: peer(19),
    });
    expect(rejoin).not.toBeNull();
    await expect(
      proveClientRecoveryEnrollment(
        initial.kit,
        await clientRecoveryEnrollmentForRequest(rejoin!),
        signer,
        nativeRecoveryMlDsa87,
      ),
    ).rejects.toThrow();
  } finally {
    if (activeJob) {
      clearCronJobActive(activeJob.jobId, activeJob);
    }
    cleanup.resolve();
    await service.stop();
    cron.stop();
    await cron.waitForIdle();
  }
}
it("restores unsent setup, reconciles a lost reply, then restores enrollment without replacing custody", async ({
  state,
}) => {
  state.applyEnv();
  const f = liveFixture(state.stateDir);
  const { connection, open } = f;
  const legacy = gatewayKeyPath(state.stateDir);
  const v1 = await loadOrCreateEndpointKey(legacy);
  const keyPath = path.join(state.stateDir, "openclaw-id", "gateway-v2.key");
  let service = open();
  const restart = async () => {
    await service.stop();
    await closeOpenClawStateDatabaseAsync();
    service = open();
    return service.liveAuthority();
  };
  try {
    const api = (await service.liveAuthority())!;
    expect(await api.setupKey({})).toBeNull();
    const key = (await api.setupKey(connection))!;
    expect(await fs.readFile(legacy)).toEqual(v1.key);
    expect(await fs.readFile(keyPath)).not.toEqual(v1.key);
    const issued = await issueOwnerKit(f.identity, key.gatewayKeyId, nativeRecoveryMlDsa87);
    const keys = {
      ownerKey: issued.publicKey,
      rootPin: issued.context.rootPin,
      recoveryKey: await clientRecoveryPublicKey(issued.kit, issued.context, nativeRecoveryMlDsa87),
    };
    const approval = (await api.prepareSetup(connection, keys))!;
    const plan = await prepareClawBinding(approval.request);
    const proof = {
      bindingDigest: plan.bindingDigest,
      ownerProof: await proveOwnership(issued.kit, plan.owner, nativeRecoveryMlDsa87),
    };
    expect(await api.commitSetup(connection, proof)).toBe(false);
    f.approve(approval);
    expect(await api.commitSetup({}, proof)).toBe(false);
    expect(await api.commitSetup(connection, proof)).toBe(true);
    const before = (await readStoredClaw())!;
    expect(clawOriginOfRecord(before)).toBeUndefined();
    expect(before.client_trust?.delivery?.pending?.request).toEqual(approval.request);
    expect(JSON.stringify(before)).not.toContain(issued.kit);
    expect(f.counts().sends).toBe(0);
    const reopened = (await restart())!;
    expect(await reopened.setupKey(connection)).toBeNull();
    const { signer } = await createBrowserDevice(nativeMlDsa87);
    expect(
      await reopened.prepareDevice(connection, signer.keys, { method: "kit", peerKey: peer(19) }),
    ).toBeNull();
    expect(await service.publish()).toMatchObject({ state: "failed" });
    expect(f.counts()).toEqual({ accepted: 0, sends: 1 });
    expect(await readStoredClaw()).toEqual(before);
    f.authorize();
    expect(await service.publish()).toMatchObject({ state: "failed" });
    expect(f.counts().accepted).toBe(1);
    const recovered = (await restart())!;
    expect(await service.publish()).toMatchObject({ state: "published" });
    expect(f.counts()).toEqual({ accepted: 1, sends: 2 });
    expect((await readStoredClaw())?.client_trust?.delivery?.pending).toBeNull();
    const request = (await recovered.prepareDevice(connection, signer.keys, {
      method: "kit",
      peerKey: peer(19),
    }))!;
    const response = await proveClientRecoveryEnrollment(
      issued.kit,
      await clientRecoveryEnrollmentForRequest(request),
      signer,
      nativeRecoveryMlDsa87,
    );
    const held = (await restart())!;
    expect(await held.commitDevice(connection, request.operationId, response)).toBe(true);
    expect(await held.commitDevice(connection, request.operationId, response)).toBe(false);
    const live = (await restart())!;
    expect(live.status()?.revision).toBe(2);
    const capture = vi.fn(() => ["browser"]);
    const close = vi.fn();
    const cancelRuns = vi.fn(async (ids: readonly string[]) => ids.length);
    const deletePushSubscriptions = vi.fn(async (_peerKeys: readonly string[]) => {});
    service.bindEffects(async () => ({
      deletePushSubscriptions,
      captureConnections: capture,
      closeConnections: close,
      cancelRuns,
      revokeDeviceTokens: async () => [],
      removeNodePairings: async () => {},
    }));
    f.discovery(false);
    tunnel.push.mockClear();
    tunnel.start.mockClear();
    await service.reconcileRuntimePolicy();
    expect(tunnel.start).toHaveBeenCalledOnce();
    const runtime = tunnel.start.mock.calls[0]![0];
    expect(runtime.boundEndpointKey()).toBe(peer(18));
    expect(runtime.membership.admitted).toEqual([]);
    expect(runtime.handleApi).toBeUndefined();
    expect(runtime.answerBrowserChannel).toBe(live.answerBrowserChannel);
    expect(await service.prepareLink("local_operator", {})).toMatchObject({
      ok: false,
      code: "not_available",
    });
    f.discovery(true);
    const transport = { clientKey: peer(19), serverKey: peer(18), channelBinding: randomBytes(32) };
    const probe = { ...transport, hello: randomBytes(32) };
    expect(await live.answerBrowserChannel(probe)).toBeNull();
    expect(await service.publish()).toMatchObject({ state: "failed" });
    expect(await live.answerBrowserChannel(probe)).toBeNull();
    expect(await service.publish()).toMatchObject({ state: "published" });
    expect(tunnel.push).toHaveBeenLastCalledWith(2, [peer(19)]);
    const browserOrigin = {
      openclawIdTunnel: true,
      requestHost: "example.test",
      origin: "https://example.test",
      isLocalClient: false,
    };
    expect(checkGatewayWsBrowserOrigin(browserOrigin, {})).toMatchObject({
      ok: true,
      matchedBy: "openclaw-id-claw",
    });
    expect(
      checkGatewayWsBrowserOrigin({ ...browserOrigin, origin: "https://other.test" }, {}).ok,
    ).toBe(false);
    const published = (await readStoredClaw())!.client_trust!;
    const route = {
      serverKey: transport.serverKey,
      checkpoint: published.delivery!.accepted!.route,
    };
    const browser = (device: typeof signer) =>
      beginBrowserChannel(
        {
          ...transport,
          route,
          binding: plan.binding,
          bindingDigest: plan.bindingDigest,
          keys: device.keys,
          role: "owner",
          grantId: request.grantId,
          scopeDigest: request.scopeDigest,
        },
        nativeMlDsa87,
        device.sign.bind(device),
      );
    expect(await live.answerBrowserChannel({ ...probe, serverKey: peer(22) })).toBeNull();
    expect(await live.answerBrowserChannel({ ...probe, clientKey: peer(20) })).toBeNull();
    expect(published.subjects[0]?.devices[0]?.peerKey).toEqual(transport.clientKey);
    const start = async (device = signer) => {
      const client = await browser(device);
      const gateway = (await runtime.answerBrowserChannel!({ ...transport, hello: client.hello }))!;
      const frame = await client.respond(gateway.challenge);
      return { client, gateway, frame };
    };
    const stale = await start();
    f.rotate();
    await expect(stale.gateway.finish(stale.frame)).rejects.toThrow();
    const bad = await start();
    await expect(bad.gateway.finish(new Uint8Array(4691))).rejects.toThrow();
    await expect(bad.gateway.finish(bad.frame)).rejects.toThrow();
    const { client, gateway, frame } = await start();
    const admitted = await gateway.finish(frame);
    expect(await client.accept(admitted.receipt)).toBe(true);
    expect(admitted.grant).toEqual({
      v: 2,
      ...f.identity,
      bindingDigest: plan.bindingDigest,
      grantId: request.grantId,
      scopeDigest: request.scopeDigest,
      role: "owner",
    });
    await expect(gateway.finish(frame)).rejects.toThrow();
    expect(admitted.isCurrent()).toBe(true);
    const unchanged = (await readStoredClaw())!.client_trust!;
    await service.publish();
    expect(await service.publish()).toMatchObject({ state: "published" });
    const refreshed = (await readStoredClaw())!.client_trust!;
    expect(refreshed.revision).toBe(unchanged.revision);
    expect(refreshed.delivery?.accepted?.checkpoint.issuedAtMs).not.toBe(
      unchanged.delivery?.accepted?.checkpoint.issuedAtMs,
    );
    expect(admitted.isCurrent()).toBe(true);
    f.route(peer(20));
    expect(admitted.isCurrent()).toBe(false);
    f.route(peer(18));
    expect(admitted.isCurrent()).toBe(false);
    const renewed = await start();
    const session = await renewed.gateway.finish(renewed.frame);
    f.release();
    service.refreshBrowserChannels();
    expect(tunnel.push).toHaveBeenLastCalledWith(2, []);
    expect(capture).toHaveBeenCalledWith([peer(19)]);
    expect(close).toHaveBeenCalledWith(["browser"]);
    expect(session.isCurrent()).toBe(false);
    expect(await live.answerBrowserChannel(probe)).toBeNull();
    f.rotate();
    service.refreshBrowserChannels();
    expect(tunnel.push).toHaveBeenLastCalledWith(2, [peer(19)]);
    tunnel.push.mockClear();
    f.rotate();
    service.refreshBrowserChannels();
    expect(tunnel.push.mock.calls).toEqual([
      [2, []],
      [2, [peer(19)]],
    ]);
    // The recovery kit replaces this browser's lost keys and ends the session that used them.
    const open19 = await start();
    const replacedSession = await open19.gateway.finish(open19.frame);
    const { binding: listed, subjects: owners } = (await readStoredClaw())!.client_trust!;
    const subscriber = {
      kind: "owner" as const,
      peerKey: peer(19),
      authority: {
        v: 2 as const,
        clawId: listed.clawId,
        generation: listed.generation,
        grantId: owners.find((s) => !s.member)!.registration.grantId,
      },
    };
    expect(admitRecordedOpenClawIdPrincipal(subscriber, "device")).toEqual(subscriber);
    deletePushSubscriptions.mockClear();
    capture.mockClear();
    close.mockClear();
    cancelRuns.mockClear();
    const { signer: fresh } = await createBrowserDevice(nativeMlDsa87);
    const again = (await live.prepareDevice(connection, fresh.keys, {
      method: "kit",
      peerKey: peer(19),
    }))!;
    expect(replacedSession.isCurrent()).toBe(true);
    const savedKey = async () =>
      (await readStoredClaw())!
        .client_trust!.subjects.flatMap((s) => s.devices)
        .find((d) => d.peerKey === peer(19))!.keys.ed25519;
    const oldKey = await savedKey();
    const deletedWhileOldKeysSaved: boolean[] = [];
    deletePushSubscriptions.mockImplementation(async () => {
      deletedWhileOldKeysSaved.push((await savedKey()) === oldKey);
      throw new Error("subscription store unavailable");
    });
    const replacement = await proveClientRecoveryEnrollment(
      issued.kit,
      await clientRecoveryEnrollmentForRequest(again),
      fresh,
      nativeRecoveryMlDsa87,
    );
    expect(await live.commitDevice(connection, again.operationId, replacement)).toBe(true);
    expect(replacedSession.isCurrent()).toBe(false);
    expect(capture).toHaveBeenCalledWith([peer(19)]);
    expect(close).toHaveBeenCalledExactlyOnceWith(["browser"]);
    await vi.waitFor(async () => {
      await service.publish();
      expect(live.browserMembership()?.seq).toBe(3);
    });
    expect(cancelRuns).not.toHaveBeenCalled();
    service.refreshBrowserChannels();
    expect(deletePushSubscriptions.mock.calls).toEqual([[[peer(19)]], [[peer(19)]]]);
    expect(deletedWhileOldKeysSaved).toEqual([true, false]);
    deletePushSubscriptions.mockImplementation(async () => {});
    expect(admitRecordedOpenClawIdPrincipal(subscriber, "device")).toEqual(subscriber);
    expect(admitRecordedOpenClawIdPrincipal(subscriber)).toEqual(subscriber);
    expect(tunnel.push).toHaveBeenLastCalledWith(3, [peer(19)]);
    await expect(start()).rejects.toThrow("Invalid OpenClaw ID browser channel proof");
    const found = await start(fresh);
    expect((await found.gateway.finish(found.frame)).isCurrent()).toBe(true);
    f.discovery(false);
    await restart();
    await service.reconcileRuntimePolicy();
    expect(tunnel.start.mock.calls.at(-1)?.[0].membership).toEqual({
      seq: 3,
      admitted: [peer(19)],
    });
    expect(session.isCurrent()).toBe(false);
    const profile = await ensureCanonicalGatewayOwnerProfile("Synthetic owner");
    const context = createContext([], () => ({ gateway: { openclawId: { enabled: true } } }));
    const principal = {
      kind: "owner" as const,
      peerKey: transport.clientKey,
      authority: {
        v: 2 as const,
        clawId: f.identity.clawId,
        generation: f.identity.generation,
        grantId: request.grantId,
      },
    };
    const snapshot = makeCronStreamOperatorSnapshot({
      profileId: profile.id,
      scopes: ["operator.admin"],
      openclawIdPrincipal: principal,
    });
    const saved = (openclawIdPrincipal: typeof principal) => ({
      snapshot: { ...snapshot, openclawIdPrincipal: structuredClone(openclawIdPrincipal) },
      context,
      assertCurrent() {},
    });
    const recoveries = [
      (from = principal) => {
        const { snapshot: stored, ...rest } = saved(from);
        return restoreScheduledAutomationOperator({
          ...rest,
          source: { kind: "gateway", snapshot: stored },
        });
      },
      (from = principal) => restoreGatewayOperatorSource(saved(from)),
    ];
    for (const resume of recoveries) {
      (await resume()).release();
      (await resume({ ...principal, peerKey: peer(20) })).release();
      for (const other of [
        { ...principal, authority: { ...principal.authority, grantId: "different" } },
        { ...principal, authority: { ...principal.authority, generation: "retired" } },
      ]) {
        await expect(resume(other)).rejects.toMatchObject({ refusal: "sign-in-ended" });
      }
    }
    const starts = tunnel.start.mock.calls.length;
    f.release();
    for (const resume of recoveries) {
      await expect(resume()).rejects.toBeInstanceOf(GatewayOperatorAccessUnavailableError);
    }
    await service.reconcileRuntimePolicy();
    expect(service.status()).toEqual({
      state: "standby",
      reason: "held_elsewhere",
      hostname: "example.test",
    });
    f.stale(true);
    await service.reconcileRuntimePolicy();
    expect(service.status()).toEqual({
      state: "standby",
      reason: "stale",
      hostname: "example.test",
    });
    expect(tunnel.start.mock.calls.length).toBe(starts);
    f.stale(false);
    f.rotate();
    await service.reconcileRuntimePolicy();
    expect(service.status()).toMatchObject({ state: "on" });
    expect(tunnel.start.mock.calls.length).toBe(starts + 1);

    const stored = (await readStoredClaw())!;
    expect(stored.client_trust?.subjects[0]?.devices[0]?.keys).toEqual(fresh.keys);
    await fs.rename(keyPath, keyPath + ".saved");
    await expect(restart()).rejects.toThrow(/missing/);
    await expect(fs.stat(keyPath)).rejects.toMatchObject({ code: "ENOENT" });
    await loadOrCreateEndpointKey(keyPath);
    await expect(restart()).rejects.toThrow(/mismatch/);
    await fs.rename(keyPath + ".saved", keyPath);
    const subject = stored.client_trust!.subjects[0]!;
    subject.registration = { ...subject.registration, grantId: "changed" };
    await writeStoredClaw(stored);
    await expect(restart()).rejects.toThrow(/membership changed/);
  } finally {
    await service.stop();
  }
});
it("does not bootstrap a v2 signer from a v1 installation", async ({ state }) => {
  state.applyEnv();
  const f = liveFixture(state.stateDir);
  await writeStoredClaw(fullClaw());
  const legacy = await readStoredClaw();
  const service = f.open();
  try {
    await expect(service.liveAuthority()).rejects.toThrow(/v2 installation/);
    await expect(service.publish()).rejects.toThrow(/v2 installation/);
    expect(await readStoredClaw()).toEqual(legacy);
    await expect(
      fs.stat(path.join(state.stateDir, "openclaw-id", "gateway-v2.key")),
    ).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    await service.stop();
  }
});

it("keeps member and node grants distinct through join, publication, restart and removal", async ({
  state,
}) => {
  state.applyEnv();
  await checkMemberAndNodeGrants(state.stateDir, "remove");
});

it("ends saved member work when the member is removed", async ({ state }) => {
  state.applyEnv();
  await checkMemberAndNodeGrants(state.stateDir, "endMember");
});

it("keeps saved member work when its device is removed, until the member is removed", async ({
  state,
}) => {
  state.applyEnv();
  await checkMemberAndNodeGrants(state.stateDir, "endDevice");
});

it("ends a member's session but keeps saved work when a browser replaced by kit is removed", async ({
  state,
}) => {
  state.applyEnv();
  await checkMemberAndNodeGrants(state.stateDir, "endReplacedDevice");
});

it("keeps other people connected while each membership change waits to be published", async ({
  state,
}) => {
  state.applyEnv();
  await checkMemberAndNodeGrants(state.stateDir, "connections");
});

it("keeps saved work after a restart with no devices left, until the member is removed", async ({
  state,
}) => {
  state.applyEnv();
  await checkMemberAndNodeGrants(state.stateDir, "expireAll");
});

it("retires member and node grants and pairings together on unlink", async ({ state }) => {
  state.applyEnv();
  await checkMemberAndNodeGrants(state.stateDir, "unlink");
});

it("closes while an unlink still waits for work to stop", async ({ state }) => {
  state.applyEnv();
  await checkMemberAndNodeGrants(state.stateDir, "closeDuringUnlink");
});

it("keeps unlink custody until work cleanup is confirmed", async ({ state }) => {
  state.applyEnv();
  await checkMemberAndNodeGrants(state.stateDir, "unconfirmedUnlink");
});

type Joined = {
  signer: Awaited<ReturnType<typeof createBrowserDevice>>["signer"];
  request: { peerKey: IrohEndpointKey; target: { role: "owner" | "member" | "node" } };
  result: { grantId: string; scopeDigest: string };
};

/** Real channels to one Gateway, whose membership changes while Discovery cannot be updated. */
async function checkConnections(
  f: ReturnType<typeof liveFixture>,
  service: ReturnType<ReturnType<typeof liveFixture>["open"]>,
  api: NonNullable<
    Awaited<ReturnType<ReturnType<ReturnType<typeof liveFixture>["open"]>["liveAuthority"]>>
  >,
  plan: Awaited<ReturnType<typeof prepareClawBinding>>,
  people: Record<string, Joined>,
) {
  const guard = () => {};
  const { serverKey, route } = (await readStoredClaw())!.client_trust!.delivery!.accepted!;
  const channel = async ({ request, signer, result }: Joined) => {
    const transport = {
      serverKey,
      clientKey: request.peerKey,
      channelBinding: randomBytes(32),
    };
    const client = await beginBrowserChannel(
      {
        ...transport,
        binding: plan.binding,
        bindingDigest: plan.bindingDigest,
        route: { serverKey, checkpoint: route },
        keys: signer.keys,
        role: request.target.role,
        ...result,
      },
      nativeMlDsa87,
      signer.sign.bind(signer),
    );
    const gateway = await api.answerBrowserChannel({ ...transport, hello: client.hello });
    return gateway && (await gateway.finish(await client.respond(gateway.challenge)));
  };
  const browserOrigin = {
    origin: "https://example.test",
    requestHost: "localhost",
    isLocalClient: false,
    openclawIdTunnel: true as const,
  };
  const connections = await Promise.all(
    Object.entries(people).map(async ([name, joined]) => {
      const { peerKey } = joined.request;
      const grant = (await channel(joined))!;
      const principal = Object.freeze({ ...api.browserMembership()!.principal(peerKey)! });
      guardBrowserChannel(principal, grant.isCurrent);
      const client = {
        browserOrigin,
        connect: gatewayConnect([]),
        internal: { openclawIdPrincipal: principal },
        authPolicy: captureGatewayAuthPolicy({}, { role: "operator", browserOrigin }),
        socket: { close: vi.fn() },
      };
      return { name, peerKey, principal, client };
    }),
  );
  service.bindEffects(async () => ({
    captureConnections: (peers) =>
      connections.filter((c) => peers.includes(c.peerKey)).map((c) => c.name),
    closeConnections: (names) =>
      connections
        .filter((c) => names.includes(c.name))
        .forEach((c) => c.client.socket.close(1008, "removed")),
    cancelRuns: async (ids) => ids.length,
    revokeDeviceTokens: async (tokens) => [...tokens],
    removeNodePairings: async () => {},
  }));
  await service.reconcileRuntimePolicy();
  const { send } = f.inputs.publication;
  f.inputs.publication.send = async () => {
    throw new Error("Discovery unavailable");
  };
  const stop = onOpenClawIdTunnelPrincipalsChanged(() =>
    disconnectDisallowedGatewayPolicyClients(
      connections.map((c) => c.client),
      {},
    ),
  );
  const change = async (
    op: Record<string, unknown>,
    actor: Parameters<typeof api.membership.mutate>[0] = { kind: "owner" },
  ) => {
    const { revision, digest: stateDigest } = await vi.waitFor(() =>
      api.membership.list(actor, guard),
    );
    return api.membership.mutate(actor, { ...op, revision, digest: stateDigest }, guard);
  };
  const expectConnected = async (...names: string[]) => {
    await vi.waitFor(() =>
      expect(
        connections.filter((c) => !c.client.socket.close.mock.calls.length).map((c) => c.name),
      ).toEqual(names),
    );
    // The channel decides HTTP requests and new sockets too, so a closed one must also be refused.
    expect(
      connections.filter((c) => isOpenClawIdTunnelPrincipalCurrent(c.principal)).map((c) => c.name),
    ).toEqual(names);
    expect(checkGatewayWsBrowserOrigin(browserOrigin, {}).ok).toBe(true);
  };
  const unpublished = async () => {
    const { delivery, revision } = (await readStoredClaw())!.client_trust!;
    return revision - delivery!.accepted!.checkpoint.membershipRevision;
  };
  const ask = async (accountId: string, n: number) => {
    const created = await change({
      action: "inviteMember",
      role: "reader",
      audience: { kind: "account_id", value: accountId },
      expiresAtMs: Date.now() + 60_000,
    });
    if (!("url" in created) || !created.url) {
      throw new Error("No invitation");
    }
    const { signer } = await createBrowserDevice(nativeMlDsa87);
    const request = {
      clawId: f.identity.clawId,
      generation: f.identity.generation,
      bindingDigest: plan.bindingDigest,
      inviteId: created.inviteId!,
      peerKey: peer(n),
      keys: signer.keys,
      target: { role: "member" as const, accountId, label: "Browser" },
    };
    const secret = new URLSearchParams(new URL(created.url).hash.slice(1)).get("secret")!;
    await api.membership.receive(
      {
        requestId: crypto.randomUUID(),
        email: null,
        join: await proveJoin(request, secret, signer.sign.bind(signer)),
        expiresAtMs: Date.now() + 300_000,
      },
      guard,
    );
    const waiting = { inviteId: created.inviteId!, code: await joinCode(request) };
    const { invites } = await api.membership.list({ kind: "owner" }, guard);
    expect(invites.find((invite) => invite.inviteId === waiting.inviteId)?.pending?.code).toBe(
      waiting.code,
    );
    return waiting;
  };
  try {
    const everyone = ["owner", "alice", "bob", "carol", "dave"];
    const denied = await ask("erin", 25);
    await expectConnected(...everyone);
    await change({ action: "deny", inviteId: denied.inviteId });
    await expectConnected(...everyone);
    await change({ action: "approve", ...(await ask("frank", 26)) });
    expect(await unpublished()).toBe(1);
    await expectConnected(...everyone);
    const open = await change({
      action: "inviteMember",
      role: "reader",
      audience: { kind: "account_id", value: "grace" },
      expiresAtMs: Date.now() + 60_000,
    });
    await change({ action: "revokeInvite", inviteId: "inviteId" in open && open.inviteId });
    await expectConnected(...everyone);
    const context = {
      ...(await readStoredClaw())!.client_trust!.binding,
      role: "member" as const,
      accountId: "alice",
    };
    const kit = await issueClientRecoveryKit(context);
    const alice = { kind: "member" as const, accountId: "alice", peerKey: peer(20) };
    await change(
      {
        action: "setRecoveryKey",
        recoveryKey: await clientRecoveryPublicKey(kit, context, nativeRecoveryMlDsa87),
      },
      alice,
    );
    await expectConnected(...everyone);
    await change({ action: "setRole", accountId: "bob", role: "observer" });
    await expectConnected("owner", "alice", "carol", "dave");
    await change({ action: "removeDevice", peerKey: peer(23) });
    await expectConnected("owner", "alice", "dave");
    await change({ action: "removeMember", accountId: "dave" });
    await expectConnected("owner", "alice");
    const { signer } = await createBrowserDevice(nativeMlDsa87);
    const request = (await api.prepareDevice(f.memberConnection, signer.keys, {
      method: "kit",
      peerKey: peer(20),
    }))!;
    const proof = await proveClientRecoveryEnrollment(
      kit,
      await clientRecoveryEnrollmentForRequest(request),
      signer,
      nativeRecoveryMlDsa87,
    );
    expect(await api.commitDevice(f.memberConnection, request.operationId, proof)).toBe(true);
    await expectConnected("owner");
    expect(await unpublished()).toBeGreaterThanOrEqual(5);

    f.inputs.publication.send = send;
    await vi.waitFor(async () =>
      expect(await service.publish()).toMatchObject({ state: "published" }),
    );
    for (const name of ["alice", "bob", "carol", "dave"]) {
      expect(await channel(people[name]!).catch(() => null), name).toBeNull();
    }
    expect((await channel(people.owner!))?.isCurrent()).toBe(true);
  } finally {
    stop();
  }
}

async function checkMemberAndNodeGrants(
  stateDir: string,
  action:
    | "remove"
    | "endMember"
    | "endDevice"
    | "endReplacedDevice"
    | "unlink"
    | "closeDuringUnlink"
    | "unconfirmedUnlink"
    | "expireAll"
    | "connections",
) {
  setRuntimeConfigSnapshot({
    gateway: {
      openclawId: { enabled: true },
      roles: {
        definitions: {
          reader: { scopes: ["operator.read"], agents: "*", sessions: { others: "view" } },
          observer: { scopes: ["operator.read"], agents: "*", sessions: { others: "none" } },
        },
      },
    },
  });
  const f = liveFixture(stateDir);
  let service = f.open();
  try {
    const { api, plan, request: ownerRequest, first } = await enrollFirstOwner(f, service);
    const owner = { kind: "owner" as const };
    const guard = () => {};
    const list = () => api.membership.list(owner, guard);
    const change = async (op: Record<string, unknown>) => {
      const { revision, digest: stateDigest } = await list();
      return api.membership.mutate(owner, { ...op, revision, digest: stateDigest }, guard);
    };
    const join = async (target: JoinTarget, n: number) => {
      const expiresAtMs = Date.now() + 60000;
      const created = await change(
        target.role === "node"
          ? { action: "inviteNode", label: "Mac", expiresAtMs }
          : {
              action: "inviteMember",
              role: "reader",
              audience: { kind: "account_id", value: target.accountId },
              expiresAtMs,
            },
      );
      if (!("url" in created) || !created.url) {
        throw new Error("No invitation");
      }
      const secret = new URLSearchParams(new URL(created.url).hash.slice(1)).get("secret")!;
      const { signer } = await createBrowserDevice(nativeMlDsa87);
      const request = {
        clawId: f.identity.clawId,
        generation: f.identity.generation,
        bindingDigest: plan.bindingDigest,
        inviteId: created.inviteId!,
        peerKey: peer(n),
        keys: signer.keys,
        target,
      };
      const mail = {
        requestId: crypto.randomUUID(),
        email: null,
        join: await proveJoin(request, secret, signer.sign.bind(signer)),
        expiresAtMs: Date.now() + 300_000,
      };
      expect(await api.membership.receive({ ...mail, expiresAtMs: Date.now() }, guard)).toEqual({
        ok: false,
      });
      expect(await api.membership.receive(mail, guard)).toBeNull();
      expect(
        (await list()).invites.find((item) => item.inviteId === created.inviteId)?.expiresAtMs,
      ).toBe(mail.expiresAtMs);
      expect(api.browserMembership()?.admitted).not.toContain(peer(n));
      const approval = {
        action: "approve",
        inviteId: created.inviteId,
        code: await joinCode(request),
      };
      await expect(change({ ...approval, code: "wrong" })).rejects.toThrow();
      await change(approval);
      await expect(change(approval)).rejects.toThrow();
      await service.publish();
      expect(await service.publish()).toMatchObject({ state: "published" });
      const result = await api.membership.receive(mail, guard);
      if (!result?.ok) {
        throw new Error("Missing published grant");
      }
      return { signer, result, request };
    };
    const member = await join({ role: "member", accountId: "alice", label: "Laptop" }, 20);
    if (action === "connections") {
      const bob = await join({ role: "member", accountId: "bob", label: "Tablet" }, 22);
      const carol = await join({ role: "member", accountId: "carol", label: "Desktop" }, 23);
      const dave = await join({ role: "member", accountId: "dave", label: "Phone" }, 24);
      f.acknowledgeUpdates();
      await checkConnections(f, service, api, plan, {
        owner: {
          signer: first,
          request: { peerKey: peer(19), target: { role: "owner" } },
          result: { grantId: ownerRequest.grantId, scopeDigest: await ownerScopeDigest() },
        },
        alice: member,
        bob,
        carol,
        dave,
      });
      return;
    }
    const node = await join(
      {
        role: "node",
        description: {
          display_name: "Mac",
          platform: "macos",
          caps: ["system"],
          commands: ["system.run"],
        },
      },
      21,
    );
    expect(api.browserMembership()?.admitted).toEqual([peer(19), peer(20), peer(21)]);
    const alice = { kind: "member" as const, accountId: "alice", peerKey: peer(20) };
    const runs = [{ runId: "member-run", sessionKey: "agent:main:member-chat" }];
    const describe = vi.fn(() => ({ [peer(20)]: { connections: 1, lastSeenAt: null, runs } }));
    const inventory = await api.membership.list(owner, guard, describe);
    expect(describe).toHaveBeenCalledExactlyOnceWith([peer(19), peer(20)]);
    expect(inventory.members).toMatchObject([
      { devices: [{ connections: 1, runs, approval: "owner", lastSeenAt: expect.any(Number) }] },
    ]);
    const self = await api.membership.list(alice, guard, describe);
    expect(describe).toHaveBeenCalledTimes(1);
    expect(self.members[0]?.devices[0]).not.toHaveProperty("runs");
    expect(self).toMatchObject({
      members: [{ accountId: "alice", hasKit: false }],
      nodes: [],
      invites: [],
    });
    await expect(
      api.membership.mutate(
        alice,
        { action: "removeNode", peerKey: peer(21), revision: self.revision, digest: self.digest },
        guard,
      ),
    ).rejects.toThrow();
    const clear = { action: "clearMemberKit", accountId: "alice" };
    const predecessor = { revision: self.revision, digest: self.digest };
    await expect(
      api.membership.mutate(alice, { ...predecessor, ...clear }, guard),
    ).rejects.toThrow();
    const recoveryKey = bytesToBase64url((await nativeMlDsa87.generate()).publicKey);
    await expect(change({ ...clear, recoveryKey })).rejects.toThrow();
    await api.membership.mutate(
      alice,
      { ...predecessor, action: "setRecoveryKey", recoveryKey },
      guard,
    );
    expect((await list()).members[0]?.hasKit).toBe(true);
    await change(clear);
    expect((await list()).members[0]).toMatchObject({
      accountId: "alice",
      hasKit: false,
      devices: [{ peerKey: peer(20) }],
    });
    await service.publish();
    expect(await service.publish()).toMatchObject({ state: "published" });
    await service.stop();
    service = f.open();
    const live = (await service.liveAuthority())!;
    const published = (await readStoredClaw())!.client_trust!;
    const accepted = published.delivery!.accepted!;
    const admit = (joined: typeof member) => admitOn(live, joined);
    async function admitOn(
      gatewayAuthority: typeof live,
      { request, signer, result }: typeof member,
    ) {
      const transport = {
        serverKey: accepted.serverKey,
        clientKey: request.peerKey,
        channelBinding: randomBytes(32),
      };
      const client = await beginBrowserChannel(
        {
          ...transport,
          binding: plan.binding,
          bindingDigest: plan.bindingDigest,
          route: { serverKey: accepted.serverKey, checkpoint: accepted.route },
          keys: signer.keys,
          role: request.target.role,
          grantId: result.grantId,
          scopeDigest: result.scopeDigest,
        },
        nativeMlDsa87,
        signer.sign.bind(signer),
      );
      const gateway = await gatewayAuthority.answerBrowserChannel({
        ...transport,
        hello: client.hello,
      });
      if (!gateway) {
        throw new Error("No challenge");
      }
      const grant = await gateway.finish(await client.respond(gateway.challenge));
      expect(await client.accept(grant.receipt)).toBe(true);
      return grant;
    }
    const a = await admit(member);
    const b = await admit(node);
    expect(a.grant.role).toBe("member");
    expect(b.grant.role).toBe("node");
    if (action === "endMember" || action === "endDevice" || action === "endReplacedDevice") {
      let session = a;
      if (action === "endReplacedDevice") {
        const context = { ...published.binding, role: "member" as const, accountId: "alice" };
        const kit = await issueClientRecoveryKit(context);
        const head = await live.membership.list(alice, guard);
        await live.membership.mutate(
          alice,
          {
            action: "setRecoveryKey",
            recoveryKey: await clientRecoveryPublicKey(kit, context, nativeRecoveryMlDsa87),
            revision: head.revision,
            digest: head.digest,
          },
          guard,
        );
        const { signer } = await createBrowserDevice(nativeMlDsa87);
        const request = (await live.prepareDevice(f.memberConnection, signer.keys, {
          method: "kit",
          peerKey: peer(20),
        }))!;
        const proof = await proveClientRecoveryEnrollment(
          kit,
          await clientRecoveryEnrollmentForRequest(request),
          signer,
          nativeRecoveryMlDsa87,
        );
        expect(await live.commitDevice(f.memberConnection, request.operationId, proof)).toBe(true);
        expect(a.isCurrent()).toBe(false);
        await vi.waitFor(async () =>
          expect(await service.publish()).toMatchObject({ state: "published" }),
        );
        session = await admit({ ...member, signer });
      }
      expect(session.isCurrent()).toBe(true);
      const captureConnections = vi.fn((peers: readonly string[]) =>
        peers.includes(peer(20)) ? ["member-run"] : [],
      );
      const closeConnections = vi.fn();
      const cancelRuns = vi.fn(async (ids: readonly string[]) => ids.length);
      const removedWhenDeleted: boolean[] = [];
      const deletePushSubscriptions = vi.fn(async (peerKeys: readonly string[]) => {
        const { subjects } = (await readStoredClaw())!.client_trust!;
        removedWhenDeleted.push(
          !subjects.some((s) => s.devices.some((d) => peerKeys.includes(d.peerKey))),
        );
      });
      // A command that never stops must not hold up the removal or the membership changes after it.
      const stopRemovedMember = vi.fn(
        (_profileId: string, _active: ReadonlySet<string>) => new Promise<void>(() => {}),
      );
      service.bindEffects(async () => ({
        captureConnections,
        closeConnections,
        cancelRuns,
        deletePushSubscriptions,
        stopRemovedMember,
        revokeDeviceTokens: async (tokens) => [...tokens],
      }));
      await service.reconcileRuntimePolicy();
      const saved = {
        ...alice,
        role: "reader",
        authority: {
          v: 2 as const,
          clawId: f.identity.clawId,
          generation: f.identity.generation,
          grantId: member.result.grantId,
        },
      };
      const admitted = admitRecordedOpenClawIdPrincipal(saved);
      expect(admitted).toEqual(saved);
      const { membership } = (await service.liveAuthority())!;
      // Reconciliation can still be saving the claw, which makes a concurrent read ask for a retry.
      const head = await vi.waitFor(() => membership.list(owner, guard));
      closeConnections.mockClear();
      cancelRuns.mockClear();
      await membership.mutate(
        owner,
        {
          ...(action === "endMember"
            ? { action: "removeMember", accountId: "alice" }
            : { action: "removeDevice", peerKey: peer(20) }),
          revision: head.revision,
          digest: head.digest,
        },
        guard,
      );
      expect(session.isCurrent()).toBe(false);
      await vi.waitFor(() => expect(deletePushSubscriptions).toHaveBeenCalled());
      expect(deletePushSubscriptions.mock.calls).toEqual([[[peer(20)]]]);
      expect(removedWhenDeleted).toEqual([true]);
      await vi.waitFor(() => expect(closeConnections).toHaveBeenCalledWith(["member-run"]));
      if (action !== "endMember") {
        expect(admitRecordedOpenClawIdPrincipal(saved)).toEqual(saved);
        expect(admitRecordedOpenClawIdPrincipal(saved, "device")).toBeFalsy();
        expect(isOpenClawIdTunnelPrincipalCurrent(admitted!)).toBe(true);
        await service.reconcileRuntimePolicy();
        expect(admitRecordedOpenClawIdPrincipal(saved)).toEqual(saved);
        expect(cancelRuns).not.toHaveBeenCalled();
        expect(stopRemovedMember).not.toHaveBeenCalled();
        const later = await vi.waitFor(() => membership.list(owner, guard));
        await membership.mutate(
          owner,
          {
            action: "removeMember",
            accountId: "alice",
            revision: later.revision,
            digest: later.digest,
          },
          guard,
        );
        await vi.waitFor(() => expect(stopRemovedMember).toHaveBeenCalledOnce());
        expect(admitRecordedOpenClawIdPrincipal(saved)).toBeFalsy();
        expect(isOpenClawIdTunnelPrincipalCurrent(admitted!)).toBe(false);
        return;
      }
      await vi.waitFor(() => expect(cancelRuns).toHaveBeenCalledWith(["member-run"]));
      await vi.waitFor(() => expect(stopRemovedMember).toHaveBeenCalledOnce());
      const active = stopRemovedMember.mock.calls[0]![1];
      expect(active.size).toBeGreaterThan(0);
      expect(active.has(member.result.grantId)).toBe(false);
      await vi.waitFor(() => membership.list(owner, guard));
      const subjects = (await readStoredClaw())!.client_trust!.subjects;
      expect(subjects.some((s) => s.registration.accountId === "alice")).toBe(false);
      expect(admitRecordedOpenClawIdPrincipal(saved)).toBeFalsy();
      expect(isOpenClawIdTunnelPrincipalCurrent(admitted!)).toBe(false);
      await service.reconcileRuntimePolicy();
      expect(admitRecordedOpenClawIdPrincipal(saved)).toBeUndefined();
      return;
    }
    if (action === "closeDuringUnlink" || action === "unconfirmedUnlink") {
      const stopPredecessorWork = vi.fn(() =>
        action === "closeDuringUnlink"
          ? new Promise<never>(() => {})
          : Promise.resolve({ status: "unconfirmed" as const }),
      );
      service.bindEffects(async () => ({
        captureConnections: () => [],
        closeConnections: () => {},
        revokeDeviceTokens: async (tokens) => [...tokens],
        stopPredecessorWork,
      }));
      f.unlink();
      const unlinking = service.reconcileRuntimePolicy();
      await vi.waitFor(() => expect(stopPredecessorWork).toHaveBeenCalledOnce());
      if (action === "closeDuringUnlink") {
        await service.stop();
      }
      await unlinking;
      if (action === "unconfirmedUnlink") {
        expect(a.isCurrent()).toBe(false);
        expect(b.isCurrent()).toBe(false);
        expect(service.status()).toMatchObject({
          state: "failed",
          unlinkPending: true,
          reason: expect.stringMatching(/may still be running/),
        });
        await service.stop();
      }
      expect((await readStoredClaw())?.client_trust?.binding.clawId).toBe(f.identity.clawId);
      service = f.open();
      const retryStop = vi.fn(async () => ({ status: "stopped" as const }));
      service.bindEffects(async () => ({
        captureConnections: () => [],
        closeConnections: () => {},
        revokeDeviceTokens: async (tokens) => [...tokens],
        stopPredecessorWork: retryStop,
      }));
      await service.liveAuthority();
      await service.reconcileRuntimePolicy();
      expect(retryStop).toHaveBeenCalledExactlyOnceWith({
        v: 2,
        clawId: f.identity.clawId,
        generation: f.identity.generation,
      });
      expect(await readStoredClaw()).toBeUndefined();
      await service.reconcileRuntimePolicy();
      expect(retryStop).toHaveBeenCalledOnce();
      return;
    }
    if (action === "expireAll") {
      const saved = {
        ...alice,
        role: "reader",
        authority: {
          v: 2 as const,
          clawId: f.identity.clawId,
          generation: f.identity.generation,
          grantId: member.result.grantId,
        },
      };
      await service.stop();
      const stored = (await readStoredClaw())!;
      const windows = { ownerDeviceSeconds: 1, memberPeerKeySeconds: 1, nodeSeconds: 1 };
      const idle = await expireLivePeers(stored.client_trust!, windows, Number.MAX_SAFE_INTEGER);
      expect(idle!.subjects.flatMap((s) => s.devices)).toEqual([]);
      await writeStoredClaw({ ...stored, client_trust: idle! });
      service = f.open();
      const stopRemovedMember = vi.fn(async () => {});
      service.bindEffects(async () => ({
        captureConnections: () => [],
        closeConnections: () => {},
        revokeDeviceTokens: async (tokens) => [...tokens],
        stopRemovedMember,
      }));
      const empty = (await service.liveAuthority())!;
      await vi.waitFor(async () => {
        await service.publish();
        expect(empty.browserMembership()?.admitted).toEqual([]);
      });
      await service.reconcileRuntimePolicy();
      expect(admitRecordedOpenClawIdPrincipal(saved)).toEqual(saved);
      expect(admitRecordedOpenClawIdPrincipal(saved, "device")).toBeFalsy();
      await expect(admitOn(empty, member)).rejects.toThrow();
      await expect(admitOn(empty, node)).rejects.toThrow();
      await vi.waitFor(async () => {
        const head = await empty.membership.list(owner, guard);
        await empty.membership.mutate(
          owner,
          {
            action: "removeMember",
            accountId: "alice",
            revision: head.revision,
            digest: head.digest,
          },
          guard,
        );
      });
      await vi.waitFor(() => expect(stopRemovedMember).toHaveBeenCalledOnce());
      expect(admitRecordedOpenClawIdPrincipal(saved)).toBeFalsy();
      return;
    }
    if (action === "unlink") {
      const captureConnections = vi.fn(() => ["member-run", "node-run"]);
      const cancelRuns = vi.fn(async () => 2);
      const removeNodePairings = vi.fn(async () => {});
      const unknown = runUnknownCommand();
      const stopPredecessorWork = vi.fn(unknown.effects.stopPredecessorWork!);
      expect(await service.unknownCommands()).toBeUndefined();
      service.bindEffects(async () => ({
        captureConnections,
        cancelRuns,
        removeNodePairings,
        stopPredecessorWork,
        countUnknownCommands: unknown.effects.countUnknownCommands,
        onCommandsChanged: unknown.effects.onCommandsChanged,
        closeConnections: vi.fn(),
        revokeDeviceTokens: async (tokens) => [...tokens],
      }));
      f.unlink();
      await service.reconcileRuntimePolicy();
      expect(a.isCurrent()).toBe(false);
      expect(b.isCurrent()).toBe(false);
      expect(await readStoredClaw()).toBeUndefined();
      expect(unknown.cancel).not.toHaveBeenCalled();
      expect(await service.unknownCommands()).toMatchObject({ count: 1 });
      const changed = vi.fn();
      const unsubscribe = service.onPeopleChanged(changed);
      unknown.end();
      await vi.waitFor(() => expect(changed).toHaveBeenCalledOnce(), 8_000);
      unsubscribe();
      expect(await service.unknownCommands()).toBeUndefined();
      expect(captureConnections).toHaveBeenCalledWith([peer(19), peer(20), peer(21)]);
      expect(cancelRuns).toHaveBeenCalledWith(["member-run", "node-run"]);
      expect(stopPredecessorWork).toHaveBeenCalledExactlyOnceWith({
        v: 2,
        clawId: f.identity.clawId,
        generation: f.identity.generation,
      });
      expect(removeNodePairings).toHaveBeenCalledWith([peer(21)]);
      expect(stopPredecessorWork).toHaveBeenCalledExactlyOnceWith({
        v: 2,
        clawId: f.identity.clawId,
        generation: f.identity.generation,
      });
      expect(await live.setupKey(f.connection)).not.toBeNull();
      return;
    }
    const remove = async (op: Record<string, unknown>) => {
      const { revision, digest: stateDigest } = await live.membership.list(owner, guard);
      await live.membership.mutate(owner, { ...op, revision, digest: stateDigest }, guard);
    };
    await remove({ action: "removeMember", accountId: "alice" });
    expect(a.isCurrent()).toBe(false);
    expect(b.isCurrent()).toBe(true);
    expect(await service.publish()).toMatchObject({ state: "failed" });
    expect((await readStoredClaw())?.client_trust?.delivery?.pending).toBeTruthy();
    await remove({ action: "removeNode", peerKey: peer(21) });
    expect(b.isCurrent()).toBe(false);
    await service.stop();
    service = f.open();
    const reopened = (await service.liveAuthority())!;
    expect(await reopened.membership.list(owner, guard)).toMatchObject({ members: [], nodes: [] });
    const revision = reopened.status()!.revision;
    expect(await service.publish()).toMatchObject({ state: "failed", retryable: true });
    expect(
      (await readStoredClaw())?.client_trust?.delivery?.pending?.target.checkpoint
        .membershipRevision,
    ).toBe(revision);
    expect(await service.publish()).toMatchObject({ state: "published", snapshotSeq: revision });
    expect(reopened.browserMembership()?.admitted).toEqual([peer(19)]);
  } finally {
    await service.stop();
    clearRuntimeConfigSnapshot();
  }
}

it("refuses a member device past the grant limit without changing durable authority", async ({
  state,
}) => {
  state.applyEnv();
  const { connection, asMember, recovery, request, open, source } = await setup();
  asMember();
  expect(await recovery.register("member")).toBe(true);
  for (let i = 0; i < MAX_MEMBER_PEER_KEYS; i++) {
    const { pending, proof } = await request();
    expect(await recovery.complete(connection, pending.operationId, proof)).toBe(true);
  }
  const before = await readStoredClaw();
  const { signer } = await createBrowserDevice(nativeMlDsa87);
  for (const method of ["kit", "approval"] as const) {
    expect(
      await recovery.prepare(connection, signer.keys, { method, peerKey: peer(73) }),
    ).toBeNull();
    const why = async (accountId: string | null, peerKey = peer(73), keys = signer.keys) => {
      using _ = vi.spyOn(source, "authenticatedAccount").mockReturnValue(accountId);
      const decided = await recovery.decide(connection, keys, { method, peerKey });
      return "refusal" in decided ? decided.refusal : "requested";
    };
    const member = before!.client_trust!.subjects[1]!;
    const { peerKey, keys } = member.devices[0]!;
    expect(await why("member")).toBe("device_limit");
    // A kit may replace this entry instead, which the next test covers.
    if (method === "approval") {
      expect(await why("member", peerKey)).toBe("already_set_up");
    }
    expect(await why("member", peer(73), keys)).toBe("already_set_up");
    // A blocked account gets the same answer whether or not someone else holds these keys.
    const owned = before!.client_trust!.subjects[0]!.registration.recoveryKey!;
    expect(await why("member", peer(73), { ...signer.keys, mlDsa87: owned })).toBe("device_limit");
    // Another account learns nothing about the device that holds this key.
    expect(await why("owner", peerKey)).toBe("not_available");
    expect(await why("stranger", peerKey)).toBe("not_available");
    expect(await why("stranger")).toBe("not_available");
    // Nothing is known about the account until the first publication is confirmed.
    expect(await why(null)).toBeNull();
  }
  expect(await readStoredClaw()).toEqual(before);
  await closeOpenClawStateDatabaseAsync();
  expect((await open()).current()?.client_trust?.subjects[1]?.devices).toHaveLength(
    MAX_MEMBER_PEER_KEYS,
  );
});

it("replaces a browser's own entry only when its recovery kit proof commits", async ({ state }) => {
  state.applyEnv();
  const { connection, asMember, recovery, request, open, authority, member } = await setup();
  asMember();
  expect(await recovery.register("member")).toBe(true);
  const kitFor = async (peerKey: ReturnType<typeof peer>) => {
    const { signer } = await createBrowserDevice(nativeMlDsa87);
    const pending = await recovery.prepare(connection, signer.keys, { method: "kit", peerKey });
    return (
      pending && {
        pending,
        keys: signer.keys,
        proof: await proveClientRecoveryEnrollment(
          member.kit,
          await clientRecoveryEnrollmentForRequest(pending),
          signer,
          nativeRecoveryMlDsa87,
        ),
      }
    );
  };
  for (let i = 0; i < MAX_MEMBER_PEER_KEYS; i++) {
    const { pending, proof } = await request();
    expect(await recovery.complete(connection, pending.operationId, proof)).toBe(true);
  }
  const devices = () => authority.current()!.client_trust!.subjects[1]!.devices;
  const before = devices();
  const lost = before[0]!;
  const { signer } = await createBrowserDevice(nativeMlDsa87);
  // Only a kit replaces an entry, and only with new keys.
  for (const [method, keys] of [
    ["approval", signer.keys],
    ["kit", lost.keys],
  ] as const) {
    expect(await recovery.prepare(connection, keys, { method, peerKey: lost.peerKey })).toBeNull();
    expect(await recovery.decide(connection, keys, { method, peerKey: lost.peerKey })).toEqual({
      refusal: "already_set_up",
    });
  }
  expect(await kitFor(peer(73))).toBeNull();

  const abandoned = (await kitFor(lost.peerKey))!;
  expect(devices()).toEqual(before);
  const replacement = (await kitFor(lost.peerKey))!;
  expect(await recovery.complete(connection, abandoned.pending.operationId, abandoned.proof)).toBe(
    false,
  );
  expect(
    await recovery.complete(connection, replacement.pending.operationId, abandoned.proof),
  ).toBe(false);
  expect(devices()).toEqual(before);
  expect(
    await recovery.complete(connection, replacement.pending.operationId, replacement.proof),
  ).toBe(true);
  expect(devices()).toHaveLength(MAX_MEMBER_PEER_KEYS);
  expect(devices()).toEqual([
    expect.objectContaining({
      peerKey: lost.peerKey,
      keys: replacement.keys,
      approvedBy: "kit",
    }),
    ...before.slice(1),
  ]);
  // The replaced browser still counts toward the limit.
  expect(
    await recovery.decide(connection, (await createBrowserDevice(nativeMlDsa87)).signer.keys, {
      method: "kit",
      peerKey: peer(73),
    }),
  ).toEqual({ refusal: "device_limit" });
  expect(
    await recovery.complete(connection, replacement.pending.operationId, replacement.proof),
  ).toBe(false);
  const after = structuredClone(devices());
  await closeOpenClawStateDatabaseAsync();
  expect((await open()).current()?.client_trust?.subjects[1]?.devices).toEqual(after);
});

it("keeps a replaced browser's label and approver, and records the kit use", async ({ state }) => {
  state.applyEnv();
  const { connection, asMember, recovery, request, open, member } = await setup();
  asMember();
  expect(await recovery.register("member")).toBe(true);
  const { pending, proof } = await request();
  expect(await recovery.complete(connection, pending.operationId, proof)).toBe(true);
  const stored = structuredClone((await readStoredClaw())!);
  const subject = stored.client_trust!.subjects[1]!;
  subject.member = { role: "viewer", scopeDigest: pending.scopeDigest };
  const device = subject.devices[0]!;
  device.label = "Kitchen tablet";
  device.approvedBy = peer(75);
  await writeStoredClaw(stored);
  const uses = stored.member_recovery_uses ?? [];
  const reopened = await open();
  const { signer } = await createBrowserDevice(nativeMlDsa87);
  const again = (await reopened.clientRecovery.prepare(connection, signer.keys, {
    method: "kit",
    peerKey: pending.peerKey,
  }))!;
  const replacement = await proveClientRecoveryEnrollment(
    member.kit,
    await clientRecoveryEnrollmentForRequest(again),
    signer,
    nativeRecoveryMlDsa87,
  );
  expect(await reopened.clientRecovery.complete(connection, again.operationId, replacement)).toBe(
    true,
  );
  expect(reopened.current()!.client_trust!.subjects[1]!.devices).toEqual([
    expect.objectContaining({
      peerKey: pending.peerKey,
      keys: signer.keys,
      label: "Kitchen tablet",
      approvedBy: peer(75),
    }),
  ]);
  expect(reopened.current()!.member_recovery_uses).toEqual([
    ...uses,
    expect.objectContaining({
      accountId: "member",
      peerKey: pending.peerKey,
      deviceLabel: "Kitchen tablet",
    }),
  ]);
});

it("refuses a new browser whose connection key another account took first", async ({ state }) => {
  state.applyEnv();
  const { connection, asMember, asOwner, recovery, authority, owner, member } = await setup();
  asMember();
  expect(await recovery.register("member")).toBe(true);
  const contested = peer(74);
  const kitRequest = async (kit: typeof owner.kit) => {
    const { signer } = await createBrowserDevice(nativeMlDsa87);
    const pending = (await recovery.prepare(connection, signer.keys, {
      method: "kit",
      peerKey: contested,
    }))!;
    return {
      pending,
      proof: await proveClientRecoveryEnrollment(
        kit,
        await clientRecoveryEnrollmentForRequest(pending),
        signer,
        nativeRecoveryMlDsa87,
      ),
    };
  };
  const late = await kitRequest(member.kit);
  asOwner();
  const first = await kitRequest(owner.kit);
  expect(await recovery.complete(connection, first.pending.operationId, first.proof)).toBe(true);
  const settled = structuredClone(authority.current()!.client_trust!);
  asMember();
  expect(await recovery.complete(connection, late.pending.operationId, late.proof)).toBe(false);
  expect(authority.current()!.client_trust).toEqual(settled);
});

it("publishes membership changes after a clock that ran ahead is set back", async ({ state }) => {
  state.applyEnv();
  const { discovery, publication, publish } = discoveryStub();
  const { authority } = await setup(undefined, publication);
  await publish(authority);
  const signal = new AbortController().signal;
  const ahead = Date.now() + 2 * 24 * 60 * 60 * 1000;
  const clock = vi.spyOn(Date, "now").mockReturnValue(ahead);
  try {
    discovery.revision++;
    await authority.clientRecovery.publish(signal);
  } finally {
    clock.mockRestore();
  }
  discovery.revision++;
  await expect(authority.clientRecovery.publish(signal)).resolves.toMatchObject({
    state: "published",
    snapshotSeq: discovery.revision,
  });
  expect(authority.current()!.client_trust!.delivery!.accepted!.checkpoint.issuedAtMs).toBe(
    ahead + 1,
  );
});
