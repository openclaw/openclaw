import fs from "node:fs/promises";
import { join } from "node:path";
import { afterEach, expect, vi, onTestFinished } from "vitest";
import {
  clientRecoveryPublicKey,
  createBrowserDevice,
  generateEd25519Signer,
  formatEd25519PublicKey,
  nativeMlDsa87,
  proveDeviceEnrollment,
  verifyDiscoveryProjection,
  type ClientRecoveryRequest,
  issueOwnerKit,
  nativeRecoveryMlDsa87,
  prepareClawBinding,
  proveOwnership,
  signStatement,
} from "../../../packages/openclaw-id-protocol/src/index.js";
import { createEnteredGate } from "../../agents/entered-gate.test-support.js";
import {
  setRuntimeConfigSnapshot,
  clearRuntimeConfigSnapshot,
  getRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import { stateTest } from "../../plugin-state/plugin-state-fixtures.test-support.js";
import { prepareUserProfileRoleAuthority } from "../../state/user-channel-identity-operations.js";
import {
  ensureCanonicalUserProfileForOpenClawIdIdentity,
  readOpenClawIdLinkedProfile,
} from "../../state/user-profile-openclaw-id.js";
import { setCanonicalUserProfileRole } from "../../state/user-profile-writes.js";
import { canNotificationRecipientReceive } from "../notification-authority.js";
import { createNotificationDelivery } from "../notification-delivery.js";
import { openclawIdAttentionIntent } from "../notification-intent.js";
import { openclawIdHandlers } from "../server-methods/openclaw-id.js";
import { createContext } from "../server-plugin-in-process-dispatch.test-support.js";
import { gatewayConnect } from "../server/client-fixtures.test-support.js";
import { notificationPersonClient } from "../web-push-authority.js";
import { emptyRecord, readStoredClaw, writeStoredClaw } from "./claw-store.js";
import type { DeliveryHead } from "./client-trust.js";
import { gatewayKeyPath } from "./gateway-key.js";
import { linkedClaw, ownerInvite, redemptionMail, serviceFor } from "./openclaw-id.test-support.js";
import { resolveOpenClawIdOwnerAccount, resolveOpenClawIdOwnerProfile } from "./owner-account.js";
import type { OwnerAttention } from "./owner-attention.js";
import * as registration from "./registration-lease.js";
import { createOpenClawIdRemovalEffects } from "./removal-effects.js";
import { createOpenClawIdService, type OpenClawIdEffects } from "./service.js";
import * as keyfile from "./tunnel-child/keyfile.js";
import { readOpenClawIdTunnelPrincipal } from "./tunnel-principal.js";

const stopTunnel = vi.fn(async () => {});
vi.mock("./tunnel-runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./tunnel-runtime.js")>()),
  tunnelTransportProblem: async () => undefined,
  startTunnelRuntime: async ({
    settings,
  }: Parameters<typeof import("./tunnel-runtime.js").startTunnelRuntime>[0]) => ({
    settings,
    supervisor: { status: () => ({ state: "starting" }) },
    pushMembership: vi.fn(),
    stop: stopTunnel,
  }),
}));

const it = stateTest("id-protocol-upgrade");
afterEach(() => vi.restoreAllMocks());
const account = { sub: "owner", exp: Date.now() / 1000 + 600, name: null, email: null };
const config = {
  enabled: true,
  loaderDomain: "claws.example.test",
  issuerUrl: "https://issuer.example.test",
  clientId: "control-ui",
  discoveryUrl: "https://discovery.example.test",
  relayUrl: "https://relay.example.test",
} as const;

async function linkedOwnerInbox(received: string[]) {
  const { id } = await ensureCanonicalUserProfileForOpenClawIdIdentity({ accountId: account.sub });
  const delivery = createNotificationDelivery([
    {
      deliver(intent) {
        const client = notificationPersonClient({
          cfg: {},
          profile: { profileId: id, role: null, aliases: new Set([id]) },
          requiredScopes: intent.requiredScopes,
        });
        if (
          client &&
          canNotificationRecipientReceive(intent, { cfg: {}, sessions: new Map() }, client)
        ) {
          received.push(intent.identifiedBody);
        }
      },
    },
  ]);
  return async (item: OwnerAttention, isCurrent: () => boolean) => {
    const ownerAccountId = resolveOpenClawIdOwnerAccount();
    const owner = await resolveOpenClawIdOwnerProfile();
    delivery.deliver(
      openclawIdAttentionIntent({
        item,
        ownerProfileId: owner?.profileId,
        isOwnerCurrent: () => resolveOpenClawIdOwnerAccount() === ownerAccountId,
        isCurrent,
      }),
    );
    return true;
  };
}

async function start(
  inventory = true,
  discoveryUrl: string = config.discoveryUrl,
  withMembers = false,
  worker?: "idle" | "running",
) {
  if (withMembers) {
    const previous = getRuntimeConfigSnapshot();
    onTestFinished(() =>
      previous ? setRuntimeConfigSnapshot(previous) : clearRuntimeConfigSnapshot(),
    );
    setRuntimeConfigSnapshot({
      gateway: {
        openclawId: config,
        roles: {
          definitions: {
            reader: { scopes: ["operator.read"], agents: "*", sessions: { others: "none" } },
            writer: {
              scopes: ["operator.read", "operator.write"],
              agents: "*",
              sessions: { others: "none" },
            },
          },
        },
      },
    });
  }
  const { authority, prep, stateDir, w1, sign, root, cert } = await linkedClaw({
    read: readStoredClaw,
    write: writeStoredClaw,
  });
  await authority.recordDiscovery({
    owner_account_id: account.sub,
    published_binding_seq: prep.binding_seq,
  });

  if (withMembers) {
    const local = await signStatement(
      "OwnerDeviceCert",
      {
        ...cert.body,
        device_pub: formatEd25519PublicKey((await generateEd25519Signer()).publicKey),
        label: "Local Control UI",
        peer_keys: [],
      },
      root,
    );
    expect(
      (
        await authority.submit(
          await sign({ op: "add_owner_device", cert: local }, root),
          "local_operator",
        )
      ).ok,
    ).toBe(true);
    for (const [id, role, n] of [
      ["alex", "reader", "ab"],
      ["blair", "writer", "bc"],
      ["casey", "reader", "cd"],
    ] as const) {
      const result = await authority.submit(
        await sign({
          op: "add",
          account_id: id,
          role,
          peer_keys: [`iroh:${n.repeat(32)}`],
          invite_id: null,
        }),
        "local_operator",
      );
      expect(result.ok).toBe(true);
    }
  }
  const node = `iroh:${"aa".repeat(32)}` as const;
  if (worker) {
    const record = (await readStoredClaw())!;
    record.authority!.nodes[node] = {
      label: "Office",
      listed_seq: 1,
      added_by: "root",
      last_seen: Math.floor(Date.now() / 1000),
      description: { display_name: "Office", platform: "linux", commands: [], caps: [] },
    };
    await writeStoredClaw(record);
  }
  const suspend = vi.fn(async () => ({ enabled: 2, disabled: 0, stopRequested: 0 }));
  const alerts = vi.fn<Awaited<ReturnType<typeof linkedOwnerInbox>>>();
  const close = vi.fn<(connections: readonly string[]) => void>();
  const disconnected = (id: string) => close.mock.calls.some(([ids]) => ids.includes(id));
  const stopWork = vi
    .fn<NonNullable<OpenClawIdEffects["stopPredecessorWork"]>>()
    .mockResolvedValue({ status: "stopped" });
  const stopJobs = vi.fn(async () => ({ stopRequested: 0 }));
  const reconcileNodes = vi.fn(async () => {});
  const restart = (protocol?: "v1" | "v2", offline = false, enabled = () => true) => {
    const service = createOpenClawIdService({
      getConfig: () => ({
        ...config,
        discoveryUrl,
        enabled: enabled(),
        protocol,
        ...(offline ? { relayUrl: undefined } : {}),
      }),
      onOwnerAttention: alerts,
      getStateDir: () => stateDir,
      getGatewayServer: () => undefined,
      log: { warn: vi.fn(), info: vi.fn() },
      resetScheduler: () => ({
        getLoadedJobs: () => [],
        openClawIdResetImpact: () => (inventory ? { enabled: 2, disabled: 0 } : null),
        prepareStoreKey: async () => "store",
        getStoreKey: () => "store",
        suspendOpenClawIdJobs: suspend,
        stopOpenClawIdRuns: stopJobs,
      }),
    });
    service.bindEffects(async () => ({
      captureConnections: (keys) => [
        ...(keys.includes(w1) && !disconnected("remote") ? ["remote"] : []),
        ...(keys.includes(node) && !disconnected("node") ? ["node"] : []),
      ],
      removeNodePairings: async () => {},
      closeConnections: close,
      stopPredecessorWork: stopWork,
      reconcileNodePairings: reconcileNodes,
      revokeDeviceTokens: async (tokens) => [...tokens],
    }));
    return service;
  };
  const owner = restart();
  const begin = { action: "setup_key", hostname: prep.hostname };
  const connection = new AbortController();
  const setup = (await owner.localSetup())!;
  setup.signedIn(connection.signal, account);
  const run = (params: unknown) => setup.run(connection.signal, params, () => {});
  const gateway = createContext([], () => ({
    gateway: { openclawId: { ...config, discoveryUrl } },
  }));
  const admission = vi.fn();
  if (worker) {
    const placement = {
      state: "active",
      executionMode: "worker-turn",
      agentId: "main",
      sessionKey: "global",
      sessionId: "session",
      environmentId: "worker-17",
      activeOwnerEpoch: 2,
      generation: 3,
    };
    const context = Object.assign(gateway, {
      workerSessionPlacementService: {
        listAsync: async () => [placement],
        prepareRuntimeRefresh: async () => ({
          placement,
          assertCurrent: () => {},
          release: () => {},
        }),
      },
      workerEnvironmentService: {
        async observeProcesses() {
          if (disconnected("node") || readOpenClawIdTunnelPrincipal(node)?.kind !== "node") {
            throw new Error("Worker offline");
          }
          admission(await owner.isOwnerClient("tunnel", w1), owner.retiringScheduleLineage());
          return {
            processes: worker === "idle" ? [] : [{ status: "running", processId: "build-1" }],
          };
        },
      },
    });
    const effects = createOpenClawIdRemovalEffects({
      clients: () => [],
      context: () => context,
      log: gateway.logGateway,
    });
    stopWork.mockImplementation(effects.stopPredecessorWork!);
  }
  const rpc = async (
    params: Record<string, unknown>,
    method = "openclawId.authority",
    caller: "local" | "remote" | "reader" = "local",
  ) => {
    const respond = vi.fn();
    await openclawIdHandlers[method]!({
      req: { type: "req", method, id: "upgrade", params },
      params,
      client: {
        connect: gatewayConnect([caller === "reader" ? "operator.read" : "operator.admin"]),
        connectionSignal: connection.signal,
        internal: {
          isLocalClient: true,
          ...(caller === "remote" ? { openclawIdPeerKey: w1 } : {}),
        },
      },
      context: { ...gateway, openclawIdService: owner },
      respond,
      isWebchatConnect: () => false,
    });
    return respond.mock.calls[0]!;
  };
  return {
    owner,
    restart,
    begin,
    run,
    close,
    admission,
    stopWork,
    stopJobs,
    suspend,
    w1,
    reconcileNodes,
    alerts,
    rpc,
    setup,
    stateDir,
    log: gateway.logGateway,
  };
}

