import { isDeepStrictEqual } from "node:util";
import {
  bytesToBase64url,
  deviceEnrollmentCode,
  enrollmentChallengeBytes,
  type ClientRecoveryRequest,
} from "../../../packages/openclaw-id-protocol/src/index.js";
import type { OpenClawIdAuthority } from "./authority.js";
import type { EnrollRelay } from "./ceremony-relay.js";
import type { ClientTrust } from "./client-trust.js";
import type { V2GatewaySigner } from "./live-authority-key.js";

type RelayedEnrollment = Awaited<ReturnType<EnrollRelay["listEnrollments"]>>[number];

function publishedAtRevision(trust: ClientTrust) {
  return Boolean(
    trust.delivery &&
    !trust.delivery.pending &&
    trust.delivery.accepted?.checkpoint.membershipRevision === trust.revision,
  );
}

function committedDevice(trust: ClientTrust, item: RelayedEnrollment) {
  return trust.subjects.some(
    ({ registration, devices }) =>
      registration.accountId === item.accountId &&
      devices.some(
        (device) => device.peerKey === item.peerKey && isDeepStrictEqual(device.keys, item.keys),
      ),
  );
}

type Enrollment = {
  id: string;
  connection: object;
  request: ClientRecoveryRequest;
  code?: string;
  completing?: boolean;
  result?: boolean;
};

export function createDeviceEnrollment(inputs: {
  relay?: EnrollRelay;
  account(connection: object, accountId: string): void;
  signer(): V2GatewaySigner | undefined;
  holder(): string | null;
  trust(): ClientTrust | undefined;
  recovery: Pick<OpenClawIdAuthority["clientRecovery"], "prepare" | "complete">;
  notify(): void;
}) {
  let open: Enrollment | undefined;
  function current(entry: Enrollment) {
    const trust = inputs.trust();
    return (
      entry === open &&
      !trust?.pendingReset &&
      trust?.binding.bindingDigest === entry.request.bindingDigest &&
      inputs.holder() !== null &&
      Date.now() < entry.request.expiresAtMs
    );
  }
  function pending() {
    const entry = open;
    if (!entry?.code || entry.completing || entry.result !== undefined || !current(entry)) {
      return null;
    }
    const { operationId, expiresAtMs } = entry.request;
    if (!inputs.trust()?.subjects.some((subject) => subject.pending?.operationId === operationId)) {
      return null;
    }
    return { operationId, expiresAtMs, role: "owner" as const, code: entry.code };
  }
  return {
    pending,
    async approve(
      operationId: string,
      code: string,
      assertCurrent: () => void,
      signal?: AbortSignal,
    ) {
      const entry = open;
      const candidate = pending();
      const holder = inputs.holder();
      if (
        !entry?.code ||
        !candidate ||
        !holder ||
        !inputs.relay ||
        candidate.operationId !== operationId ||
        !/^[a-zA-Z2-9]{4}-[a-zA-Z2-9]{4}$/.test(code) ||
        candidate.code !== code.toUpperCase()
      ) {
        return false;
      }
      entry.completing = true;
      try {
        const proof = await inputs.relay.readProof(
          entry.request.clawId,
          holder,
          entry.id,
          signal ?? AbortSignal.timeout(10000),
        );
        if (proof === null || !current(entry)) {
          return false;
        }
        entry.result = await inputs.recovery.complete(entry.connection, operationId, proof, {
          request: entry.request,
          assertCurrent() {
            assertCurrent();
            if (!current(entry)) {
              throw new Error("Device request expired");
            }
          },
        });
        return entry.result;
      } finally {
        entry.completing = false;
      }
    },
    async serve(signal: AbortSignal) {
      const { relay, recovery } = inputs;
      const holder = inputs.holder();
      const trust = inputs.trust();
      const signer = inputs.signer();
      if (!relay || !holder || !trust || trust.pendingReset || !signer) {
        return;
      }
      const { clawId } = trust.binding;
      const [item] = await relay.listEnrollments(clawId, holder, signal);
      if (!item || item.accountId !== trust.publicBinding?.accountId) {
        open = undefined;
        return;
      }
      const id = item.requestId;
      if ((!open || open.id !== id) && committedDevice(trust, item)) {
        const latest = inputs.trust();
        if (
          inputs.holder() === holder &&
          latest &&
          !latest.pendingReset &&
          latest.binding.bindingDigest === trust.binding.bindingDigest &&
          committedDevice(latest, item) &&
          publishedAtRevision(latest)
        ) {
          await relay.postResult(clawId, holder, id, { ok: true }, signal);
          open = undefined;
        }
        return;
      }
      if (!open || open.id !== id) {
        const connection = {};
        inputs.account(connection, item.accountId);
        const request = await recovery.prepare(connection, item.keys, item);
        if (!request) {
          return;
        }
        const signature = bytesToBase64url(await signer.sign(enrollmentChallengeBytes(request)));
        await relay.postChallenge(clawId, holder, id, request, signature, signal);
        const code =
          request.method === "approval" ? await deviceEnrollmentCode(request) : undefined;
        open = { id, connection, request, code };
      }
      const entry = open;
      if (!current(entry) || entry.completing) {
        return;
      }
      if (entry.result === undefined) {
        if (entry.request.method === "approval") {
          return;
        }
        const proof = await relay.readProof(clawId, holder, id, signal);
        if (proof === null || !current(entry)) {
          return;
        }
        entry.result = await recovery.complete(entry.connection, entry.request.operationId, proof);
        if (entry.result) {
          inputs.notify();
        }
      }
      const settled = inputs.trust();
      if (!current(entry) || !settled || (entry.result && !publishedAtRevision(settled))) {
        return;
      }
      await relay.postResult(clawId, holder, id, { ok: entry.result }, signal);
      open = undefined;
    },
  };
}
