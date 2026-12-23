import { setTimeout as sleep } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import {
  bytesToBase64url,
  deviceEnrollmentCode,
  enrollmentChallengeBytes,
  type ClientRecoveryRequest,
} from "../../../packages/openclaw-id-protocol/src/index.js";
import { notifyListeners, registerListener } from "../../shared/listeners.js";
import type { OpenClawIdAuthority } from "./authority.js";
import type { EnrollRelay } from "./ceremony-relay.js";
import { isEnrollmentApprover } from "./client-recovery.js";
import type { ClientTrust } from "./client-trust.js";
import type { V2GatewaySigner } from "./live-authority-key.js";
import type { MembershipActor } from "./live-membership.js";
import { MembershipApprovalExpired } from "./membership-approval.js";

function publishedAtRevision(trust: ClientTrust) {
  return Boolean(
    trust.delivery &&
    !trust.delivery.pending &&
    trust.delivery.accepted?.checkpoint.membershipRevision === trust.revision,
  );
}

type DeviceApproval =
  | { ok: true }
  | {
      ok: false;
      refused:
        | "no_matching_request"
        | "device_not_confirmed"
        | "approval_expired"
        | "not_committed";
    };

/** Owner approval may arrive before the new device confirms; poll on the relay's cadence. */
const PROOF_POLL_MS = 1_000;
const APPROVAL_WAIT_MS = 2 * 60_000;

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
  recovery: Pick<OpenClawIdAuthority["clientRecovery"], "prepare" | "complete" | "deny">;
  notify(): void;
}) {
  const listeners = new Set<() => void>();
  const open = new Map<string, Enrollment>();
  function current(entry: Enrollment) {
    const trust = inputs.trust();
    return (
      entry === open.get(entry.request.accountId) &&
      !trust?.pendingReset &&
      trust?.binding.bindingDigest === entry.request.bindingDigest &&
      inputs.holder() !== null &&
      Date.now() < entry.request.expiresAtMs
    );
  }
  function pending(accountId?: string, operation?: string) {
    const entry = [...open.values()].find(
      (e) =>
        isEnrollmentApprover(e.request, accountId) &&
        (!operation || e.request.operationId === operation) &&
        e.code &&
        !e.completing &&
        e.result === undefined &&
        current(e) &&
        inputs.trust()?.subjects.some((s) => s.pending?.operationId === e.request.operationId),
    );
    if (!entry?.code || entry.completing || entry.result !== undefined || !current(entry)) {
      return null;
    }
    const { operationId, expiresAtMs } = entry.request;
    if (!inputs.trust()?.subjects.some((subject) => subject.pending?.operationId === operationId)) {
      return null;
    }
    return {
      operationId,
      expiresAtMs,
      role: entry.request.role,
      accountId: entry.request.accountId,
      code: entry.code,
    };
  }
  return {
    pending,
    subscribe: (listener: () => void) => registerListener(listeners, listener),
    async deny(operationId: string, code: string, guard: () => void, accountId?: string) {
      const candidate = pending(accountId, operationId);
      const entry = candidate && open.get(candidate.accountId);
      if (!entry || entry.code !== code || !current(entry)) {
        return false;
      }
      entry.completing = true;
      try {
        const denied = await inputs.recovery.deny(entry.request, () => {
          guard();
          if (!current(entry)) {
            throw new Error("Device request expired");
          }
        });
        if (denied) {
          entry.result = false;
        }
        return denied;
      } finally {
        entry.completing = false;
      }
    },
    async approve(
      operationId: string,
      code: string,
      assertCurrent: () => void,
      signal?: AbortSignal,
      actor: MembershipActor = { kind: "owner" },
    ): Promise<DeviceApproval> {
      const member = actor.kind === "member" ? actor : undefined;
      const candidate = pending(member?.accountId, operationId);
      const entry = candidate && open.get(candidate.accountId);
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
        return { ok: false, refused: "no_matching_request" };
      }
      const relay = inputs.relay;
      const approvalExpiresAtMs = Date.now() + APPROVAL_WAIT_MS;
      const assertApproval = () => {
        if (Date.now() >= approvalExpiresAtMs) {
          throw new MembershipApprovalExpired();
        }
        assertCurrent();
      };
      const readProof = async () => {
        const deadline = AbortSignal.timeout(Math.max(1, approvalExpiresAtMs - Date.now()));
        try {
          return await relay.readProof(
            entry.request.clawId,
            holder,
            entry.id,
            AbortSignal.any([signal ?? AbortSignal.timeout(10000), deadline]),
            operationId,
          );
        } catch (error) {
          signal?.throwIfAborted();
          if (deadline.aborted) {
            throw new MembershipApprovalExpired();
          }
          assertApproval();
          throw error;
        }
      };
      entry.completing = true;
      try {
        assertApproval();
        let proof = await readProof();
        while (proof === null && current(entry)) {
          await sleep(PROOF_POLL_MS, undefined, signal ? { signal } : undefined);
          assertApproval();
          proof = await readProof();
        }
        if (proof === null || !current(entry)) {
          return { ok: false, refused: "device_not_confirmed" };
        }
        assertApproval();
        entry.result = await inputs.recovery.complete(entry.connection, operationId, proof, {
          request: entry.request,
          ...(entry.request.role === "member"
            ? { memberAccountId: entry.request.accountId, approvedBy: member?.peerKey ?? "owner" }
            : { approvedBy: actor.peerKey ?? "owner" }),
          assertCurrent() {
            assertApproval();
            if (!current(entry)) {
              throw new Error("Device request expired");
            }
          },
        });
        return entry.result ? { ok: true } : { ok: false, refused: "not_committed" };
      } catch (error) {
        if (error instanceof MembershipApprovalExpired) {
          return {
            ok: false,
            refused: current(entry) ? "approval_expired" : "device_not_confirmed",
          };
        }
        throw error;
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
      const items = await relay.listEnrollments(clawId, holder, signal);
      const assertHolder = () => {
        signal.throwIfAborted();
        if (
          inputs.holder() !== holder ||
          inputs.trust()?.binding.bindingDigest !== trust.binding.bindingDigest
        ) {
          throw new Error("Enrollment registration changed");
        }
      };
      assertHolder();
      for (const [account, entry] of open) {
        if (
          !items.some((i) => i.accountId === account && i.requestId === entry.id) ||
          !current(entry)
        ) {
          open.delete(account);
        }
      }
      for (const { pending: request } of trust.subjects) {
        if (
          request?.method === "approval" &&
          request.expiresAtMs > Date.now() &&
          !items.some((item) => item.accountId === request.accountId)
        ) {
          await recovery.deny(request, assertHolder);
        }
      }
      for (const item of items) {
        assertHolder();
        const latest = inputs.trust();
        if (!latest || latest.pendingReset) {
          return;
        }
        const entry = open.get(item.accountId);
        if (entry?.completing) {
          continue;
        }
        const subject = latest.subjects.find((s) => s.registration.accountId === item.accountId);
        const operationId = item.operationId ?? entry?.request.operationId;
        const committed =
          subject?.devices.some(
            (device) =>
              (!operationId || device.operationId === operationId) &&
              device.peerKey === item.peerKey &&
              isDeepStrictEqual(device.keys, item.keys),
          ) ?? false;
        if (committed && !publishedAtRevision(latest)) {
          continue;
        }
        if (committed || (operationId && subject?.pending?.operationId !== operationId)) {
          await relay.postResult(clawId, holder, item.requestId, { ok: committed }, signal);
          open.delete(item.accountId);
          continue;
        }
        if (subject) {
          await serveOne(item);
        }
      }
      async function serveOne(item: (typeof items)[number]) {
        if (!relay || !holder || !signer) {
          return;
        }
        let entry = open.get(item.accountId);
        const id = item.requestId;
        if (!entry || entry.id !== id) {
          const connection = {};
          inputs.account(connection, item.accountId);
          const request = item.operationId
            ? inputs.trust()?.subjects.find((s) => s.registration.accountId === item.accountId)
                ?.pending
            : await recovery.prepare(connection, item.keys, item);
          if (
            !request ||
            request.accountId !== item.accountId ||
            request.method !== item.method ||
            request.peerKey !== item.peerKey ||
            request.keys.ed25519 !== item.keys.ed25519 ||
            request.keys.mlDsa87 !== item.keys.mlDsa87 ||
            (item.operationId && request.operationId !== item.operationId)
          ) {
            return;
          }
          if (!item.operationId) {
            const signature = bytesToBase64url(
              await signer.sign(enrollmentChallengeBytes(request)),
            );
            await relay.postChallenge(clawId, holder, id, request, signature, signal);
          }
          const code =
            request.method === "approval" ? await deviceEnrollmentCode(request) : undefined;
          entry = { id, connection, request, code };
          open.set(item.accountId, entry);
          if (code && current(entry)) {
            notifyListeners(listeners, undefined);
          }
        }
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
          entry.result = await recovery.complete(
            entry.connection,
            entry.request.operationId,
            proof,
          );
          if (entry.result) {
            inputs.notify();
          }
        }
        const settled = inputs.trust();
        if (!current(entry) || !settled || (entry.result && !publishedAtRevision(settled))) {
          return;
        }
        await relay.postResult(clawId, holder, id, { ok: entry.result }, signal);
        open.delete(item.accountId);
      }
    },
  };
}