it("keeps v1 admission until switch and discards cancelled or interrupted preparations", async ({
  state: _state,
}) => {
  const { owner, run, begin, restart, w1 } = await start();
  try {
    expect(await owner.protocolStatus()).toMatchObject({
      protocol: { active: "v1", offered: "v2" },
      upgrade: { state: "available", impact: { ownerDevices: 1 } },
    });
    expect(await run({ ...begin, hostname: "wrong.claws.example.test" })).toBeNull();
    expect(await run(begin)).toMatchObject({ hostname: begin.hostname });
    expect(await owner.isOwnerClient("tunnel", w1)).toBe(true);
    expect((await readStoredClaw())?.upgrade?.state).toBe("preparing");
    expect(await run({ action: "setup_cancel" })).toEqual({ cancelled: true });
    expect((await readStoredClaw())?.upgrade).toBeUndefined();
    await run(begin);
  } finally {
    await owner.stop();
  }
  for (const state of ["preparing", "confirmed"] as const) {
    const stored = (await readStoredClaw())!;
    await writeStoredClaw({ ...stored, upgrade: { state } });
    const next = restart();
    try {
      expect(await next.protocolStatus()).toMatchObject({ upgrade: { state: "available" } });
      expect(await next.isOwnerClient("tunnel", w1)).toBe(true);
    } finally {
      await next.stop();
    }
  }
});

async function preparedUpgrade() {
  const write = vi.fn(writeStoredClaw);
  const claw = await linkedClaw({ read: readStoredClaw, write });
  const { authority, prep } = claw;
  await authority.recordDiscovery({
    owner_account_id: account.sub,
    published_binding_seq: prep.binding_seq,
  });
  const received: string[] = [];
  const onOwnerAttention = vi.fn(await linkedOwnerInbox(received));
  const { service, log } = serviceFor(authority, config, claw.stateDir, { onOwnerAttention });
  const setup = (await service.localSetup())!;
  const connection = new AbortController();
  setup.signedIn(connection.signal, account);
  const begin = { action: "setup_key", hostname: prep.hostname };
  const run = (params: unknown) => setup.run(connection.signal, params, () => {});
  const context = await run(begin);
  expect(context).toBeTruthy();
  return {
    claw,
    service,
    setup,
    connection,
    begin,
    context,
    run,
    write,
    log,
    received,
    onOwnerAttention,
  };
}

type UpgradeFixture = Awaited<ReturnType<typeof preparedUpgrade>>;

async function prepareSetupCommit(context: UpgradeFixture["context"], run: UpgradeFixture["run"]) {
  if (!context || !("gatewayKeyId" in context)) {
    throw new Error("missing key");
  }
  const issued = await issueOwnerKit(context, context.gatewayKeyId, nativeRecoveryMlDsa87);
  const keys = {
    ownerKey: issued.publicKey,
    rootPin: issued.context.rootPin,
    recoveryKey: await clientRecoveryPublicKey(issued.kit, issued.context, nativeRecoveryMlDsa87),
  };
  const approval = await run({ action: "setup_prepare", keys });
  if (!approval || !("request" in approval)) {
    throw new Error("missing approval");
  }
  const plan = await prepareClawBinding(approval.request);
  const commit = {
    action: "setup_commit",
    bindingDigest: plan.bindingDigest,
    confirmed: true,
    idToken: "test-token",
    enrollmentCode: "code",
    ownerProof: await proveOwnership(issued.kit, plan.owner, nativeRecoveryMlDsa87),
  };
  return { context, approval, plan, commit };
}

async function expectOwnerJoin({
  claw,
  received,
  onOwnerAttention,
}: Pick<UpgradeFixture, "claw" | "received" | "onOwnerAttention">) {
  const { authority } = claw;
  const email = "bob@example.test";
  const { cap, inviteId, proofKey } = await ownerInvite(claw, { email });
  await authority.registerInvite({ cap, proofKey }, "local_operator");
  const { message } = await redemptionMail({
    clawId: claw.clawId,
    inviteId,
    proofKey,
    accountId: "bob",
    email,
  });
  await authority.redeem(message.payload.redemption, message.from);
  await Promise.all(onOwnerAttention.mock.results.map(({ value }) => value));
  expect(received).toEqual(["Bob (bob@example.test) is asking to join."]);
}

async function readyToConfirm(prepared?: UpgradeFixture) {
  const fixture = prepared ?? (await preparedUpgrade());
  const { commit } = await prepareSetupCommit(fixture.context, fixture.run);
  const discovery = vi
    .spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(
      Response.json({ session: "session", account_id: account.sub }, { status: 201 }),
    );
  return { ...fixture, commit, discovery };
}

async function startReplacement(
  { setup, begin, write }: UpgradeFixture,
  replacement: AbortController,
) {
  setup.signedIn(replacement.signal, account);
  const preparing = createEnteredGate();
  write.mockImplementationOnce(async (...args) => {
    await preparing.hold();
    await writeStoredClaw(...args);
  });
  const key = setup.run(replacement.signal, begin, () => {});
  await preparing.waitForEntry(key, "replacement did not start");
  return { preparing, key };
}

async function replaceCommittedStage(
  fixture: UpgradeFixture,
  replacement: AbortController,
  failCleanup: boolean,
) {
  const { discovery, run, commit, claw, write } = await readyToConfirm(fixture);
  const confirming = createEnteredGate();
  discovery.mockResolvedValueOnce(new Response(null, { status: 204 }));
  const { key, preparing } = await startReplacement(fixture, replacement);
  const transition = claw.authority.transitionPreparation.bind(claw.authority);
  vi.spyOn(claw.authority, "transitionPreparation").mockImplementationOnce(async (...args) => {
    await confirming.hold();
    return transition(...args);
  });
  const confirmation = run(commit);
  await confirming.waitForEntry(confirmation, "stage did not commit");
  if (failCleanup) {
    write.mockRejectedValueOnce(new Error("replacement cleanup failed"));
  }
  preparing.release();
  if (failCleanup) {
    await expect(key).rejects.toThrow("replacement cleanup failed");
    expect((await readStoredClaw())?.upgrade?.state).toBe("preparing");
  } else {
    expect(await key).toBeNull();
  }
  confirming.release();
  expect(await confirmation).toBeNull();
}

