import { afterEach, expect, it, vi } from "vitest";
import {
  bytesToBase64url,
  formatIrohEndpointKey,
  randomBytes,
  type ClientRecoveryRequest,
} from "../../../packages/openclaw-id-protocol/src/index.js";
import { createCeremonyRelay, type EnrollRelay } from "./ceremony-relay.js";
import { emptyRecord } from "./claw-store.js";
import { advance } from "./client-recovery-operations.js";
import { prepareClientRecovery } from "./client-recovery.js";
import type { ClientTrust, Subject } from "./client-trust.js";
import { createDeviceEnrollment } from "./device-enrollment.js";
import { createMembershipApprovals, MembershipApprovalExpired } from "./membership-approval.js";
import { listOwnerAttention } from "./owner-attention.js";

afterEach(() => vi.useRealTimers());

const refused = { ok: false, refused: "no_matching_request" };

const binary = (length = 32) => bytesToBase64url(randomBytes(length));
const peer = () => formatIrohEndpointKey(randomBytes(32));
const pair = () => ({ ed25519: binary(), mlDsa87: binary(2592) });
const signal = new AbortController().signal;
const guard = () => {};

function fixture() {
  const binding = { clawId: "claw", generation: "g", bindingDigest: binary(), rootPin: binary() };
  const scopeDigest = binary();
  const subject = (accountId: string, role: "owner" | "member"): Subject => ({
    registration: {
      ...binding,
      role,
      accountId,
      grantId: accountId,
      recoveryKey: role === "owner" ? binary(2592) : "",
    },
    ...(role === "member" ? { member: { role: "reader", scopeDigest } } : {}),
    devices: [
      {
        peerKey: peer(),
        keys: pair(),
        scopeDigest,
        enrolledAtMs: Date.now(),
        operationId: accountId,
      },
    ],
    pending: null,
  });
  const owner = subject("owner", "owner");
  const alice = subject("alice", "member");
  const bob = subject("bob", "member");
  const trust: ClientTrust = {
    binding,
    subjects: [owner, alice, bob],
    revision: 1,
    digest: binary(),
    notices: [],
    publicBinding: null,
  };
  const members = new Map<object, string>();
  const items: Awaited<ReturnType<EnrollRelay["listEnrollments"]>> = ["alice", "bob"].map(
    (accountId) => ({
      accountId,
      requestId: accountId,
      method: "approval",
      peerKey: peer(),
      keys: pair(),
      askOwner: accountId === "bob" ? true : undefined,
    }),
  );
  const claim = vi.fn<EnrollRelay["readProof"]>(async () => ({ proof: true }));
  const complete = vi.fn(async () => true);
  const relay: EnrollRelay = {
    listEnrollments: async () => items,
    postChallenge: async (_claw, _holder, id, request) => {
      items.find((item) => item.requestId === id)!.operationId = request.operationId;
    },
    readProof: claim,
    postResult: async () => {},
  };
  const open = () =>
    createDeviceEnrollment({
      relay,
      holder: () => "holder",
      trust: () => trust,
      signer: () => ({
        gatewayKey: "key",
        gatewayKeyId: "id",
        sign: async () => new Uint8Array(4627),
      }),
      account: (connection, id) => members.set(connection, id),
      recovery: {
        async decide(connection, keys, selection) {
          const accountId = members.get(connection)!;
          const target = trust.subjects.find((s) => s.registration.accountId === accountId)!;
          const { registration } = target;
          const request = prepareClientRecovery(
            {
              binding,
              authenticatedAccountId: accountId,
              registration,
              liveGrant: { role: registration.role, accountId, grantId: accountId, scopeDigest },
              predecessorRevision: trust.revision,
              predecessorDigest: trust.digest,
            },
            keys,
            selection,
          );
          if (!request) {
            return { refusal: null };
          }
          target.pending = request;
          return { request };
        },
        complete,
        async deny(request, check) {
          const target = trust.subjects.find((s) => s.pending?.operationId === request.operationId);
          if (!target) {
            return false;
          }
          check();
          target.pending = null;
          return true;
        },
      },
      notify: guard,
    });
  const attention = () =>
    listOwnerAttention({ ...emptyRecord(binding.clawId), client_trust: trust }, Date.now() / 1000);
  const approvals = createMembershipApprovals(() => trust);
  const prepare = (
    actor: Parameters<typeof approvals.prepare>[0],
    request: ClientRecoveryRequest,
  ) =>
    approvals.prepare(actor, {
      action: "prepare",
      method: "openclawId.enrollment.approve",
      params: { operationId: request.operationId, code: "AAAA-BBBB" },
    });
  return { open, items, claim, complete, attention, alice, bob, owner, prepare, trust };
}

