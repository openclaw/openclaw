import { isDeepStrictEqual as equal } from "node:util";
import { z } from "zod";
import {
  canonicalize,
  utf8,
  nativeMlDsa87,
  verifyBrowserDeviceProof,
  type JsonValue,
} from "../../../packages/openclaw-id-protocol/src/index.js";
import { isEnrollmentApprover } from "./client-recovery.js";
import type { ClientTrust } from "./client-trust.js";
import type { MembershipActor } from "./live-membership.js";

const prepare = z.strictObject({
  action: z.literal("prepare"),
  method: z.enum(["openclawId.membership", "openclawId.enrollment.approve"]),
  params: z.record(z.string(), z.json()),
});
const proof = z.strictObject({
  operationId: z.string().uuid(),
  device: z.strictObject({ ed25519: z.string().length(86), mlDsa87: z.string().length(6170) }),
});
export class MembershipApprovalExpired extends Error {
  constructor() {
    super("Your approval expired. Review and sign it again.");
  }
}
function requireApproval(ok: unknown): asserts ok {
  if (!ok) {
    throw new Error("Review and sign the current membership change on this device.");
  }
}
function plan(trust: ClientTrust, actor: MembershipActor, input: unknown) {
  const { method, params } = prepare.parse(input);
  const { clawId, generation, bindingDigest } = trust.binding;
  const subject = trust.subjects.find((s) => s.devices.some((d) => d.peerKey === actor.peerKey));
  const device = subject?.devices.find((d) => d.peerKey === actor.peerKey);
  requireApproval(
    device &&
      subject &&
      subject.registration.role === actor.kind &&
      (actor.kind === "owner" || subject.registration.accountId === actor.accountId),
  );
  const { role, accountId, grantId } = subject.registration;
  let target: JsonValue = null;
  if (method === "openclawId.enrollment.approve") {
    const request = trust.subjects.find(
      (s) => s.pending?.operationId === params.operationId,
    )?.pending;
    requireApproval(
      request &&
        isEnrollmentApprover(request, actor.kind === "member" ? accountId : undefined) &&
        request.expiresAtMs > Date.now() &&
        typeof params.code === "string",
    );
    target = { request, code: params.code };
  } else {
    requireApproval(
      params.digest === trust.digest &&
        params.revision === trust.revision &&
        typeof params.action === "string" &&
        (actor.kind === "owner" ||
          params.action === "removeDevice" ||
          params.action === "setRecoveryKey"),
    );
    if (params.action === "approve") {
      const invite = trust.invites?.find((i) => i.inviteId === params.inviteId);
      requireApproval(
        invite?.pending && invite.pending.code === params.code && invite.expiresAtMs > Date.now(),
      );
      target = {
        request: invite.pending.request,
        code: invite.pending.code,
        role: invite.kind === "member" ? invite.role : null,
      };
    }
  }
  const statement = {
    v: 2,
    kind: "membership-mutation",
    clawId,
    generation,
    bindingDigest,
    role,
    accountId,
    grantId,
    peerKey: device.peerKey,
    revision: trust.revision,
    digest: trust.digest,
    operationId: crypto.randomUUID(),
    expiresAtMs: Date.now() + 120000,
    method,
    params,
    target,
  };
  return { statement, device, trust };
}
export function createMembershipApprovals(read: () => ClientTrust | undefined) {
  const pending = new Map<string, ReturnType<typeof plan>>();
  return {
    prepare(actor: MembershipActor, input: unknown) {
      const trust = read();
      requireApproval(trust && !trust.pendingReset && actor.peerKey);
      const item = plan(trust, actor, input);
      for (const [peer, entry] of pending) {
        if (entry.statement.expiresAtMs <= Date.now() || entry.trust.digest !== trust.digest) {
          pending.delete(peer);
        }
      }
      pending.set(actor.peerKey, item);
      return structuredClone(item.statement);
    },
    async consume(
      actor: MembershipActor,
      method: string,
      params: Record<string, unknown>,
      authorization: unknown,
    ) {
      const signed = proof.parse(authorization);
      const entry = actor.peerKey && pending.get(actor.peerKey);
      requireApproval(entry && entry.statement.operationId === signed.operationId);
      const { statement, device, trust } = entry;
      pending.delete(statement.peerKey);
      const check = () => {
        if (statement.expiresAtMs <= Date.now()) {
          throw new MembershipApprovalExpired();
        }
        const current = read();
        requireApproval(
          current &&
            !current.pendingReset &&
            current.digest === statement.digest &&
            current.revision === statement.revision &&
            current.binding.bindingDigest === statement.bindingDigest &&
            current.subjects === trust.subjects &&
            current.invites === trust.invites &&
            current.nodes === trust.nodes &&
            actor.kind === statement.role &&
            (actor.kind === "owner" || actor.accountId === statement.accountId) &&
            method === statement.method &&
            equal(params, statement.params),
        );
      };
      check();
      const { clawId, generation, role } = statement;
      requireApproval(
        await verifyBrowserDeviceProof(
          device.keys,
          {
            clawId,
            generation,
            role,
            purpose: "statement",
            payload: utf8("openclaw/membership-mutation/v2\0" + canonicalize(statement)),
          },
          signed.device,
          nativeMlDsa87,
        ),
      );
      check();
      return { assertCurrent: check, expiresAtMs: statement.expiresAtMs };
    },
  };
}