async function expectFreshKey({ service, connection, begin }: UpgradeFixture) {
  const fresh = (await service.localSetup())!;
  fresh.signedIn(connection.signal, account);
  expect(await fresh.run(connection.signal, begin, () => {})).toMatchObject({
    hostname: begin.hostname,
  });
}

it("delivers v1 approvals when a replacement disconnects during another confirmation", async ({
  state: _state,
}) => {
  const fixture = await readyToConfirm();
  const { begin, discovery, run, commit } = fixture;
  const confirming = createEnteredGate();
  discovery.mockImplementationOnce(async () => {
    await confirming.hold();
    return new Response(null, { status: 204 });
  });
  const replacement = new AbortController();
  const { key, preparing } = await startReplacement(fixture, replacement);
  const confirmation = run(commit);
  await confirming.waitForEntry(confirmation, "Discovery confirmation did not start");
  preparing.release();
  expect(await key).toMatchObject({ hostname: begin.hostname });
  replacement.abort();
  confirming.release();
  await expect(confirmation).rejects.toMatchObject({ step: "local_commit" });
  await expectOwnerJoin(fixture);
  expect((await readStoredClaw())?.upgrade).toBeUndefined();
});

it.for([
  { path: "successful rollback", pending: false },
  { path: "cancel", pending: false },
  { path: "disconnect", pending: false },
  { path: "disconnect cleanup failure", pending: true },
  { path: "disconnected rollback failure", pending: true },
  { path: "replacement", pending: true },
  { path: "queued replacement", pending: false },
  { path: "replacement cleanup failure", pending: true },
] as const)(
  "leaves v1 setup cleared or cancellable by the next owner after $path",
  async ({ path, pending }, { state: _state }) => {
    const fixture = await preparedUpgrade();
    const { service, claw, setup, connection, begin, run, write, log } = fixture;
    const next = new AbortController();
    const cancel = { action: "setup_cancel" };
    if (path === "cancel") {
      expect(await run(cancel)).toEqual({ cancelled: true });
    } else if (path === "queued replacement" || path === "replacement cleanup failure") {
      await replaceCommittedStage(fixture, next, pending);
    } else if (path === "replacement") {
      setup.signedIn(next.signal, account);
      expect(await setup.run(next.signal, cancel, () => {})).toBeNull();
      expect(await setup.run(next.signal, begin, () => {})).toMatchObject({
        hostname: begin.hostname,
      });
      connection.abort();
    } else if (path === "disconnect" || path === "disconnect cleanup failure") {
      if (path === "disconnect cleanup failure") {
        write.mockRejectedValueOnce(new Error("cleanup failed"));
      }
      connection.abort();
      await claw.authority.recordDiscovery({ mailbox_cursor: "after-disconnect" });
    } else {
      const { commit, discovery } = await readyToConfirm(fixture);
      discovery.mockResolvedValueOnce(new Response(null, { status: 204 }));
      write.mockImplementationOnce(async (...args) => {
        await writeStoredClaw(...args);
        connection.abort();
      });
      if (path === "disconnected rollback failure") {
        write.mockRejectedValueOnce(new Error("rollback failed"));
        await expect(run(commit)).rejects.toThrow("rollback failed");
        expect((await readStoredClaw())?.upgrade?.state).toBe("confirmed");
        expect(await service.isOwnerClient("tunnel", claw.w1)).toBe(false);
      } else {
        await expect(run(commit)).rejects.toMatchObject({ code: "upgrade_inventory_unavailable" });
      }
    }
    const fresh = (await service.localSetup())!;
    if (path === "disconnect cleanup failure" || path === "disconnected rollback failure") {
      expect(log.warn).toHaveBeenCalledWith(
        expect.stringContaining("cleanup failed after disconnect"),
      );
      const other = new AbortController().signal;
      fresh.signedIn(other, { ...account, sub: "other" });
      expect(await fresh.run(other, cancel, () => {})).toBeNull();
    }
    fresh.signedIn(next.signal, account);
    expect(await fresh.run(next.signal, cancel, () => {})).toEqual(
      pending ? { cancelled: true } : null,
    );
    expect((await readStoredClaw())?.upgrade).toBeUndefined();
    if (path === "replacement cleanup failure") {
      await expectOwnerJoin(fixture);
    }
    await expectFreshKey({ ...fixture, connection: next });
    expect(await service.isOwnerClient("tunnel", claw.w1)).toBe(true);
  },
);

it("accepts a fresh setup key after retrying a failed rollback of a committed stage", async ({
  state: _state,
}) => {
  const fixture = await readyToConfirm();
  const { run, commit, discovery, write } = fixture;
  discovery.mockResolvedValueOnce(new Response(null, { status: 204 }));
  write.mockImplementationOnce(writeStoredClaw).mockRejectedValueOnce(new Error("rollback failed"));
  await expect(run(commit)).rejects.toThrow("rollback failed");
  expect((await readStoredClaw())?.upgrade?.state).toBe("confirmed");
  expect(await run({ action: "setup_cancel" })).toEqual({ cancelled: true });
  expect((await readStoredClaw())?.upgrade).toBeUndefined();
  await expectFreshKey(fixture);
});

it("preserves cancellation after both confirmation and rollback writes fail", async ({
  state: _state,
}) => {
  const { run, commit, discovery, write, begin } = await readyToConfirm();
  discovery.mockResolvedValueOnce(new Response(null, { status: 204 }));
  write
    .mockRejectedValueOnce(new Error("confirm failed"))
    .mockRejectedValueOnce(new Error("rollback failed"));
  await expect(run(commit)).rejects.toThrow("rollback failed");
  expect((await readStoredClaw())?.upgrade?.state).toBe("preparing");
  expect(await run(begin)).toBeNull();
  expect(await run({ action: "setup_cancel" })).toEqual({ cancelled: true });
  expect((await readStoredClaw())?.upgrade).toBeUndefined();
});

it("delivers new v1 approvals after a mailbox write races upgrade cancellation", async ({
  state: _state,
}) => {
  const { claw, run, received, onOwnerAttention } = await preparedUpgrade();
  const { authority } = claw;
  const [, cancellation] = await Promise.all([
    authority.recordDiscovery({ mailbox_cursor: "cursor-2" }),
    run({ action: "setup_cancel" }),
  ]);
  expect(cancellation).toEqual({ cancelled: true });
  const stored = await readStoredClaw();
  expect(stored?.discovery.mailbox_cursor).toBe("cursor-2");
  expect(stored?.upgrade).toBeUndefined();
  await expectOwnerJoin({ claw, received, onOwnerAttention });
});

it("keeps a replacement preparation when cancellation of the old attempt is queued", async ({
  state: _state,
}) => {
  const { setup, run, begin } = await preparedUpgrade();
  const replacement = new AbortController().signal;
  setup.signedIn(replacement, account);
  const [context, stale] = await Promise.all([
    setup.run(replacement, begin, () => {}),
    run({ action: "setup_cancel" }),
  ]);
  expect(context).toMatchObject({ hostname: begin.hostname });
  expect(stale).toBeNull();
  expect((await readStoredClaw())?.upgrade?.state).toBe("preparing");
  expect(await setup.run(replacement, { action: "setup_cancel" }, () => {})).toEqual({
    cancelled: true,
  });
});

it("allows the same connection to cancel again after a rejected cleanup write", async ({
  state: _state,
}) => {
  const { run, write } = await preparedUpgrade();
  write.mockRejectedValueOnce(new Error("write failed"));
  await expect(run({ action: "setup_cancel" })).rejects.toThrow("write failed");
  expect((await readStoredClaw())?.upgrade?.state).toBe("preparing");
  expect(await run({ action: "setup_cancel" })).toEqual({ cancelled: true });
  expect((await readStoredClaw())?.upgrade).toBeUndefined();
});

