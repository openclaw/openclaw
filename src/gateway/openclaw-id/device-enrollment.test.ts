import { expect, it, vi } from "vitest";
import {
  bytesToBase64url,
  formatIrohEndpointKey,
  randomBytes,
  type ClawBinding,
} from "../../../packages/openclaw-id-protocol/src/index.js";
import type { EnrollRelay } from "./ceremony-relay.js";
import type { ClientTrust, DeliveryHead } from "./client-trust.js";
import { createDeviceEnrollment } from "./device-enrollment.js";

const binary = (length = 32) => bytesToBase64url(randomBytes(length));
const signal = new AbortController().signal;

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
    recovery: { prepare, complete: async () => false, deny: async () => false },
    notify() {},
  });
  return { enrollment, trust, state, relay, postResult, prepare, head, item };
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