it("isolates self and owner decisions through listing, signature preparation, denial, approval and restart", async () => {
  const f = fixture();
  const initial = f.open();
  await initial.serve(signal);
  const self = initial.pending("alice")!;
  const askOwner = initial.pending()!;
  expect(self.accountId).toBe("alice");
  expect(askOwner.accountId).toBe("bob");
  expect(initial.pending("bob")).toBeNull();
  expect(initial.pending("eve")).toBeNull();
  expect(f.attention()).toEqual([expect.objectContaining({ accountId: "bob" })]);
  const owner = { kind: "owner" as const, peerKey: f.owner.devices[0]!.peerKey };
  const alice = {
    kind: "member" as const,
    accountId: "alice",
    peerKey: f.alice.devices[0]!.peerKey,
  };
  const bob = { kind: "member" as const, accountId: "bob", peerKey: f.bob.devices[0]!.peerKey };
  expect(() => f.prepare(owner, f.alice.pending!)).toThrow();
  expect(() => f.prepare(bob, f.bob.pending!)).toThrow();
  expect(f.prepare(alice, f.alice.pending!).accountId).toBe("alice");
  expect(f.prepare(owner, f.bob.pending!).accountId).toBe("owner");
  const api = f.open();
  await api.serve(signal);
  expect(api.pending("alice")).toEqual(self);
  expect(api.pending()).toEqual(askOwner);
  expect(await api.deny(self.operationId, self.code, guard)).toBe(false);
  expect(await api.deny(askOwner.operationId, askOwner.code, guard, "bob")).toBe(false);
  expect(await api.approve(self.operationId, self.code, guard)).toEqual(refused);
  expect(await api.approve(self.operationId, self.code, guard, signal, bob)).toEqual(refused);
  expect(await api.approve(askOwner.operationId, askOwner.code, guard, signal, bob)).toEqual(
    refused,
  );
  expect(f.claim).not.toHaveBeenCalled();
  expect(await api.approve(self.operationId, self.code, guard, signal, alice)).toEqual({
    ok: true,
  });
  expect(f.claim).toHaveBeenCalledWith(
    "claw",
    "holder",
    "alice",
    expect.any(AbortSignal),
    self.operationId,
  );
  expect(await api.approve(askOwner.operationId, askOwner.code, guard, signal, owner)).toEqual({
    ok: true,
  });
  expect(f.complete).toHaveBeenCalledTimes(2);
});

it("retires cancelled owner attention and the exact persisted challenge on the next holder poll", async () => {
  const f = fixture();
  const api = f.open();
  await api.serve(signal);
  const request = api.pending()!;
  f.items.pop();
  await api.serve(signal);
  expect(api.pending()).toBeNull();
  expect(f.bob.pending).toBeNull();
  expect(api.pending("alice")).not.toBeNull();
  expect(f.attention()).toEqual([]);
  expect(await api.approve(request.operationId, request.code, guard)).toEqual(refused);
  expect(f.claim).not.toHaveBeenCalled();
});

it("keeps a waiting request through other people's changes and drops it when its own access changes", async () => {
  const f = fixture();
  await f.open().serve(signal);
  const { trust, owner, alice, bob } = f;
  const waiting = async (next?: Subject, binding = trust.binding) =>
    (await advance(trust, binding, next ? [owner, next] : [owner])).subjects.find(
      (s) => s.registration.accountId === "bob",
    )?.pending;
  expect(bob.pending).not.toBeNull();
  expect(await waiting(bob)).toEqual(bob.pending);
  expect((await advance(trust, trust.binding, [owner, alice])).subjects).toHaveLength(2);
  expect(await waiting()).toBeUndefined();
  const { registration, member } = bob;
  for (const change of [
    { registration: { ...registration, grantId: "rejoined" } },
    { registration: { ...registration, recoveryKey: binary(2592) } },
    { registration: { ...registration, bindingDigest: binary() } },
    { member: { ...member!, role: "writer", scopeDigest: binary() } },
    { devices: [] },
  ]) {
    expect(await waiting({ ...bob, ...change })).toBeNull();
  }
});