it("warns on failed disconnect cleanup and reconciles the preparation on startup", async ({
  state: _state,
}) => {
  const { claw, service, write, connection, log } = await preparedUpgrade();
  write.mockRejectedValueOnce(new Error("write failed"));
  connection.abort();
  await claw.authority.recordDiscovery({ mailbox_cursor: "cursor-3" });
  expect(log.warn).toHaveBeenCalledWith(
    expect.stringContaining("restart the Gateway to resume v1 alerts"),
  );
  expect((await readStoredClaw())?.upgrade?.state).toBe("preparing");
  await service.stop();
  const restarted = createOpenClawIdService({
    getConfig: () => config,
    getStateDir: () => claw.stateDir,
    getGatewayServer: () => undefined,
    log,
  });
  try {
    expect((await restarted.protocolStatus()).upgrade?.state).toBe("available");
    expect((await readStoredClaw())?.upgrade).toBeUndefined();
  } finally {
    await restarted.stop();
  }
});

it("delivers only recovery uses deferred by an interrupted upgrade", async ({ state: _state }) => {
  const { authority, prep, stateDir, w1 } = await linkedClaw({
    read: readStoredClaw,
    write: writeStoredClaw,
  });
  await authority.recordDiscovery({
    owner_account_id: account.sub,
    published_binding_seq: prep.binding_seq,
  });
  const received: string[] = [];
  const onOwnerAttention = vi.fn(await linkedOwnerInbox(received));
  const { service } = serviceFor(authority, config, stateDir, { onOwnerAttention });
  const setup = (await service.localSetup())!;
  const signal = new AbortController().signal;
  setup.signedIn(signal, account);
  const usedAt = Math.floor(Date.now() / 1000);
  const recover = async (seq: number, deviceLabel: string) => {
    const record = authority.current()!;
    const use = {
      seq,
      accountId: "alex",
      memberName: "Alex",
      deviceLabel,
      peerKey: w1,
      peerFp: "fp:alex",
      usedAt,
    };
    await authority.transitionUpgrade(
      record,
      {
        ...record,
        authority: { ...record.authority!, seq },
        member_recovery_uses: [...(record.member_recovery_uses ?? []), use],
      },
      () => {},
    );
  };
  await recover(2, "Phone");
  await Promise.all(onOwnerAttention.mock.results.map(({ value }) => value));
  expect(received).toEqual(["Alex used a recovery kit to set up Phone."]);
  await setup.run(signal, { action: "setup_key", hostname: prep.hostname }, () => {});
  await recover(3, "Tablet");
  expect(onOwnerAttention).toHaveBeenCalledOnce();
  await service.stop();
  const restarted = createOpenClawIdService({
    getConfig: () => config,
    getStateDir: () => stateDir,
    getGatewayServer: () => undefined,
    log: { warn: vi.fn(), info: vi.fn() },
    onOwnerAttention,
  });
  try {
    expect(await restarted.isOwnerClient("tunnel", w1)).toBe(true);
    await Promise.all(onOwnerAttention.mock.results.map(({ value }) => value));
    expect(received).toEqual([
      "Alex used a recovery kit to set up Phone.",
      "Alex used a recovery kit to set up Tablet.",
    ]);
  } finally {
    await restarted.stop();
  }
});

