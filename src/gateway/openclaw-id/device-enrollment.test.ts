import { afterEach, expect, it, vi } from "vitest";
import {
  bytesToBase64url,
  formatIrohEndpointKey,
  randomBytes,
  type ClawBinding,
} from "../../../packages/openclaw-id-protocol/src/index.js";
import type { OpenClawIdAuthority } from "./authority.js";
import type { EnrollRelay } from "./ceremony-relay.js";
import { prepareClientRecovery } from "./client-recovery.js";
import type { ClientTrust, DeliveryHead } from "./client-trust.js";
import { createDeviceEnrollment } from "./device-enrollment.js";

const { warn } = vi.hoisted(() => ({ warn: vi.fn() }));
vi.mock("../../logging/subsystem.js", async (original) => ({
  ...(await original<typeof import("../../logging/subsystem.js")>()),
  createSubsystemLogger: () => ({ warn }),
}));

type Recovery = OpenClawIdAuthority["clientRecovery"];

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
    operationId: "committed-before-restart" as string | undefined,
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
  const decide = vi.fn<Recovery["decide"]>(async () => ({ refusal: null }));
  /** Lists the same browser's request as new: not challenged, and its device not enrolled. */
  const ask = () => {
    item.operationId = undefined;
    trust.subjects[0]!.devices = [];
  };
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
    recovery: { decide, complete: async () => false, deny: async () => false },
    notify() {},
  });
  return { enrollment, trust, state, relay, postResult, decide, ask, head, item };
}

it("delivers completion for a device committed before a restart once publication settles", async () => {
  const { enrollment, trust, postResult, decide, head, item } = restartedAfterCommit();
  await enrollment.serve(signal);
  expect(postResult).not.toHaveBeenCalled();
  expect(decide).not.toHaveBeenCalled();
  trust.delivery = { accepted: head(2), pending: null };
  await enrollment.serve(signal);
  expect(postResult).toHaveBeenCalledExactlyOnceWith(
    "claw",
    "holder",
    item.requestId,
    { ok: true },
    signal,
  );
  expect(decide).not.toHaveBeenCalled();
});

it("prepares a fresh ceremony when the relayed keys are not yet enrolled", async () => {
  const { enrollment, postResult, decide, ask } = restartedAfterCommit();
  ask();
  await enrollment.serve(signal);
  expect(decide).toHaveBeenCalledOnce();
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
  const { enrollment, relay, postResult, decide, ask, item } = restartedAfterCommit();
  ask();
  decide
    .mockResolvedValueOnce({ refusal: "not_available" })
    .mockResolvedValueOnce({ refusal: "device_limit" });
  const stranger = { ...item, requestId: "stranger", accountId: "stranger" };
  relay.listEnrollments = async () => [stranger, item];
  await enrollment.serve(signal);
  expect(answers(postResult)).toEqual([
    ["stranger", { ok: false, reason: "not_available" }],
    [item.requestId, { ok: false, reason: "device_limit" }],
  ]);
});

it("keeps a request open through a passing problem, however long it lasts", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  warn.mockClear();
  const { enrollment, postResult, decide, ask } = restartedAfterCommit();
  ask();
  decide.mockRejectedValueOnce(new Error("busy"));
  for (let i = 0; i < 4; i++) {
    await enrollment.serve(signal);
    vi.setSystemTime(Date.now() + 40_000);
  }
  expect(decide).toHaveBeenCalledTimes(4);
  expect(postResult).not.toHaveBeenCalled();
  expect(warn.mock.calls.flat()).toEqual([
    "openclaw-id: a browser setup request failed and will be tried again: busy",
    "openclaw-id: a browser setup request is waiting until this Gateway is ready",
  ]);
});

it("never refuses an enrolled device because its result could not be delivered", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const { enrollment, trust, postResult, head, item } = restartedAfterCommit();
  trust.delivery = { accepted: head(2), pending: null };
  postResult.mockRejectedValue(new Error("offline"));
  await enrollment.serve(signal);
  vi.setSystemTime(Date.now() + 60_000);
  await enrollment.serve(signal);
  postResult.mockResolvedValue();
  await enrollment.serve(signal);
  expect(answers(postResult)).toEqual(
    Array.from({ length: 3 }, () => [item.requestId, { ok: true }]),
  );
  await expect(postResult.mock.results.at(-1)!.value).resolves.toBeUndefined();
});