it("keeps an owner request open across a late restart and refuses its code once replaced", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const f = fixture();
  await f.open().serve(signal);
  const operationId = f.bob.pending!.operationId;
  vi.setSystemTime(Date.now() + 29 * 60_000);
  const api = f.open();
  await api.serve(signal);
  const waiting = api.pending()!;
  expect(waiting.operationId).toBe(operationId);
  const item = f.items.find((entry) => entry.accountId === "bob")!;
  Object.assign(item, { requestId: "replacement", keys: pair(), operationId: undefined });
  await api.serve(signal);
  const replacement = api.pending()!;
  expect(replacement.code).not.toBe(waiting.code);
  expect(await api.approve(operationId, waiting.code, guard)).toEqual(refused);
  expect(await api.approve(replacement.operationId, waiting.code, guard)).toEqual(refused);
  expect(await api.approve(replacement.operationId, replacement.code, guard)).toEqual({ ok: true });
  expect(f.claim).toHaveBeenCalledExactlyOnceWith(
    "claw",
    "holder",
    "replacement",
    expect.any(AbortSignal),
    replacement.operationId,
  );
});

it.each(["while waiting", "during the last check", "before the write", "with its signature"])(
  "asks for approval again when an approval expires %s",
  async (when) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const f = fixture();
    const api = f.open();
    await api.serve(signal);
    const waiting = api.pending()!;
    const expire = () => vi.setSystemTime(Date.now() + 2 * 60_000);
    if (when === "during the last check") {
      f.claim.mockImplementationOnce(async () => {
        expire();
        return { proof: true };
      });
    } else if (when !== "before the write") {
      f.claim.mockResolvedValueOnce(null);
    }
    const written = vi.fn();
    f.complete.mockImplementation(async (...args: unknown[]) => {
      if (when === "before the write" && !written.mock.calls.length) {
        written("attempt");
        expire();
      }
      (args[3] as { assertCurrent: () => void }).assertCurrent();
      written("commit");
      return true;
    });
    let checks = 0;
    const approval = api.approve(waiting.operationId, waiting.code, () => {
      if (when === "with its signature" && ++checks > 1) {
        throw new MembershipApprovalExpired();
      }
    });
    if (when === "while waiting") {
      expire();
    }
    expect(await approval).toEqual({ ok: false, refused: "approval_expired" });
    expect(written).not.toHaveBeenCalledWith("commit");
    expect(api.pending()).toEqual(waiting);
    expect(await api.approve(waiting.operationId, waiting.code, guard)).toEqual({ ok: true });
    expect(written).toHaveBeenCalledWith("commit");
  },
);

it.each(["fails", "hangs"])(
  "asks for approval again when the last check %s past the approval deadline",
  async (mode) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const f = fixture();
    const api = f.open();
    await api.serve(signal);
    const waiting = api.pending()!;
    const start = Date.now();
    f.claim.mockImplementationOnce(async () => {
      vi.setSystemTime(start + 2 * 60_000 - 20);
      return null;
    });
    f.claim.mockImplementationOnce(async (_claw, _holder, _id, read) => {
      if (mode === "hangs") {
        await new Promise<void>((resolve) => {
          read.addEventListener("abort", () => resolve(), { once: true });
        });
      }
      vi.setSystemTime(start + 2 * 60_000);
      throw new Error("Relay read failed");
    });
    expect(await api.approve(waiting.operationId, waiting.code, guard)).toEqual({
      ok: false,
      refused: "approval_expired",
    });
    expect(f.complete).not.toHaveBeenCalled();
    expect(api.pending()).toEqual(waiting);
    expect(await api.approve(waiting.operationId, waiting.code, guard)).toEqual({ ok: true });
  },
);