for (const scenario of [
  "success",
  "unconfirmed",
  "automation",
  "suspending",
  "relink",
  "reinvite",
  "omit",
  "lost",
  "retiring",
  "refused",
  "retry",
  "expired",
  "conflict",
  "no-inventory",
] as const) {
  it(`upgrades at the same hostname through local setup: ${scenario}`, async ({
    state: _state,
  }) => {
    const {
      owner,
      run,
      begin,
      restart,
      close,
      admission,
      stopWork,
      stopJobs,
      suspend,
      w1,
      reconcileNodes,
      alerts,
      rpc,
      log,
    } = await start(
      scenario !== "no-inventory",
      config.discoveryUrl,
      scenario === "reinvite" || scenario === "omit",
      scenario === "unconfirmed"
        ? "running"
        : scenario === "success" || scenario === "retry"
          ? "idle"
          : undefined,
    );
    let current = owner;
    try {
      const expectedMembers = [
        { accountId: "alex", role: "reader", label: expect.any(String) },
        { accountId: "blair", role: "writer", label: expect.any(String) },
        { accountId: "casey", role: "reader", label: expect.any(String) },
      ];
      if (scenario === "reinvite") {
        expect((await rpc({}, "openclawId.status"))[1].upgrade).toMatchObject({
          state: "available",
          members: expectedMembers,
        });
        for (const caller of ["remote", "reader"] as const) {
          const status = (await rpc({}, "openclawId.status", caller))[1];
          expect(status.upgrade).not.toHaveProperty("members");
          expect(JSON.stringify(status)).not.toContain("alex");
        }
      }
      const key = await run(begin);
      if (scenario === "reinvite") {
        expect((await rpc({}, "openclawId.status"))[1].upgrade).toMatchObject({
          state: "preparing",
          members: expectedMembers,
        });
      }
      const { context, approval, plan, commit } = await prepareSetupCommit(key, run);
      let initial = true;
      const posts: unknown[] = [];
      let request: unknown;
      let persisted: unknown;
      let handover: object = {};
      const setRole = async (accountId: string, role: string | null) => {
        const profile = (await readOpenClawIdLinkedProfile(accountId))!;
        await setCanonicalUserProfileRole(profile.profileId, role);
      };
      const member = scenario === "reinvite" ? await createBrowserDevice(nativeMlDsa87) : undefined;
      let head: DeliveryHead | undefined;
      let rows: unknown;
      let enroll = false;
      let returningOwner: Awaited<ReturnType<typeof createBrowserDevice>> | undefined;
      let challenge: ClientRecoveryRequest | undefined;
      const network = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        const path = new URL(input instanceof Request ? input.url : input).pathname;
        if (path === "/v1/sessions") {
          return Response.json({ session: "session", account_id: account.sub }, { status: 201 });
        }
        if (path === "/v2/claws/confirm") {
          return new Response(null, { status: scenario === "refused" ? 403 : 204 });
        }
        if (scenario === "relink" && path.endsWith("/lease-challenge")) {
          return Response.json({ challenge: "A".repeat(43) }, { status: 201 });
        }
        if (scenario === "relink" && path.endsWith("/lease")) {
          return Response.json({ status: "unlinked", clawId: context.clawId }, { status: 410 });
        }
        if (path === "/v2/claws") {
          if (scenario === "relink" && head) {
            return Response.json(
              (await readStoredClaw())?.client_trust?.delivery?.pending?.target,
              { status: 201 },
            );
          }
          if (
            !close.mock.calls.length ||
            !stopWork.mock.calls.length ||
            !stopJobs.mock.calls.length ||
            (await owner.isOwnerClient("tunnel", w1))
          ) {
            throw new Error("v1 was not quiesced before switching");
          }
          const stage = (await readStoredClaw())?.upgrade;
          if (stage?.state !== "switching") {
            throw new Error("switch not durable");
          }
          persisted = stage.change.request;
          request = JSON.parse(typeof init?.body === "string" ? init.body : "");
          handover = stage.change.request.predecessor;
          posts.push(init?.body);
          if (member) {
            await setRole("blair", null);
          }
          if (initial && ["lost", "retry", "expired", "conflict"].includes(scenario)) {
            throw new Error("lost response");
          }
          head = stage.change.successor.delivery?.pending?.target;
          return Response.json(head, { status: 201 });
        }
        if (path.startsWith("/v1/claws/") && scenario === "conflict") {
          return Response.json({ error: { code: "unlinked" } }, { status: 410 });
        }
        if (
          path.startsWith("/v1/claws/") &&
          (scenario === "retry" || scenario === "expired" || scenario === "automation")
        ) {
          const predecessor = (await readStoredClaw())!;
          return Response.json({
            descriptor: {
              v: 1,
              transport: "iroh",
              claw_id: predecessor.claw_id,
              relay_url: "https://relay.example.test/",
              root_pub: predecessor.authority!.anchor.root_pub,
              binding: predecessor.binding,
              published_at: Math.floor(Date.now() / 1000),
            },
          });
        }
        if (path.startsWith("/v1/claws/") && scenario === "lost") {
          return Response.json({ error: { code: "unlinked", ...handover } }, { status: 410 });
        }
        if (member && head) {
          if (path.endsWith("/lease-challenge")) {
            return Response.json({ challenge: "A".repeat(43) }, { status: 201 });
          }
          if (path.endsWith("/lease")) {
            return Response.json({
              holder: "0f8fad5b-d9cb-469f-a165-70867728950e",
              validForMs: 30000,
              current: { projection: head.checkpoint, route: head.route },
            });
          }
          if (path.endsWith("/head")) {
            return Response.json(head);
          }
          if (path.endsWith("/evidence")) {
            const { publication, projection } = JSON.parse(
              typeof init?.body === "string" ? init.body : "",
            );
            const verified = await verifyDiscoveryProjection(
              {
                binding: plan.binding,
                bindingDigest: plan.bindingDigest,
                previous: head.checkpoint,
              },
              publication,
              projection,
              nativeMlDsa87,
            );
            if (!verified) {
              throw new Error("invalid publication");
            }
            rows = verified.projection;
            head = { ...head, checkpoint: verified.checkpoint };
            return Response.json({ head });
          }
          if (path.endsWith("/join-requests")) {
            return Response.json([]);
          }
          if (path.endsWith("/enroll-requests")) {
            return Response.json(
              enroll
                ? [
                    {
                      accountId: returningOwner ? account.sub : "alex",
                      requestId: "req",
                      keys: (returningOwner ?? member).signer.keys,
                      peerKey: `iroh:${(returningOwner ? "ed" : "ef").repeat(32)}`,
                      method: "approval",
                      ...(!returningOwner ? { askOwner: true } : {}),
                      ...(challenge ? { operationId: challenge.operationId } : {}),
                    },
                  ]
                : [],
            );
          }
          if (path.endsWith("/req/challenge")) {
            challenge = JSON.parse(typeof init?.body === "string" ? init.body : "").request;
            return new Response(null, { status: 204 });
          }
          if (path.endsWith("/req/claim") && challenge) {
            return Response.json({
              proof: await proveDeviceEnrollment(challenge, (returningOwner ?? member).signer),
            });
          }
          if (path.endsWith("/req/result")) {
            enroll = false;
            return new Response(null, { status: 204 });
          }
        }
        throw new Error("No registration lease in fixture");
      });
      if (scenario === "automation") {
        stopJobs.mockResolvedValueOnce({ stopRequested: 1 });
      }
      if (scenario === "suspending") {
        suspend.mockResolvedValueOnce({ enabled: 2, disabled: 0, stopRequested: 1 });
      }
      if (scenario === "retiring") {
        suspend.mockRejectedValueOnce(new Error("interrupted"));
      }
      if (scenario === "no-inventory") {
        const [ok, , failure] = await rpc(commit);
        expect(ok).toBe(false);
        expect(failure).toMatchObject({ details: { code: "upgrade_inventory_unavailable" } });
        expect(log.warn).toHaveBeenCalledWith(
          "openclaw-id: setup failed (upgrade_inventory_unavailable)",
        );
        expect(posts).toHaveLength(0);
        expect(close).not.toHaveBeenCalled();
        expect(await owner.isOwnerClient("tunnel", w1)).toBe(true);
        expect((await readStoredClaw())?.upgrade).toBeUndefined();
        return;
      }
      if (scenario === "reinvite" || scenario === "omit") {
        await setRole("casey", null);
        expect((await rpc({}, "openclawId.status"))[1].upgrade.members).toEqual(
          expectedMembers.slice(0, 2),
        );
        for (const accountIds of [["unknown"], ["alex", "alex"], ["owner"], ["casey"]]) {
          const members = accountIds.map((accountId) => ({ accountId, role: "reader" }));
          const [ok, , failure] = await rpc({ ...commit, reinvite: { members } });
          expect(ok).toBe(false);
          expect(failure.details.code).toBe("upgrade_members_changed");
        }
        expect(network).not.toHaveBeenCalled();
        if (!member) {
          await setRole("blair", "reader");
          const [accepted, , failure] = await rpc({
            ...commit,
            reinvite: { members: [{ accountId: "blair", role: "writer" }] },
          });
          expect(accepted).toBe(false);
          expect(failure.details.code).toBe("upgrade_members_changed");
          expect(network).not.toHaveBeenCalled();
        }
        const [ok, , error] = await rpc({
          ...commit,
          ...(member
            ? {
                reinvite: {
                  members: [
                    { accountId: "blair", role: "writer" },
                    { accountId: "alex", role: "reader" },
                  ],
                },
              }
            : {}),
        });
        expect(error).toBeUndefined();
        expect(ok).toBe(true);
        const snapshot = async () => (await rpc({}, "openclawId.formerPeople"))[1];
        const before = await snapshot();
        expect(before.ownerDevices).toEqual([{ label: "phone", state: "waiting" }]);
        expect(before.members).toEqual([
          expect.objectContaining({
            accountId: "alex",
            role: "reader",
            state: member ? "invited" : "not_invited",
          }),
          expect.objectContaining({
            accountId: "blair",
            role: member ? null : "reader",
            state: member ? "invited" : "not_invited",
          }),
          expect.objectContaining({ accountId: "casey", role: null, state: "not_invited" }),
        ]);
        const saved = (await readStoredClaw())!.client_trust!;
        expect(saved.subjects).toHaveLength(member ? 3 : 1);
        if (!member) {
          return;
        }
        expect(
          saved.subjects
            .slice(1)
            .every((s) => s.devices.length === 0 && !s.registration.recoveryKey),
        ).toBe(true);
        await vi.waitFor(
          () =>
            expect(rows).toEqual({
              members: [
                { accountId: "alex", role: "reader" },
                { accountId: "blair", role: "writer" },
              ],
              ownerPeerKeys: [],
              memberPeerKeys: [],
              nodePeerKeys: [],
            }),
          { timeout: 5000 },
        );
        const live = (await owner.liveAuthority())!;
        const ready = vi.fn();
        const changed = vi.fn();
        owner.onPeopleChanged(() => {
          changed();
          if (live.enrollment.pending()) {
            ready();
          }
        });
        enroll = true;
        await live.enrollment.serve(new AbortController().signal);
        expect(ready).toHaveBeenCalled();
        const pending = (await rpc({}, "openclawId.enrollment.pending"))[1].pending;
        expect(pending).toMatchObject({
          accountId: "alex",
          role: "member",
          operationId: expect.stringMatching(/^owner:/),
        });
        changed.mockClear();
        const [, result] = await rpc(
          { operationId: pending.operationId, code: pending.code },
          "openclawId.enrollment.approve",
        );
        expect(result).toEqual({ ok: true });
        expect(changed).toHaveBeenCalled();
        expect((await snapshot()).members.map((m: { state: string }) => m.state)).toEqual([
          "joined",
          "invited",
          "not_invited",
        ]);
        await vi.waitFor(() => expect(head?.checkpoint.membershipRevision).toBe(3), {
          timeout: 5000,
        });
        returningOwner = await createBrowserDevice(nativeMlDsa87);
        challenge = undefined;
        enroll = true;
        await live.enrollment.serve(new AbortController().signal);
        const next = (await rpc({}, "openclawId.enrollment.pending"))[1].pending;
        expect(next).toMatchObject({ accountId: account.sub, role: "owner" });
        expect(
          (
            await rpc(
              { operationId: next.operationId, code: next.code },
              "openclawId.enrollment.approve",
            )
          )[1],
        ).toEqual({ ok: true });
        expect((await snapshot()).ownerDevices).toEqual([{ label: "phone", state: "reconnected" }]);
        await current.stop();
        current = restart();
        expect((await current.protocolStatus()).protocol.active).toBe("v2");
        expect((await readStoredClaw())?.member_profile_roles).toEqual({ alex: true, blair: true });
        for (const id of ["blair", "casey"]) {
          const profile = (await readOpenClawIdLinkedProfile(id))!;
          expect((await prepareUserProfileRoleAuthority(profile.profileId))?.role).toBeNull();
        }
        return;
      }
      if (scenario === "unconfirmed") {
        const [ok, , error] = await rpc(commit);
        expect(ok).toBe(false);
        expect(error.details.code).toBe("upgrade_work_unconfirmed");
        const status = (await rpc({}, "openclawId.status"))[1];
        expect(status.upgrade).toMatchObject({
          state: "available",
          reason: expect.stringMatching(/stop.*move or retire.*worker-17.*build-1/i),
        });
        for (const caller of ["remote", "reader"] as const) {
          expect(JSON.stringify((await rpc({}, "openclawId.status", caller))[1])).not.toContain(
            "worker-17",
          );
        }
        expect(posts).toHaveLength(0);
        expect((await readStoredClaw())?.upgrade).toBeUndefined();
        expect(await owner.isOwnerClient("tunnel", w1)).toBe(true);
        expect(close.mock.calls.flat(2)).not.toContain("node");
        expect(await owner.localSetup()).toBeTruthy();
        return;
      }
      const result =
        scenario === "success"
          ? await rpc(commit).then(([ok, value]) => {
              expect(ok).toBe(true);
              return value;
            })
          : await run(commit).catch((error: unknown) => error);
      if (scenario === "refused") {
        expect(result).toMatchObject({ step: "discovery_confirm", httpStatus: 403 });
        expect(network).toHaveBeenCalledTimes(2);
        expect(await owner.isOwnerClient("tunnel", w1)).toBe(true);
        return;
      }
      if (scenario === "automation" || scenario === "suspending") {
        expect(posts).toHaveLength(scenario === "automation" ? 0 : 1);
        expect((await rpc({}, "openclawId.status"))[1].upgrade).toMatchObject({
          state: scenario === "automation" ? "switching" : "retiring",
          reason: expect.stringMatching(/automation/i),
        });
        expect((await readStoredClaw())?.client_trust).toBeFalsy();
        await owner.reconcileRuntimePolicy();
        expect(posts).toHaveLength(1);
        expect((await owner.protocolStatus()).protocol.active).toBe("v2");
        return;
      }
      if (scenario === "success" || scenario === "retry") {
        expect(admission).toHaveBeenCalledExactlyOnceWith(
          false,
          expect.objectContaining({ rootPub: expect.any(String) }),
        );
        expect(close.mock.calls.flat(2)).toEqual(["remote", "node"]);
      } else {
        expect(close).toHaveBeenCalledExactlyOnceWith(["remote"]);
      }
      expect(stopWork).toHaveBeenCalled();
      expect(stopJobs).toHaveBeenCalled();
      expect(request).toBeDefined();
      expect(request).toEqual(persisted);
      if (scenario === "relink") {
        expect(result).toEqual({ published: true, clawId: context.clawId });
        await vi.waitFor(async () => expect(await readStoredClaw()).toBeUndefined());
        const fresh = (await current.localSetup())!;
        const signal = new AbortController().signal;
        fresh.signedIn(signal, account);
        const setup = (params: unknown) => fresh.run(signal, params, () => {});
        const hostname = "fresh-abcde.claws.example.test";
        const next = await setup({ ...begin, hostname });
        if (!next || !("gatewayKeyId" in next)) {
          throw new Error("missing fresh key");
        }
        const kit = await issueOwnerKit(next, next.gatewayKeyId, nativeRecoveryMlDsa87);
        const prepared = await setup({
          action: "setup_prepare",
          keys: {
            ownerKey: kit.publicKey,
            rootPin: kit.context.rootPin,
            recoveryKey: await clientRecoveryPublicKey(kit.kit, kit.context, nativeRecoveryMlDsa87),
          },
        });
        if (!prepared || !("request" in prepared)) {
          throw new Error("missing fresh approval");
        }
        const binding = await prepareClawBinding(prepared.request);
        expect(
          await setup({
            ...commit,
            bindingDigest: binding.bindingDigest,
            ownerProof: await proveOwnership(kit.kit, binding.owner, nativeRecoveryMlDsa87),
          }),
        ).toEqual({ published: true, clawId: next.clawId });
        expect((await readStoredClaw())?.client_trust?.delivery?.accepted?.serverKey).toBe(
          head?.serverKey,
        );
        await current.stop();
        current = restart();
        expect(await current.linkSummary()).toMatchObject({
          linked: true,
          hostname,
          clawId: next.clawId,
        });
        return;
      }
      if (scenario !== "success") {
        expect(result).toMatchObject({ step: "switch" });
        expect((await readStoredClaw())?.upgrade?.state).toBe(
          scenario === "retiring" ? "retiring" : "switching",
        );
        expect(await owner.isOwnerClient("tunnel", w1)).toBe(false);
        expect(owner.retiringScheduleLineage()).toHaveProperty("rootPub");
        await owner.stop();
        initial = false;
        if (scenario === "retry" || scenario === "expired") {
          vi.spyOn(Date, "now").mockReturnValue(
            approval.expiresAtMs + (scenario === "expired" ? 60001 : -1),
          );
        }
        const received: string[] = [];
        if (scenario === "expired") {
          alerts.mockImplementation(await linkedOwnerInbox(received));
          stopJobs.mockResolvedValue({ stopRequested: 1 });
          const paused = (await readStoredClaw())!;
          await writeStoredClaw({
            ...paused,
            member_recovery_uses: [
              {
                seq: 2,
                accountId: "prior",
                memberName: "Prior",
                deviceLabel: "Phone",
                peerKey: w1,
                peerFp: "fp:prior",
                usedAt: Math.floor(Date.now() / 1000),
              },
            ],
          });
        }
        reconcileNodes.mockClear();
        current = scenario === "expired" ? restart("v2", true) : restart("v1");
        await current.reconcileRuntimePolicy();
        if (scenario === "expired" || scenario === "conflict") {
          expect(await current.protocolStatus()).toMatchObject({
            upgrade: { state: scenario === "expired" ? "available" : "failed" },
          });
          expect(await current.isOwnerClient("tunnel", w1)).toBe(scenario === "expired");
          if (scenario === "expired") {
            expect(alerts).toHaveBeenCalledExactlyOnceWith(
              expect.objectContaining({ kind: "recovery-use" }),
              expect.any(Function),
            );
            await alerts.mock.results[0]!.value;
            expect(received).toEqual(["Prior used a recovery kit to set up Phone."]);
          }
          expect(reconcileNodes).not.toHaveBeenCalled();
          expect(posts).toHaveLength(1);
          expect(suspend).not.toHaveBeenCalled();
          return;
        }
        if (scenario === "retry") {
          expect(posts).toEqual([posts[0], posts[0]]);
          expect(stopWork).toHaveBeenCalledTimes(1);
        }
      } else {
        expect(result).toEqual({ published: true, clawId: context.clawId });
      }
      expect(await current.linkSummary()).toMatchObject({
        version: 2,
        linked: true,
        hostname: begin.hostname,
        clawId: context.clawId,
      });
      expect(close.mock.calls.flat(2)).toContain("remote");
      expect(suspend).toHaveBeenCalled();
      const published = await readStoredClaw();
      expect(published?.authority).toBeNull();
      expect(published?.upgrade).toBeUndefined();
      expect(JSON.stringify(published)).not.toContain("test-token");
      await current.stop();
      let active = false;
      current = restart("v1", false, () => active);
      await current.loadTokenBindings();
      expect(await current.liveAuthority()).toBeNull();
      active = true;
      await current.reconcileRuntimePolicy();
      expect(await current.liveAuthority()).not.toBeNull();
      expect(await current.protocolStatus()).toEqual({
        protocol: { active: "v2", offered: "v1" },
        upgrade: null,
      });
      expect(await current.isOwnerClient("tunnel", w1)).toBe(false);
      expect(await current.formerPeople(false, () => {})).toMatchObject({
        ownerDevices: [{ label: "phone" }],
      });
      expect(await current.formerPeople(true, () => {})).toBeNull();
      expect((await readStoredClaw())?.formerPeople).toBeUndefined();
    } finally {
      await current.stop();
    }
  });
}

