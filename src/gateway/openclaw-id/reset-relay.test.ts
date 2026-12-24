import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const prepareProof = vi.fn();
vi.mock("../../../packages/openclaw-id-protocol/src/index.js", async (load) => ({
  ...(await load<object>()),
  prepareClawReset: async () => ({ binding: { clawId: "claw" }, prepareProof }),
}));

const { createResetRelay } = await import("./reset-relay.js");
type Relay = Parameters<typeof createResetRelay>[0];
type Host = Parameters<typeof createResetRelay>[1];

const keys = {
  generation: "g2",
  ownerKey: "owner-key",
  rootPin: "pin",
  recoveryKey: "recovery-key",
  acknowledged: { impact: true, savedKit: true },
};
const plan = {
  request: { operationId: "op-1", current: { binding: { gatewayKey: "old-gateway" } } },
  evidence: { publication: "p", projection: "j", route: "r" },
  resetDigest: "digest-1",
  expiresAtMs: Number.MAX_SAFE_INTEGER,
  replacement: { gatewayKey: "new-gateway" },
};
const target: NonNullable<ReturnType<Host["pending"]>>["target"] = {
  checkpoint: {
    membershipRevision: 1,
    issuedAtMs: 1,
    grantDigest: "grant",
    bindingDigest: "binding",
    publicationDigest: "publication",
    projectionDigest: "projection",
  },
  route: { bindingDigest: "binding", revision: 0, routeDigest: "route" },
  serverKey: "iroh:00",
};
const bytes = (text: string) => new TextEncoder().encode(text);
const current = () => {};

function setup(overrides: Partial<Host> = {}) {
  const reads: Array<Awaited<ReturnType<Relay["readReset"]>>> = [];
  const relay = {
    createReset: vi.fn(async () => ({ requestId: "req", code: "ABCD2345" })),
    readReset: vi.fn(async () => reads.shift() ?? { state: "waiting_keys" }),
    postPlan: vi.fn<Relay["postPlan"]>(async () => {}),
    publish: vi.fn(async () => {}),
    readOutcome: vi.fn<Relay["readOutcome"]>(async () => null),
  } satisfies Relay;
  const staged = {
    gatewayKey: "new-gateway",
    gatewayKeyId: "kid",
    sign: vi.fn(async () => bytes("g")),
  };
  const host = {
    clawId: () => "claw",
    holder: () => "holder",
    impact: async () => ({
      hostname: "my-claw.claw.localhost",
      members: 0,
      ownerDevices: 2,
      memberDevices: 0,
      nodes: 0,
      openInvites: 0,
      pendingApprovals: 0,
      scheduledWork: null,
    }),
    stage: vi.fn(async () => staged),
    discard: vi.fn(async () => {}),
    retiringSign: () => async () => bytes("c"),
    prepareReset: vi.fn(async () => structuredClone(plan) as never),
    commitReset: vi.fn(async () => true),
    pending: () => null,
    publish: vi.fn(async () => ({ state: "published" as const })),
    cancelPrepared: vi.fn(),
    adopt: vi.fn(),
    promote: vi.fn(async () => {}),
    loaderOrigin: () => "https://claws.example.test",
    onChange: vi.fn(),
    ...overrides,
  } satisfies Host;
  return { relay, host, reads, staged, reset: createResetRelay(relay, host) };
}

async function until(check: () => boolean) {
  for (let i = 0; i < 200 && !check(); i++) {
    await vi.advanceTimersByTimeAsync(1_000);
  }
  expect(check()).toBe(true);
}

