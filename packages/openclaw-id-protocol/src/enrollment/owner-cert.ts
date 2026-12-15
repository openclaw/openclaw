import type { Ed25519PublicKey, IrohEndpointKey } from "../keys.js";
import {
  OWNER_CAPABILITIES,
  ROOT_EPOCH,
  type OwnerCapability,
  type OwnerDeviceCertBody,
  type UnixSeconds,
} from "../statements/types.js";

export type OwnerDeviceApproval = {
  device_pub: Ed25519PublicKey;
  peer_keys?: IrohEndpointKey[];
  label: string;
  caps?: OwnerCapability[];
  now: UnixSeconds;
  expires_at?: UnixSeconds | null;
};

export function ownerDeviceCertBody(approval: OwnerDeviceApproval): OwnerDeviceCertBody {
  const expiresAt = approval.expires_at ?? null;
  if (expiresAt !== null && (!Number.isSafeInteger(expiresAt) || expiresAt <= approval.now)) {
    throw new Error("an explicit expiry must be a time after the certificate is issued");
  }
  return {
    device_pub: approval.device_pub,
    peer_keys: [...(approval.peer_keys ?? [])],
    label: approval.label,
    scope: "owner",
    caps: [...(approval.caps ?? OWNER_CAPABILITIES)],
    issued_at: approval.now,
    expires_at: expiresAt,
    root_epoch: ROOT_EPOCH,
  };
}
