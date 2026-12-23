import {
  bytesToBase64url,
  clientRecoveryPublicKey,
  gatewayKeyId,
  issueOwnerKit,
  nativeRecoveryMlDsa87,
  prepareClawBinding,
  prepareGrantSnapshot,
  proveOwnership,
  sha256,
  utf8,
  type BindingRequest,
} from "../../../../packages/openclaw-id-protocol/src/index.ts";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { OpenClawIdStatusResult } from "./types.ts";

export const canSetUpRemoteAccess = (status: OpenClawIdStatusResult) =>
  status.channel === "local_operator" || status.remoteAccessSetup === "personal_admin";

export type FormerPeople = {
  ownerDevices: { label: string; state: "waiting" | "reconnected" }[];
  members: {
    accountId: string;
    label: string;
    role: string | null;
    state: "invited" | "joined" | "not_invited";
  }[];
  nodes: { name: string; state: "waiting" | "paired" }[];
  pendingInvites: number;
};
export function distinguishMembers<T extends { accountId: string; label: string }>(members: T[]) {
  const counts = new Map<string, number>();
  for (const { label } of members) {
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  return members.map((member) => {
    const duplicate = (counts.get(member.label) ?? 0) > 1;
    return {
      ...member,
      duplicate,
      label: duplicate ? `${member.label} (${member.accountId})` : member.label,
    };
  });
}

export async function supportsOwnerKit() {
  try {
    const probe = await nativeRecoveryMlDsa87.derive(new Uint8Array(32));
    await probe.sign(new Uint8Array(1));
    await crypto.subtle.generateKey("Ed25519", false, ["sign", "verify"]);
    return true;
  } catch {
    return false;
  }
}
type Target = {
  accountId: string;
  hostname: string;
  audience: string;
  clawId: string;
  generation: string;
  grantId: string;
  gatewayKey: string;
  gatewayKeyId: string;
  scopeDigest: string;
};
export type RemoteSetupApproval = {
  bindingDigest: string;
  expiresAtMs: number;
  prove: () => Promise<string>;
};

/**
 * Creates the owner kit for a new attempt. The time-limited binding approval is
 * requested separately through `approve`, after the owner has saved the kit.
 */
export async function prepareRemoteSetup(
  client: GatewayBrowserClient,
  expected: Pick<Target, "accountId" | "hostname" | "audience">,
  guard: () => void,
  started: () => void,
  credential: () => { idToken?: string; ownerAccountId?: string } = () => ({}),
) {
  const target = await client.request<Target>("openclawId.authority", {
    action: "setup_key",
    ...credential(),
    hostname: expected.hostname,
  });
  started();
  guard();
  if (
    target.hostname !== expected.hostname ||
    target.accountId !== expected.accountId ||
    target.audience !== expected.audience ||
    (await gatewayKeyId(target.gatewayKey)) !== target.gatewayKeyId
  ) {
    throw new Error("Setup target changed");
  }
  const {
    kit,
    context,
    publicKey: ownerKey,
  } = await issueOwnerKit(target, target.gatewayKeyId, nativeRecoveryMlDsa87);
  const recoveryKey = await clientRecoveryPublicKey(kit, context, nativeRecoveryMlDsa87);
  const { grantId, scopeDigest, hostname } = target;
  const initial = { ...context, hostname };
  const { grantDigest } = await prepareGrantSnapshot(
    { ...initial, bindingDigest: null },
    {
      subjects: [
        {
          grant: { accountId: context.accountId, role: "owner", grantId, scopeDigest },
          registration: { ...context, grantId, recoveryKey, bindingDigest: null },
          devices: [],
        },
      ],
      nodes: [],
    },
  );
  guard();
  return {
    kit,
    hostname,
    subject: { accountId: context.accountId, clawId: context.clawId },
    kitId: bytesToBase64url(await sha256(utf8(ownerKey))).slice(0, 12),
    async approve(): Promise<RemoteSetupApproval> {
      const approval = await client.request<{
        request: BindingRequest;
        bindingDigest: string;
        expiresAtMs: number;
      }>("openclawId.authority", {
        action: "setup_prepare",
        ...credential(),
        keys: { ownerKey, rootPin: context.rootPin, recoveryKey },
      });
      const plan = await prepareClawBinding({
        kind: "setup",
        initial,
        ownerKey,
        gatewayKey: target.gatewayKey,
        audience: target.audience,
        grantDigest,
        challenge: approval.request.challenge,
      });
      if (
        approval.request.kind !== "setup" ||
        plan.bindingDigest !== approval.bindingDigest ||
        !Number.isFinite(approval.expiresAtMs)
      ) {
        throw new Error("Setup changed");
      }
      guard();
      return {
        bindingDigest: plan.bindingDigest,
        expiresAtMs: approval.expiresAtMs,
        prove: () => proveOwnership(kit, plan.owner, nativeRecoveryMlDsa87),
      };
    },
  };
}