describe("full reset coordinator", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    prepareProof.mockResolvedValue({
      resetDigest: "digest-1",
      gateway: bytes("gateway-transcript"),
      currentGateway: bytes("current-transcript"),
    });
  });
  afterEach(() => {
    vi.useRealTimers();
    prepareProof.mockReset();
  });

  it("relays keys, plan and approval, then commits, publishes and promotes the new key", async () => {
    const { relay, host, reads, reset } = setup();
    const started = await reset.start(current);
    expect(started).toMatchObject({
      state: "waiting_keys",
      code: "ABCD2345",
      approveUrl: "https://claws.example.test/reset#code=ABCD2345",
    });
    expect(relay.createReset).toHaveBeenCalledWith(
      "claw",
      "holder",
      expect.objectContaining({ gatewayKeyId: "kid" }),
      expect.anything(),
    );
    expect(reset.owner.directLocalOwner()).toBe(true);
    reads.push({ state: "keys", keys });
    await until(() => relay.postPlan.mock.calls.length === 1);
    expect(relay.postPlan.mock.calls[0]?.[3]).toEqual({
      plan: plan.request,
      evidence: plan.evidence,
    });
    expect(reset.status().state).toBe("planned");
    reads.push({
      state: "approved",
      approval: { operationId: "op-1", resetDigest: "digest-1", owner: "owner-proof" },
    });
    await until(() => reset.status().state === "published");
    const proof = JSON.parse(vi.mocked(host.commitReset).mock.calls[0]![0]) as Record<
      string,
      string
    >;
    expect(proof.owner).toBe("owner-proof");
    expect(proof.gateway).toBeTruthy();
    expect(proof.currentGateway).toBeTruthy();
    expect(host.adopt).toHaveBeenCalledOnce();
    expect(host.promote).toHaveBeenCalledOnce();
    expect(host.discard).not.toHaveBeenCalled();
  });

  it("exposes the relayed keys and acknowledgments only to the local reset", async () => {
    const { reads, reset } = setup();
    expect(reset.owner.inputsFor({ grantId: "g", scopeDigest: "s" }, "iroh:00", "aud")).toBeNull();
    await reset.start(current);
    reads.push({
      state: "keys",
      keys: { ...keys, acknowledged: { impact: true, savedKit: false } },
    });
    await until(() => reset.status().state === "planned");
    expect(
      reset.owner.inputsFor({ grantId: "g", scopeDigest: "s" }, "iroh:00", "aud"),
    ).toMatchObject({
      replacement: { gatewayKey: "new-gateway", ownerKey: "owner-key", grantId: "g" },
    });
    expect(reset.owner.confirmsImpact()).toBe(true);
    expect(reset.owner.acknowledgesSavedKit()).toBe(false);
  });

  it("ignores an approval for a different reset digest and expires without committing", async () => {
    const { host, reads, reset } = setup({
      prepareReset: vi.fn(
        async () => ({ ...structuredClone(plan), expiresAtMs: Date.now() + 5_000 }) as never,
      ),
    });
    await reset.start(current);
    reads.push({ state: "keys", keys });
    await until(() => reset.status().state === "planned");
    reads.push({
      state: "approved",
      approval: { operationId: "op-1", resetDigest: "other", owner: "owner-proof" },
    });
    await until(() => reset.status().state === "expired");
    expect(host.commitReset).not.toHaveBeenCalled();
    expect(host.cancelPrepared).toHaveBeenCalledWith("op-1");
  });

  it("refuses to commit when the approved digest differs from the reconstructed plan", async () => {
    const { host, reads, reset } = setup();
    prepareProof.mockResolvedValue({
      resetDigest: "tampered",
      gateway: bytes("g"),
      currentGateway: bytes("c"),
    });
    await reset.start(current);
    reads.push({ state: "keys", keys });
    reads.push({
      state: "approved",
      approval: { operationId: "op-1", resetDigest: "digest-1", owner: "owner-proof" },
    });
    await until(() => reset.status().state === "failed");
    expect(host.commitReset).not.toHaveBeenCalled();
    expect(host.discard).toHaveBeenCalledOnce();
  });

  it("refuses to start without a loader address for the approval link", async () => {
    const { relay, reset } = setup({ loaderOrigin: () => null });
    await expect(reset.start(current)).rejects.toThrow(/loader address/);
    expect(relay.createReset).not.toHaveBeenCalled();
  });

  it("cancels before commit and discards the staged key", async () => {
    const { host, reset } = setup();
    await reset.start(current);
    expect(reset.cancel()).toBe(true);
    expect(reset.status().state).toBe("cancelled");
    expect(reset.owner.directLocalOwner()).toBe(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(host.discard).toHaveBeenCalledOnce();
  });

  it("keeps retrying publication after a committed reset without discarding the new key", async () => {
    let failures = 2;
    const { host, reads, reset } = setup({
      publish: vi.fn(async () => {
        if (failures-- > 0) {
          throw new Error("Discovery unreachable");
        }
        return { state: "published" as const };
      }),
    });
    await reset.start(current);
    reads.push({ state: "keys", keys });
    reads.push({
      state: "approved",
      approval: { operationId: "op-1", resetDigest: "digest-1", owner: "owner-proof" },
    });
    await until(() => reset.status().state === "publication_pending");
    await until(() => reset.status().state === "published");
    expect(host.publish).toHaveBeenCalledTimes(3);
    expect(host.discard).not.toHaveBeenCalled();
    expect(reset.cancel()).toBe(false);
  });

  it("preserves the staged key when the commit outcome cannot be read", async () => {
    let uncertain = false;
    const { reads, reset, host } = setup({
      clawId: () => (uncertain ? null : "claw"),
      commitReset: vi.fn(async () => {
        uncertain = true;
        throw new Error("restart to reload authority");
      }),
    });
    reads.push(
      { state: "keys", keys },
      {
        state: "approved",
        approval: { operationId: "op-1", resetDigest: "digest-1", owner: "owner-proof" },
      },
    );
    await reset.start(current);
    await until(() => reset.status().state === "failed");
    expect(host.discard).not.toHaveBeenCalled();
    expect(host.publish).not.toHaveBeenCalled();
  });

  it("keeps the successor when suspension fails after the durable commit", async () => {
    let committed = false;
    const { reads, reset, host } = setup({
      commitReset: vi.fn(async () => {
        committed = true;
        throw new Error("suspension interrupted");
      }),
      pending: () => (committed ? { operationId: "op-1", requestId: "req", target } : null),
      publish: vi.fn().mockResolvedValueOnce(undefined).mockResolvedValue({ state: "published" }),
      promote: vi
        .fn()
        .mockRejectedValueOnce(new Error("rename failed"))
        .mockResolvedValue(undefined),
    });
    reads.push(
      { state: "keys", keys },
      {
        state: "approved",
        approval: { operationId: "op-1", resetDigest: "digest-1", owner: "owner-proof" },
      },
    );
    await reset.start(current);
    await until(() => reset.status().state === "published");
    expect(host.adopt).toHaveBeenCalledOnce();
    expect(host.publish).toHaveBeenCalledTimes(2);
    expect(host.promote).toHaveBeenCalledTimes(2);
    expect(host.discard).not.toHaveBeenCalled();
  });

  it("only switches to the successor pin for the exact persisted outcome", async () => {
    const { relay, reset, host, staged } = setup({
      pending: () => ({ operationId: "op-1", requestId: "req", target }),
      publish: vi.fn(async () => undefined),
    });
    reset.resume(staged);
    const signal = new AbortController().signal;
    const read = () => reset.owner.readOutcome("op-1", "digest-1", signal);
    const checkpoints = { projection: target.checkpoint, route: target.route };
    relay.readOutcome.mockResolvedValueOnce({
      resetDigest: "digest-1",
      checkpoints: { ...checkpoints, route: { ...target.route, revision: 1 } },
    });
    expect(await read()).toBeNull();
    expect(reset.published()).toBe(false);
    relay.readOutcome.mockResolvedValueOnce({ resetDigest: "digest-1", checkpoints });
    expect(await read()).toMatchObject({ head: target });
    expect(reset.published()).toBe(true);
    expect(reset.status().state).toBe("publication_pending");
    expect(host.promote).not.toHaveBeenCalled();
    expect(reset.owner.directLocalOwner()).toBe(false);
    reset.stop();
  });

  it("reports an unpublished outcome as unapplied and a matching one as the successor head", async () => {
    const { relay, reset } = setup();
    expect(await reset.owner.readOutcome("op-1", "digest-1", new AbortController().signal)).toBe(
      "unapplied",
    );
    relay.readOutcome.mockRejectedValueOnce(new Error("offline"));
    expect(
      await reset.owner.readOutcome("op-1", "digest-1", new AbortController().signal),
    ).toBeNull();
  });

  it("stays cancelled when the owner cancels while the approved reset is being signed", async () => {
    const signing = Promise.withResolvers<Uint8Array<ArrayBuffer>>();
    const { relay, host, reads, staged, reset } = setup();
    staged.sign.mockImplementationOnce(() => signing.promise);
    await reset.start(current);
    reads.push({ state: "keys", keys });
    await until(() => relay.postPlan.mock.calls.length === 1);
    reads.push({
      state: "approved",
      approval: { operationId: "op-1", resetDigest: "digest-1", owner: "owner-proof" },
    });
    await until(() => staged.sign.mock.calls.length === 1);
    expect(reset.cancel()).toBe(true);
    signing.resolve(bytes("g"));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(reset.status().state).toBe("cancelled");
    expect(host.commitReset).not.toHaveBeenCalled();
    expect(host.adopt).not.toHaveBeenCalled();
  });

  it("stops polling Discovery when a read in flight returns after cancellation", async () => {
    const { relay, reset } = setup();
    const inFlight = Promise.withResolvers<Awaited<ReturnType<Relay["readReset"]>>>();
    relay.readReset.mockImplementationOnce(() => inFlight.promise);
    await reset.start(current);
    await vi.advanceTimersByTimeAsync(0);
    expect(relay.readReset).toHaveBeenCalledOnce();
    expect(reset.cancel()).toBe(true);
    inFlight.resolve({ state: "waiting_keys" });
    const polls = relay.readReset.mock.calls.length;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(relay.readReset).toHaveBeenCalledTimes(polls);
    expect(reset.status().state).toBe("cancelled");
  });
});
