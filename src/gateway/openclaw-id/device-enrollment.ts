import { setTimeout as sleep } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import {
  bytesToBase64url,
  deviceEnrollmentCode,
  enrollmentChallengeBytes,
  type ClientRecoveryRequest,
} from "../../../packages/openclaw-id-protocol/src/index.js";
import { resolveTimeoutMs } from "../../config/timeout-defaults.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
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

const log = createSubsystemLogger("gateway/openclaw-id");

type Enrollment = {
  id: string;
  connection: object;
  request: ClientRecoveryRequest;
  code?: string;
  completing?: boolean;
  result?: boolean;
  refusal?: string;
};

export function createDeviceEnrollment(inputs: {
  relay?: EnrollRelay;
  account(connection: object, accountId: string): void;
  signer(): V2GatewaySigner | undefined;
  holder(): string | null;
  trust(): ClientTrust | undefined;
  recovery: Pick<OpenClawIdAuthority["clientRecovery"], "decide" | "complete" | "deny">;
  notify(): void;
}) {
  const listeners = new Set<() => void>();
  const open = new Map<string, Enrollment>();
  /** The causes already logged for each request, which Discovery lists again every second. */
  const logged = new Map<string, Set<string>>();
  function note(requestId: string, cause: string, error?: unknown) {
    const causes = logged.get(requestId) ?? new Set();
    if (!causes.has(cause)) {
      logged.set(requestId, causes.add(cause));
      log.warn(
        `openclaw-id: ${cause}${error === undefined ? "" : `: ${formatErrorMessage(error)}`}`,
      );
    }
  }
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
          entry.refusal = "denied";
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
      approvalExpiresAtMs = Date.now() +
        Math.min(APPROVAL_WAIT_MS, resolveTimeoutMs("gateway.approval-wait", APPROVAL_WAIT_MS)),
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
            AbortSignal.any([
              signal ?? AbortSignal.timeout(resolveTimeoutMs("gateway.device-enrollment", 10000)),
              deadline,
            ]),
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
        if (!entry.result) {
          entry.refusal = "not_committed";
        }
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
        // Hidden while this approval ran, so whoever may decide it has to hear that it waits again.
        if (pending(member?.accountId, operationId)) {
          notifyListeners(listeners, undefined);
        }
      }
    },
    async serve(signal: AbortSignal) {
      const { relay, recovery } = inputs;
      const holder = inputs.holder();
      const trust = inputs.trust();
      const signer = inputs.signer();
      if (!relay || !holder || !trust) {
        return;
      }
      const { clawId } = trust.binding;
      const items = await relay.listEnrollments(clawId, holder, signal);
      for (const id of logged.keys()) {
        if (!items.some((item) => item.requestId === id)) {
          logged.delete(id);
        }
      }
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
      if (trust.pendingReset || !signer) {
        for (const item of items) {
          notReady(item);
        }
        return;
      }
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
        try {
          await serveItem(item);
        } catch (error) {
          assertHolder();
          note(item.requestId, "a browser setup request failed and will be tried again", error);
        }
      }
      async function refuse(
        { requestId, accountId, operationId }: (typeof items)[number],
        reason: string,
      ) {
        if (!relay || !holder) {
          return;
        }
        // Mac clients accept only a plain refusal once a request has been challenged.
        const challenged = operationId !== undefined || open.get(accountId)?.id === requestId;
        try {
          await relay.postResult(
            clawId,
            holder,
            requestId,
            challenged ? { ok: false } : { ok: false, reason },
            signal,
          );
        } catch (error) {
          // Sent again on the next poll. Discovery takes no refusal for a challenged kit without proof.
          assertHolder();
          note(requestId, `could not deliver a browser setup refusal (${reason})`, error);
          return;
        }
        note(requestId, `refused a browser setup request: ${reason}`);
        open.delete(accountId);
      }
      /** The request stays open for the next poll. How long to wait is the client's choice. */
      function notReady({ requestId }: (typeof items)[number]) {
        note(requestId, "a browser setup request is waiting until this Gateway is ready");
      }
      async function serveItem(item: (typeof items)[number]): Promise<void> {
        if (!relay || !holder) {
          return;
        }
        const latest = inputs.trust();
        if (!latest || latest.pendingReset) {
          notReady(item);
          return;
        }
        const entry = open.get(item.accountId);
        if (entry?.completing) {
          return;
        }
        const subject = latest.subjects.find((s) => s.registration.accountId === item.accountId);
        const operationId = item.operationId ?? entry?.request.operationId;
        // Without an operation this is a new request, even if the browser is already enrolled.
        const committed =
          subject?.devices.some(
            (device) =>
              device.operationId === operationId &&
              device.peerKey === item.peerKey &&
              isDeepStrictEqual(device.keys, item.keys),
          ) ?? false;
        if (committed && !publishedAtRevision(latest)) {
          return;
        }
        if (committed) {
          try {
            await relay.postResult(clawId, holder, item.requestId, { ok: true }, signal);
            open.delete(item.accountId);
          } catch (error) {
            // The device is enrolled, so this answer is sent again on the next poll, never a refusal.
            assertHolder();
            note(item.requestId, "could not confirm a browser setup", error);
          }
          return;
        }
        if (operationId && subject?.pending?.operationId !== operationId) {
          await refuse(item, entry?.refusal ?? "request_changed");
          return;
        }
        await serveOne(item);
      }
      async function serveOne(item: (typeof items)[number]): Promise<void> {
        if (!relay || !holder || !signer) {
          return;
        }
        let entry = open.get(item.accountId);
        const id = item.requestId;
        if (!entry || entry.id !== id) {
          const connection = {};
          inputs.account(connection, item.accountId);
          let request: ClientRecoveryRequest | null | undefined;
          if (item.operationId) {
            request = inputs
              .trust()
              ?.subjects.find((s) => s.registration.accountId === item.accountId)?.pending;
          } else {
            const decided = await recovery.decide(connection, item.keys, item);
            if ("refusal" in decided) {
              const { refusal } = decided;
              if (refusal) {
                await refuse(item, refusal);
              } else {
                notReady(item);
              }
              return;
            }
            request = decided.request;
          }
          if (
            !request ||
            request.accountId !== item.accountId ||
            request.method !== item.method ||
            request.peerKey !== item.peerKey ||
            request.keys.ed25519 !== item.keys.ed25519 ||
            request.keys.mlDsa87 !== item.keys.mlDsa87 ||
            (item.operationId && request.operationId !== item.operationId)
          ) {
            await refuse(item, "request_changed");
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
          } else {
            entry.refusal = "not_committed";
          }
        }
        const settled = inputs.trust();
        if (!current(entry) || !settled || (entry.result && !publishedAtRevision(settled))) {
          return;
        }
        if (!entry.result) {
          await refuse(item, entry.refusal ?? "not_committed");
          return;
        }
        await relay.postResult(clawId, holder, id, { ok: true }, signal);
        open.delete(item.accountId);
      }
    },
  };
}
