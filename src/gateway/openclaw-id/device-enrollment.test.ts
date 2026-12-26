import { afterEach, expect, it, vi } from "vitest";
import {
  bytesToBase64url,
  formatIrohEndpointKey,
  randomBytes,
  type ClawBinding,
} from "../../../packages/openclaw-id-protocol/src/index.js";
import type { EnrollRelay } from "./ceremony-relay.js";
import type { EnrollmentRefusal } from "./client-recovery-operations.js";
import type { ClientTrust, DeliveryHead } from "./client-trust.js";
import { createDeviceEnrollment } from "./device-enrollment.js";

const { warn } = vi.hoisted(() => ({ warn: vi.fn() }));
vi.mock("../../logging/subsystem.js", async (original) => ({
  ...(await original<typeof import("../../logging/subsystem.js")>()),
  createSubsystemLogger: () => ({ warn }),
}));

const binary = (length = 32) => bytesToBase64url(randomBytes(length));
const signal = new AbortController().signal;

afterEach(() => vi.useRealTimers());

function restartedAfterCommit() {
  const binding = { clawId: "claw", generation: "g1", bindingDigest: binary(), rootPin: binary() };
  const publicBinding: ClawBinding = {
    v: 2,
    kind: "claw-binding",
    profile: "ML-DSA-87",
    accountId: "owner",
    clawId: binding.clawId,
    generation: binding.generation,
    role: "owner",
    rootPin: binding.rootPin,
    ownerKey: binary(),
    gatewayKey: binary(),
    hostname: "claw.example.test",
    revision: 1,
    keyRevision: 0,
    predecessorDigest: null,
    grantDigest: binary(),
  };
  const item = {
    requestId: "relay-request",
    accountId: "owner",
    method: "kit" as const,
    peerKey: formatIrohEndpointKey(randomBytes(32)),
    keys: { ed25519: binary(), mlDsa87: binary(2592) },
  };
  const head = (membershipRevision: number): DeliveryHead => ({
    checkpoint: {
      bindingDigest: binding.bindingDigest,
      membershipRevision,
      grantDigest: binary(),
      issuedAtMs: Date.now(),
      publicationDigest: binary(),
      projectionDigest: binary(),
    },
    route: { bindingDigest: binding.bindingDigest, revision: 1, routeDigest: binary() },
    serverKey: formatIrohEndpointKey(randomBytes(32)),
  });
  const trust: ClientTrust = {
    binding,
    publicBinding,
    revision: 2,
    digest: binary(),
    notices: [],
    delivery: { accepted: head(1), pending: { target: head(2), evidence: { route: binary() } } },
    subjects: [
      {
        registration: {
          ...binding,
          accountId: "owner",
          role: "owner",
          grantId: "owner-grant",
          recoveryKey: binary(2592),
        },
        devices: [
          {
            keys: item.keys,
            peerKey: item.peerKey,
            scopeDigest: binary(),
            operationId: "committed-before-restart",
            enrolledAtMs: Date.now(),
          },
        ],
        pending: null,
      },
    ],
  };
  const postResult = vi.fn<EnrollRelay["postResult"]>(async () => {});
  const relay: EnrollRelay = {
    listEnrollments: async () => [item],
    postChallenge: async () => {
      throw new Error("a committed device needs no new challenge");
    },
    readProof: async () => {
      throw new Error("a committed device needs no new proof");
    },
    postResult,
  };
  const prepare = vi.fn(async () => null);
  const refusal = vi.fn<() => EnrollmentRefusal | null>(() => null);
  const state = { trust };
  const enrollment = createDeviceEnrollment({
    relay,
    account() {},
    signer: () => ({
      gatewayKey: binary(2592),
      gatewayKeyId: binary(),
      sign: async () => randomBytes(4627),
    }),
    holder: () => "holder",
    trust: () => state.trust,
    recovery: { prepare, refusal, complete: async () => false, deny: async () => false },
    notify() {},
  });
  return { enrollment, trust, state, relay, postResult, prepare, refusal, head, item };
}

it("delivers completion for a device committed before a restart once publication settles", async () => {
  const { enrollment, trust, postResult, prepare, head, item } = restartedAfterCommit();
  await enrollment.serve(signal);
  expect(postResult).not.toHaveBeenCalled();
  expect(prepare).not.toHaveBeenCalled();
  trust.delivery = { accepted: head(2), pending: null };
  await enrollment.serve(signal);
  expect(postResult).toHaveBeenCalledExactlyOnceWith(
    "claw",
    "holder",
    item.requestId,
    { ok: true },
    signal,
  );
  expect(prepare).not.toHaveBeenCalled();
});