it.for(["endpoint load", "tunnel stop", "stage stop"] as const)(
  "resumes v1 and offers a fresh upgrade after disable interrupts %s",
  async (interruption, { state: _state }) => {
    const { owner, restart, w1, begin } = await start();
    await owner.stop();
    let enabled = true;
    const service = restart("v2", false, () => enabled);
    const gate = createEnteredGate();
    const failure = new Error(interruption);
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("offline"));
    try {
      await service.reconcileRuntimePolicy();
      const previous = service.status();
      const load = keyfile.loadOrCreateEndpointKey;
      vi.spyOn(keyfile, "loadOrCreateEndpointKey").mockImplementationOnce(async (file) => {
        await gate.wait();
        return load(file);
      });
      const createLease = registration.createRegistrationLease;
      const stopStage = vi.fn(async () => {});
      vi.spyOn(registration, "createRegistrationLease").mockImplementationOnce((params) => ({
        ...createLease(params),
        stop: stopStage,
      }));
      const setup = service.localSetup();
      await gate.waitForEntry(setup, "upgrade did not reach endpoint initialization");
      if (interruption !== "endpoint load") {
        gate.release();
        expect(await setup).not.toBeNull();
        (interruption === "tunnel stop" ? stopTunnel : stopStage).mockRejectedValueOnce(failure);
      }
      enabled = false;
      const disabling = service.reconcileRuntimePolicy();
      enabled = true;
      const enabling = service.reconcileRuntimePolicy();
      gate.release();
      if (interruption === "endpoint load") {
        await expect(setup).rejects.toMatchObject({ name: "AbortError" });
        await expect(disabling).resolves.toBeUndefined();
      } else {
        await expect(disabling).rejects.toBe(failure);
        expect(stopStage).toHaveBeenCalledOnce();
      }
      await enabling;
      expect(service.status().state).toBe("on");
      expect(service.status()).not.toBe(previous);
      expect(await service.isOwnerClient("tunnel", w1)).toBe(true);
      const fresh = await service.localSetup();
      const signal = new AbortController().signal;
      fresh?.signedIn(signal, account);
      expect(await fresh?.run(signal, begin, () => {})).toMatchObject({ hostname: begin.hostname });
    } finally {
      gate.release();
      await service.stop();
    }
  },
);

