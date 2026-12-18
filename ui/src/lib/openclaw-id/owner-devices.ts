import {
  fingerprint,
  formatEd25519PublicKey,
  ROOT_EPOCH,
  signStatement,
  type Ed25519PublicKey,
  type SignedStatement,
} from "../../../../packages/openclaw-id-protocol/src/index.ts";
import { loadOwnerDeviceSigner } from "./device-key.ts";
import type { OpenClawIdOwnerDevice, OpenClawIdPeopleLink } from "./types.ts";

class NotAnOwnerDeviceError extends Error {
  constructor() {
    super("This browser is not an owner device for this claw.");
  }
}

export async function loadThisOwnerDevice<T extends { devicePub: string }>(link: {
  clawId?: string;
  ownerDevices?: readonly T[];
}) {
  const signer = link.clawId ? await loadOwnerDeviceSigner(link.clawId) : undefined;
  const devicePub = signer ? formatEd25519PublicKey(signer.publicKey) : undefined;
  const device = link.ownerDevices?.find((entry) => entry.devicePub === devicePub);
  return { signer, device };
}

/** The listed owner device this browser signs as, or undefined. */
export async function thisOwnerDevice<T extends { devicePub: string }>(link: {
  clawId?: string;
  ownerDevices?: readonly T[];
}): Promise<T | undefined> {
  return (await loadThisOwnerDevice(link)).device;
}

export function devicesApprovedBy(
  devices: readonly OpenClawIdOwnerDevice[],
  device: OpenClawIdOwnerDevice,
): OpenClawIdOwnerDevice[] {
  const removed = new Set([device.deviceFp]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const other of devices) {
      if (!removed.has(other.deviceFp) && removed.has(other.approvedBy)) {
        removed.add(other.deviceFp);
        grew = true;
      }
    }
  }
  return devices.filter(
    (other) => other.deviceFp !== device.deviceFp && removed.has(other.deviceFp),
  );
}

export function approverOf(
  devices: readonly OpenClawIdOwnerDevice[],
  device: OpenClawIdOwnerDevice,
): { kind: "kit" } | { kind: "device"; label: string } | { kind: "removed" } {
  if (device.approvedBy === "root") {
    return { kind: "kit" };
  }
  const approver = devices.find((other) => other.deviceFp === device.approvedBy);
  return approver ? { kind: "device", label: approver.label } : { kind: "removed" };
}

export async function signOwnerDeviceRevocation(
  link: OpenClawIdPeopleLink,
  target: OpenClawIdOwnerDevice,
): Promise<SignedStatement<"Revocation">> {
  const { signer, device: own } = await loadThisOwnerDevice(link);
  if (!signer || !own || !link.clawId || link.seq === undefined) {
    throw new NotAnOwnerDeviceError();
  }
  return signStatement(
    "Revocation",
    {
      claw_id: link.clawId,
      seq: link.seq,
      // SAFETY: target comes from the Gateway's owner device list, which reports formatted keys.
      target_fp: await fingerprint(target.devicePub as Ed25519PublicKey),
      target_kind: "owner_device",
      reason: "revoked from the Control UI",
      root_epoch: ROOT_EPOCH,
      issued_at: Math.floor(Date.now() / 1000),
    },
    signer,
  );
}