it("prepares a fresh ceremony when the relayed keys are not yet enrolled", async () => {
  const { enrollment, trust, postResult, prepare } = restartedAfterCommit();
  trust.subjects[0]!.devices = [];
  await enrollment.serve(signal);
  expect(prepare).toHaveBeenCalledOnce();
  expect(postResult).not.toHaveBeenCalled();
});

it("does not report completion when a reset retires the device during the relay read", async () => {
  const { enrollment, trust, state, relay, postResult, head, item } = restartedAfterCommit();
  trust.delivery = { accepted: head(2), pending: null };
  const retired: ClientTrust = {
    ...trust,
    revision: 1,
    subjects: [{ ...trust.subjects[0]!, devices: [] }],
    pendingReset: {
      operationId: "reset",
      predecessor: trust.binding,
      predecessorRevision: trust.revision,
      predecessorDigest: trust.digest,
      lineage: { v: 2, clawId: trust.binding.clawId, generation: trust.binding.generation },
      storeKey: "store",
    },
  };
  relay.listEnrollments = async () => {
    state.trust = retired;
    return [item];
  };
  await enrollment.serve(signal);
  expect(postResult).not.toHaveBeenCalled();
});

const answers = (postResult: { mock: { calls: unknown[][] } }) =>
  postResult.mock.calls.map((call) => call.slice(2, 4));

it("answers a setup request it cannot start with the reason, and still serves the next one", async () => {
  const { enrollment, trust, relay, postResult, refusal, item } = restartedAfterCommit();
  trust.subjects[0]!.devices = [];
  refusal.mockReturnValue("device_limit");
  const stranger = { ...item, requestId: "stranger", accountId: "stranger" };
  relay.listEnrollments = async () => [stranger, item];
  await enrollment.serve(signal);
  expect(answers(postResult)).toEqual([
    ["stranger", { ok: false, reason: "not_available" }],
    [item.requestId, { ok: false, reason: "device_limit" }],
  ]);
});

it("refuses a passing cause only after it has lasted, and starts again once it has passed", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const { enrollment, trust, relay, postResult, prepare } = restartedAfterCommit();
  trust.subjects[0]!.devices = [];
  const later = async (ms: number) => {
    vi.setSystemTime(Date.now() + ms);
    await enrollment.serve(signal);
  };
  await enrollment.serve(signal);
  await later(44_000);
  expect(postResult).not.toHaveBeenCalled();
  prepare.mockRejectedValueOnce(new Error("busy"));
  await later(2_000);
  expect(answers(postResult)).toEqual([
    ["relay-request", { ok: false, reason: "gateway_not_ready" }],
  ]);
  postResult.mockClear();
  const list = relay.listEnrollments;
  relay.listEnrollments = async () => [];
  await enrollment.serve(signal);
  relay.listEnrollments = list;
  await later(60_000);
  expect(postResult).not.toHaveBeenCalled();
});

it("never refuses an enrolled device because its result could not be delivered", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const { enrollment, trust, postResult, head } = restartedAfterCommit();
  trust.delivery = { accepted: head(2), pending: null };
  postResult.mockRejectedValue(new Error("offline"));
  await enrollment.serve(signal);
  vi.setSystemTime(Date.now() + 60_000);
  await enrollment.serve(signal);
  postResult.mockResolvedValue();
  await enrollment.serve(signal);
  expect(answers(postResult).every(([, result]) => (result as { ok: boolean }).ok)).toBe(true);
});

it("answers during a reset that does not finish", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const { enrollment, trust, postResult } = restartedAfterCommit();
  const { binding, revision, digest } = trust;
  trust.pendingReset = {
    operationId: "reset",
    predecessor: binding,
    predecessorRevision: revision,
    predecessorDigest: digest,
    lineage: { v: 2, clawId: binding.clawId, generation: binding.generation },
    storeKey: "store",
  };
  await enrollment.serve(signal);
  expect(postResult).not.toHaveBeenCalled();
  vi.setSystemTime(Date.now() + 45_000);
  await enrollment.serve(signal);
  expect(answers(postResult)).toEqual([
    ["relay-request", { ok: false, reason: "gateway_not_ready" }],
  ]);
});

it("logs each cause once however often Discovery lists the request", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  warn.mockClear();
  const { enrollment, trust, postResult, prepare } = restartedAfterCommit();
  trust.subjects[0]!.devices = [];
  let attempt = 0;
  prepare.mockImplementation(async () => {
    throw new Error(`busy ${++attempt}`);
  });
  postResult.mockRejectedValue(new Error("offline"));
  for (const ms of [0, 45_000, 1_000, 1_000]) {
    vi.setSystemTime(Date.now() + ms);
    await enrollment.serve(signal);
  }
  expect(warn.mock.calls.flat()).toEqual([
    "openclaw-id: a browser setup request failed: Error: busy 1",
    "openclaw-id: refused a browser setup request: gateway_not_ready",
  ]);
});
