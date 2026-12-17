import {
  bytesToBase64url,
  deviceEnrollmentCode,
  enrollmentChallengeBytes,
  nativeMlDsa87,
  verifyDeviceEnrollment,
  type ClientRecoveryRequest,
} from "../../../packages/openclaw-id-protocol/src/index.js";
import type { OpenClawIdAuthority } from "./authority.js";
import type { EnrollRelay } from "./ceremony-relay.js";
import type { ClientTrust } from "./client-recovery-operations.js";
import type { V2GatewaySigner } from "./live-authority-key.js";

type Enrollment = {
  id: string;
  connection: object;
  request: ClientRecoveryRequest;
  approval?: { code: string; proof: unknown };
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
    if (!entry?.approval || entry.completing || entry.result !== undefined || !current(entry)) {
      return null;
    }
    const { operationId, expiresAtMs } = entry.request;
    if (!inputs.trust()?.subjects.some((subject) => subject.pending?.operationId === operationId)) {
      return null;
    }
    return { operationId, expiresAtMs, role: "owner" as const, code: entry.approval.code };
  }
  return {
    pending,
    async approve(operationId: string, code: string, assertCurrent: () => void) {
      const entry = open;
      const candidate = pending();
      if (
        !entry?.approval ||
        !candidate ||
        candidate.operationId !== operationId ||
        candidate.code !== code
      ) {
        return false;
      }
      entry.completing = true;
      try {
        entry.result = await inputs.recovery.complete(
          entry.connection,
          operationId,
          entry.approval.proof,
          {
            request: entry.request,
            assertCurrent() {
              assertCurrent();
              if (!current(entry)) {
                throw new Error("Device request expired");
              }
            },
          },
        );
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
      if (!open || open.id !== id) {
        const connection = {};
        inputs.account(connection, item.accountId);
        const request = await recovery.prepare(connection, item.keys, item);
        if (!request) {
          return;
        }
        const signature = bytesToBase64url(await signer.sign(enrollmentChallengeBytes(request)));
        await relay.postChallenge(clawId, holder, id, request, signature, signal);
        open = { id, connection, request };
      }
      const entry = open;
      if (!current(entry) || entry.completing) {
        return;
      }
      if (entry.result === undefined) {
        if (entry.approval) {
          return;
        }
        const proof = await relay.readProof(clawId, holder, id, signal);
        if (proof === null || !current(entry)) {
          return;
        }
        const { request } = entry;
        if (request.method === "approval") {
          if (
            request.role === "owner" &&
            (await verifyDeviceEnrollment(request, proof, nativeMlDsa87))
          ) {
            entry.approval = { proof, code: await deviceEnrollmentCode(request) };
            return;
          }
          entry.result = false;
        } else {
          entry.result = await recovery.complete(entry.connection, request.operationId, proof);
          if (entry.result) {
            inputs.notify();
          }
        }
      }
      const settled = inputs.trust();
      if (
        !current(entry) ||
        !settled ||
        (entry.result &&
          (settled.delivery?.pending ||
            settled.delivery?.accepted?.checkpoint.membershipRevision !== settled.revision))
      ) {
        return;
      }
      await relay.postResult(clawId, holder, id, { ok: entry.result }, signal);
      open = undefined;
    },
  };
}