it("stops a stalled check when the signed approval expires", async () => {
  const f = fixture();
  const api = f.open();
  await api.serve(signal);
  const waiting = api.pending()!;
  const stall: EnrollRelay["readProof"] = (_claw, _holder, _id, read) =>
    new Promise((_resolve, reject) => {
      read.addEventListener("abort", () => reject(read.reason as Error), { once: true });
    });
  f.claim.mockImplementationOnce(stall);
  const signedUntil = Date.now() + 50;
  expect(
    await api.approve(waiting.operationId, waiting.code, guard, signal, undefined, signedUntil),
  ).toEqual({ ok: false, refused: "approval_expired" });
  expect(api.pending()).toEqual(waiting);
  f.claim.mockImplementationOnce(stall);
  const caller = new AbortController();
  const approval = api.approve(waiting.operationId, waiting.code, guard, caller.signal);
  caller.abort(new Error("Owner left"));
  await expect(approval).rejects.toThrow("Owner left");
  expect(api.pending()).toEqual(waiting);
  expect(f.complete).not.toHaveBeenCalled();
});

it("keeps relay failures distinct and reports a request that ended with its approval", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const f = fixture();
  const api = f.open();
  await api.serve(signal);
  const waiting = api.pending()!;
  f.claim.mockRejectedValueOnce(new Error("Relay read failed"));
  await expect(api.approve(waiting.operationId, waiting.code, guard)).rejects.toThrow(
    "Relay read failed",
  );
  f.claim.mockImplementationOnce(async () => {
    vi.setSystemTime(waiting.expiresAtMs);
    throw new Error("Relay read failed");
  });
  expect(await api.approve(waiting.operationId, waiting.code, guard)).toEqual({
    ok: false,
    refused: "device_not_confirmed",
  });
  expect(f.complete).not.toHaveBeenCalled();
});

it("claims only an exact approval and retains the read-only kit path", async () => {
  const requests: Request[] = [];
  const relay = createCeremonyRelay("https://discovery.test", async (url, options) => {
    requests.push(new Request(url, options));
    return Response.json({});
  });
  expect(await relay.readProof("claw", "holder", "id", signal, "op")).toBeNull();
  expect(requests[0]!.method).toBe("POST");
  expect(requests[0]!.url).toMatch(/\/enroll-requests\/id\/claim$/);
  expect(await requests[0]!.json()).toEqual({ operationId: "op" });
  expect(await relay.readProof("claw", "holder", "id", signal)).toBeNull();
  expect(requests[1]!.method).toBe("GET");
});

it("does not interpret a malformed relay list as an applicant cancellation", async () => {
  const item = {
    requestId: "req",
    accountId: "member",
    peerKey: peer(),
    keys: pair(),
    method: "approval",
    askOwner: true,
    operationId: "owner:op",
  };
  let response: unknown = [item];
  const relay = createCeremonyRelay("https://discovery.test", async () => Response.json(response));
  const list = () => relay.listEnrollments("claw", "holder", signal);
  expect(await list()).toEqual([item]);
  for (response of [{}, [item, { ...item, askOwner: "true" }], [{ ...item, operationId: "" }]]) {
    await expect(list()).rejects.toThrow("Invalid enrollment list");
  }
});

it("says that a request waits again once an unfinished approval runs out", async () => {
  const f = fixture();
  const api = f.open();
  await api.serve(signal);
  const waiting = api.pending()!;
  const listed: unknown[] = [];
  api.subscribe(() => listed.push(api.pending()));
  f.claim.mockResolvedValue(null);
  const owner = { kind: "owner" as const, peerKey: f.owner.devices[0]!.peerKey };
  const approving = api.approve(
    waiting.operationId,
    waiting.code,
    guard,
    undefined,
    owner,
    Date.now() + 50,
  );
  expect(api.pending()).toBeNull();
  expect(await approving).toEqual({ ok: false, refused: "approval_expired" });
  expect(listed).toEqual([waiting]);
  f.claim.mockResolvedValue({ proof: true });
  expect(await api.approve(waiting.operationId, waiting.code, guard)).toEqual({ ok: true });
  expect(listed).toEqual([waiting]);
});