it("serves first v2 setup after starting disabled and enabling without a restart", async ({
  state,
}) => {
  let enabled = false;
  const service = createOpenClawIdService({
    getConfig: () => ({ ...config, enabled }),
    getStateDir: () => state.stateDir,
    getGatewayServer: () => undefined,
    log: { warn: vi.fn(), info: vi.fn() },
  });
  try {
    await service.loadTokenBindings();
    await service.reconcileRuntimePolicy();
    await service.resumeResetSuspension();
    expect(await service.localSetup()).toBeNull();
    enabled = true;
    await service.reconcileRuntimePolicy();
    const setup = await service.localSetup();
    const signal = new AbortController().signal;
    setup?.signedIn(signal, account);
    const hostname = "fresh-abcde.claws.example.test";
    expect(await setup?.run(signal, { action: "setup_key", hostname }, () => {})).toMatchObject({
      hostname,
      audience: config.discoveryUrl,
      gatewayKeyId: expect.any(String),
    });
  } finally {
    await service.stop();
  }
});

it("offers v2 setup as soon as the last pending unlink settles without restarting", async ({
  state: _state,
}) => {
  const { owner, restart } = await start();
  await owner.stop();
  const previous = await linkedClaw();
  const statement = await signStatement(
    "ClawUnlink",
    { claw_id: previous.clawId, binding_seq: 1 },
    previous.device,
  );
  await writeStoredClaw({
    ...emptyRecord(previous.clawId),
    pending_unlinks: [
      { statement, hostname: previous.prep.hostname, discovery_url: config.discoveryUrl },
    ],
  });
  vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
    Response.json({ error: { code: "unlinked", message: "unlinked" } }, { status: 410 }),
  );
  const service = restart();
  try {
    expect(await service.localSetup()).toBeNull();
    await service.reconcileRuntimePolicy();
    await vi.waitFor(async () => expect((await readStoredClaw())?.pending_unlinks).toBeUndefined());
    expect(await service.localSetup()).toBeTruthy();
    expect(await service.prepareLink("local_operator", {})).toMatchObject({
      code: "not_available",
    });
    expect(await service.linkSummary()).toEqual({ linked: false, version: 2 });
  } finally {
    await service.stop();
  }
});

it("names missing v2 settings instead of offering an upgrade", async ({ state: _state }) => {
  const { owner, restart } = await start();
  await owner.stop();
  const service = restart(undefined, true);
  try {
    expect((await service.protocolStatus(true, true)).upgrade).toMatchObject({
      state: "unavailable",
      reason: "An admin needs to add these OpenClaw ID settings first: relay URL.",
    });
    expect(await service.localSetup()).toBeNull();
  } finally {
    await service.stop();
  }
});

it.for([
  {
    discoveryUrl: "http://127.0.0.1:48662",
    hostname: undefined,
    reason: "Use an HTTPS Discovery address to upgrade remote access.",
  },
  {
    discoveryUrl: config.discoveryUrl,
    hostname: "studio-abcde.old.example.test",
    reason: "doesn't match the OpenClaw ID loader domain",
  },
  {
    discoveryUrl: config.discoveryUrl,
    hostname: `studio-abcde.old.${config.loaderDomain}`,
    reason: "doesn't match the OpenClaw ID loader domain",
  },
])("explains why an upgrade can't start: $reason", async (scenario, { state: _state }) => {
  const { owner, restart } = await start(true, scenario.discoveryUrl);
  await owner.stop();
  const record = (await readStoredClaw())!;
  await writeStoredClaw({ ...record, hostname: scenario.hostname ?? record.hostname });
  const service = restart();
  try {
    expect((await service.protocolStatus(true, true)).upgrade).toMatchObject({
      state: "unavailable",
      reason: expect.stringContaining(scenario.reason),
    });
  } finally {
    await service.stop();
  }
});

it("explains leftover v1 unlink records without offering v1 or clearing them", async ({
  state: _state,
}) => {
  const { owner, restart } = await start();
  await owner.stop();
  const previous = await linkedClaw();
  const statement = await signStatement(
    "ClawUnlink",
    { claw_id: previous.clawId, binding_seq: 1 },
    previous.device,
  );
  for (const leftover of [
    {
      pending_unlinks: [
        { statement, hostname: previous.prep.hostname, discovery_url: config.discoveryUrl },
      ],
    },
    {
      token_bindings: [
        { device_id: "phone", role: "operator", peer_key: previous.w1, bound_at: 1 },
      ],
    },
  ]) {
    await writeStoredClaw({ ...emptyRecord(previous.clawId), ...leftover });
    const service = restart();
    try {
      expect(await service.protocolStatus(false, true)).toMatchObject({
        protocol: { active: null, offered: "v2" },
        setupProblem: "An earlier v1 unlink hasn't finished, so remote access can't be set up yet.",
      });
      const refused = { ok: false, code: "not_available" };
      expect(await service.prepareLink("local_operator", {})).toMatchObject(refused);
      expect(await service.commitLink("local_operator", {} as never)).toMatchObject(refused);
      expect(await readStoredClaw()).toMatchObject(leftover);
    } finally {
      await service.stop();
    }
  }
});

it("offers first setup over a prepared v1 record without losing pending unlinks", async ({
  state: _state,
}) => {
  const { owner, restart } = await start();
  await owner.stop();
  const record = (await readStoredClaw())!;
  const previous = await linkedClaw();
  const statement = await signStatement(
    "ClawUnlink",
    { claw_id: previous.clawId, binding_seq: 1 },
    previous.device,
  );
  const pending_unlinks = [
    { statement, hostname: previous.prep.hostname, discovery_url: config.discoveryUrl },
  ];
  await writeStoredClaw({ ...record, pending_unlinks });
  const blocked = restart();
  try {
    expect(await blocked.localSetup()).toBeNull();
    expect(await blocked.protocolStatus()).toMatchObject({ upgrade: { state: "failed" } });
    expect((await readStoredClaw())?.pending_unlinks).toEqual(pending_unlinks);
  } finally {
    await blocked.stop();
  }
  await writeStoredClaw({ ...emptyRecord(record.claw_id), hostname: record.hostname });
  const fresh = restart();
  try {
    expect(await fresh.linkSummary()).toEqual({ linked: false, version: 2 });
    expect(await fresh.localSetup()).toBeTruthy();
  } finally {
    await fresh.stop();
  }
});

it.for([
  { key: "missing", contents: undefined, reason: "Restore the original Gateway key" },
  { key: "wrong", contents: "k".repeat(32), reason: "Restore the original Gateway key" },
  { key: "damaged", contents: "damaged", reason: "key is damaged. Restore it from a backup" },
])(
  "doesn't offer an upgrade while the Gateway key is $key",
  async (scenario, { state: _state }) => {
    const { owner, rpc, stateDir, begin, restart } = await start();
    try {
      vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 401 }));
      const file = gatewayKeyPath(stateDir);
      const original = await fs.readFile(file);
      await owner.reconcileRuntimePolicy();
      expect((await rpc({}, "openclawId.status"))[1].upgrade.state).toBe("available");
      await fs.rm(file);
      if (scenario.contents) {
        await fs.writeFile(file, scenario.contents, { mode: 0o600 });
      }
      expect((await rpc(begin))[2]).toMatchObject({
        details: { code: "upgrade_gateway_key_unavailable" },
        message: expect.stringContaining(scenario.reason),
      });
      expect((await readStoredClaw())?.upgrade).toBeUndefined();
      const staged = keyfile.stagedKeyPath(file);
      await fs.writeFile(staged, original, { mode: 0o600 });
      expect((await rpc({}, "openclawId.status", "reader"))[1].upgrade).toMatchObject({
        state: "unavailable",
        reason: expect.stringContaining(scenario.reason),
      });
      expect(await fs.readFile(staged)).toEqual(original);
      await fs.writeFile(file, original, { mode: 0o600 });
      const { reason } = (await rpc({}, "openclawId.status"))[1].upgrade;
      expect(reason).toContain("restart the Gateway");
      await owner.stop();
      const restarted = restart();
      try {
        await restarted.reconcileRuntimePolicy();
        expect((await restarted.protocolStatus(true, true)).upgrade?.state).toBe("available");
      } finally {
        await restarted.stop();
      }
    } finally {
      await owner.stop();
    }
  },
);