it("keeps a request open during a reset", async () => {
  warn.mockClear();
  const { enrollment, trust, postResult, ask } = restartedAfterCommit();
  ask();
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
  await enrollment.serve(signal);
  expect(postResult).not.toHaveBeenCalled();
  expect(warn.mock.calls.flat()).toEqual([
    "openclaw-id: a browser setup request is waiting until this Gateway is ready",
  ]);
});

it("logs each cause once however often Discovery lists the request", async () => {
  warn.mockClear();
  const { enrollment, decide, ask } = restartedAfterCommit();
  ask();
  let attempt = 0;
  decide.mockImplementation(async () => {
    throw new Error(`busy ${++attempt}`);
  });
  await enrollment.serve(signal);
  await enrollment.serve(signal);
  expect(attempt).toBe(2);
  expect(warn.mock.calls.flat()).toEqual([
    "openclaw-id: a browser setup request failed and will be tried again: busy 1",
  ]);
});

it("refuses a new request from a browser that is already enrolled", async () => {
  const { enrollment, trust, postResult, decide, head, item } = restartedAfterCommit();
  trust.delivery = { accepted: head(2), pending: null };
  item.operationId = undefined;
  decide.mockResolvedValue({ refusal: "already_set_up" });
  await enrollment.serve(signal);
  expect(answers(postResult)).toEqual([[item.requestId, { ok: false, reason: "already_set_up" }]]);
});

it("sends only a plain refusal once a request has been challenged", async () => {
  const { enrollment, postResult, item } = restartedAfterCommit();
  item.operationId = "replaced";
  await enrollment.serve(signal);
  expect(answers(postResult)).toEqual([[item.requestId, { ok: false }]]);
});

it("logs a refusal only once Discovery has it", async () => {
  warn.mockClear();
  const { enrollment, postResult, decide, ask } = restartedAfterCommit();
  ask();
  decide.mockResolvedValue({ refusal: "device_limit" });
  postResult.mockRejectedValueOnce(new Error("Discovery enrollment result failed: 503"));
  await enrollment.serve(signal);
  await enrollment.serve(signal);
  expect(postResult).toHaveBeenCalledTimes(2);
  expect(warn.mock.calls.flat()).toEqual([
    "openclaw-id: could not deliver a browser setup refusal (device_limit): Discovery enrollment result failed: 503",
    "openclaw-id: refused a browser setup request: device_limit",
  ]);
});

it("never refuses a challenge whose reply was lost", async () => {
  const { enrollment, trust, relay, postResult, decide, ask, item } = restartedAfterCommit();
  ask();
  const { registration } = trust.subjects[0]!;
  const request = prepareClientRecovery(
    {
      binding: trust.binding,
      authenticatedAccountId: "owner",
      registration,
      liveGrant: {
        accountId: "owner",
        role: "owner",
        grantId: registration.grantId,
        scopeDigest: binary(),
      },
      predecessorRevision: trust.revision,
      predecessorDigest: trust.digest,
    },
    item.keys,
    item,
  )!;
  decide.mockResolvedValue({ request });
  relay.postChallenge = async () => {
    trust.subjects[0]!.pending = request;
    item.operationId = request.operationId;
    throw new Error("reply lost");
  };
  const readProof = vi.spyOn(relay, "readProof").mockResolvedValue(null);
  await enrollment.serve(signal);
  await enrollment.serve(signal);
  expect(postResult).not.toHaveBeenCalled();
  expect(readProof).toHaveBeenCalledOnce();
});

it("keeps a request open when its account is unknown and the Gateway isn't ready", async () => {
  const { enrollment, trust, postResult, decide, ask } = restartedAfterCommit();
  ask();
  trust.subjects = [];
  await enrollment.serve(signal);
  expect(decide).toHaveBeenCalledOnce();
  expect(postResult).not.toHaveBeenCalled();
});