it.for([undefined, "w".repeat(32)])(
  "never installs a staged key this claw isn't bound to when an upgrade starts (active key: %s)",
  async (active, { state: _state }) => {
    const { owner, rpc, stateDir, begin } = await start();
    try {
      const file = gatewayKeyPath(stateDir);
      const staged = keyfile.stagedKeyPath(file);
      await fs.rm(file);
      if (active) {
        await fs.writeFile(file, active, { mode: 0o600 });
      }
      await fs.writeFile(staged, "u".repeat(32), { mode: 0o600 });
      expect((await rpc(begin))[2]).toMatchObject({
        details: { code: "upgrade_gateway_key_unavailable" },
      });
      expect(await fs.readFile(staged, "utf8")).toBe("u".repeat(32));
      expect(await fs.readFile(file, "utf8").catch(() => undefined)).toBe(active);
      expect((await readStoredClaw())?.upgrade).toBeUndefined();
    } finally {
      await owner.stop();
    }
  },
);

it.for([undefined, "w".repeat(32)])(
  "starts an upgrade with the bound key staged, without moving it (active key: %s)",
  async (active, { state: _state }) => {
    const { owner, rpc, stateDir, begin } = await start();
    try {
      const file = gatewayKeyPath(stateDir);
      const staged = keyfile.stagedKeyPath(file);
      const bound = await fs.readFile(file);
      await fs.rename(file, staged);
      if (active) {
        await fs.writeFile(file, active, { mode: 0o600 });
      }
      expect((await rpc(begin))[0]).toBe(true);
      expect((await readStoredClaw())?.upgrade?.state).toBe("preparing");
      expect(await fs.readFile(staged)).toEqual(bound);
      expect(await fs.readFile(file, "utf8").catch(() => undefined)).toBe(active);
    } finally {
      await owner.stop();
    }
  },
);

it("refuses HTTP Discovery before creating an upgrade kit or closing v1 sessions", async ({
  state: _state,
}) => {
  const { owner, begin, rpc, log, close, w1 } = await start(true, "http://127.0.0.1:48662");
  try {
    const network = vi
      .spyOn(globalThis, "fetch")
      .mockRejectedValue(new Error("unexpected network"));
    const [ok, , failure] = await rpc(begin);
    expect(ok).toBe(false);
    expect(failure).toMatchObject({
      code: "INVALID_REQUEST",
      details: { code: "upgrade_requires_https" },
      message: expect.stringContaining("HTTPS Discovery"),
    });
    expect(log.warn).toHaveBeenCalledWith("openclaw-id: setup failed (upgrade_requires_https)");
    expect(network).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();
    expect(await owner.isOwnerClient("tunnel", w1)).toBe(true);
    expect((await owner.protocolStatus()).upgrade?.state).toBe("available");
    expect((await readStoredClaw())?.upgrade).toBeUndefined();
  } finally {
    await owner.stop();
  }
});

it("reports an upgrade as unavailable to a read-only CLI while Discovery serves no v2 routes", async ({
  state: _state,
}) => {
  const { owner, rpc } = await start();
  try {
    const network = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        Response.json({ error: { code: "not_found", message: "not found" } }, { status: 404 }),
      )
      .mockResolvedValueOnce(
        Response.json({ error: { code: "unauthorized", message: "x" } }, { status: 401 }),
      );
    const [ok, status] = await rpc({}, "openclawId.status", "reader");
    expect(ok).toBe(true);
    expect(status).toMatchObject({
      upgrade: {
        state: "unavailable",
        reason: expect.stringMatching(/doesn't support OpenClaw ID v2/),
      },
    });
    const [probe, init] = network.mock.calls[0]!;
    expect(probe instanceof URL ? probe.href : probe).toBe(
      `${config.discoveryUrl}/v2/account/claws`,
    );
    expect(new Headers(init?.headers).has("authorization")).toBe(false);
    expect((await rpc({}, "openclawId.status", "reader"))[1].upgrade.state).toBe("available");
  } finally {
    await owner.stop();
  }
});

it.for([
  {
    step: "account_session",
    session: Response.json({ error: { code: "unauthorized", message: "x" } }, { status: 401 }),
    confirm: undefined,
    log: "account_session (HTTP 401, unauthorized)",
    message: /didn't accept the OpenClaw ID sign-in/,
  },
  {
    step: "discovery_confirm",
    session: Response.json({ session: "session-secret", account_id: account.sub }, { status: 201 }),
    confirm: Response.json({ error: { code: "not_found", message: "x" } }, { status: 404 }),
    log: "discovery_confirm (HTTP 404, not_found)",
    message: /doesn't support OpenClaw ID v2/,
  },
])(
  "names the failed $step step when Discovery refuses setup",
  async (scenario, { state: _state }) => {
    const { owner, run, begin, rpc, log } = await start();
    try {
      const { commit } = await prepareSetupCommit(await run(begin), run);
      const network = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(scenario.session);
      if (scenario.confirm) {
        network.mockResolvedValueOnce(scenario.confirm);
      }
      const [ok, , failure] = await rpc(commit);
      expect(ok).toBe(false);
      expect(failure).toMatchObject({
        code: "INVALID_REQUEST",
        message: expect.stringMatching(scenario.message),
        details: {
          code: "setup_refused",
          step: scenario.step,
          httpStatus: scenario.session.status === 201 ? 404 : 401,
        },
      });
      expect(JSON.stringify(failure)).not.toMatch(/test-token|session-secret/);
      expect(log.warn).toHaveBeenCalledWith(`openclaw-id: setup refused at ${scenario.log}`);
    } finally {
      await owner.stop();
    }
  },
);

it("omits exception text from setup diagnostics", async ({ state: _state }) => {
  const { owner, setup, rpc, log, begin } = await start();
  try {
    vi.spyOn(setup, "run").mockRejectedValueOnce(new Error("sensitive-fixture-text"));
    const [ok, , failure] = await rpc(begin);
    expect(ok).toBe(false);
    expect(failure.code).toBe("UNAVAILABLE");
    expect(JSON.stringify(failure)).not.toContain("sensitive-fixture-text");
    expect(log.warn).toHaveBeenCalledExactlyOnceWith(
      "openclaw-id: setup failed (setup_unavailable)",
    );
  } finally {
    await owner.stop();
  }
});

it("restores pending v1 approvals when upgrade key setup fails", async ({ state: _state }) => {
  const claw = await linkedClaw();
  const { authority, prep, stateDir } = claw;
  await authority.recordDiscovery({
    owner_account_id: account.sub,
    published_binding_seq: prep.binding_seq,
  });
  const email = "bob@example.test";
  const { cap, inviteId, proofKey } = await ownerInvite(claw, { email });
  await authority.registerInvite({ cap, proofKey }, "local_operator");
  const { message } = await redemptionMail({
    clawId: claw.clawId,
    inviteId,
    proofKey,
    accountId: "bob",
    email,
  });
  await authority.redeem(message.payload.redemption, message.from);
  const { service } = serviceFor(authority, config);
  const pending = (await service.linkStatus()).invites;
  expect(pending).toMatchObject([{ status: "pending" }]);
  const setup = (await service.localSetup())!;
  const connection = new AbortController().signal;
  setup.signedIn(connection, account);
  await fs.writeFile(join(stateDir, "openclaw-id", "gateway-v2.key"), "short", {
    mode: 0o600,
    flag: "wx",
  });
  await expect(
    setup.run(connection, { action: "setup_key", hostname: prep.hostname }, () => {}),
  ).rejects.toThrow("not a 32-byte key");
  expect((await service.protocolStatus()).upgrade?.state).toBe("available");
  expect((await service.linkStatus()).invites).toEqual(pending);
  expect(await setup.run(connection, { action: "setup_cancel" }, () => {})).toBeNull();
});

it("offers an upgrade after v1 registration completes in the same process", async ({
  state: _state,
}) => {
  const { authority, prep } = await linkedClaw();
  const { service } = serviceFor(authority, config);
  expect(await service.protocolStatus()).toMatchObject({
    upgrade: { state: "failed", reason: expect.stringMatching(/registration/i) },
  });
  expect(await service.localSetup()).toBeNull();
  await authority.recordDiscovery({
    owner_account_id: account.sub,
    published_binding_seq: prep.binding_seq,
  });
  expect(await service.protocolStatus()).toMatchObject({ upgrade: { state: "available" } });
  const setup = await service.localSetup();
  expect(setup).toBeTruthy();
  expect(await service.localSetup()).toBe(setup);
});
