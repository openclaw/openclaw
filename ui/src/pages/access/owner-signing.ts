// Signs owner statements with this browser's owner device key D, read from the
// Control UI's owner device key store.
import {
  formatEd25519PublicKey,
  signStatement,
  type MembershipTarget,
  type SignedStatement,
  type StatementBodies,
  type StatementType,
} from "../../../../packages/openclaw-id-protocol/src/index.ts";
import { loadOwnerDeviceSigner } from "../../lib/openclaw-id/device-key.ts";
import type { Link, OwnerDevice } from "./types.ts";

/** Raised when this browser holds no owner device key for the claw. */
export class NoOwnerKeyError extends Error {
  readonly code = "no_owner_key";

  constructor() {
    super("This browser cannot manage access to this claw. Use an approved owner browser.");
  }
}

/** The listed owner device this browser signs as, or undefined. */
export async function thisOwnerDevice(link: Link): Promise<OwnerDevice | undefined> {
  const signer = link.clawId ? await loadOwnerDeviceSigner(link.clawId) : undefined;
  const devicePub = signer ? formatEd25519PublicKey(signer.publicKey) : undefined;
  return link.ownerDevices?.find((device) => device.devicePub === devicePub);
}

/** Signs a statement as this browser's owner device; the Gateway checks it is still listed. */
export async function signAsOwner<T extends StatementType>(
  link: Link,
  type: T,
  body: StatementBodies[T],
): Promise<SignedStatement<T>> {
  const signer = link.clawId ? await loadOwnerDeviceSigner(link.clawId) : undefined;
  const devicePub = signer ? formatEd25519PublicKey(signer.publicKey) : undefined;
  const own = link.ownerDevices?.find((device) => device.devicePub === devicePub);
  if (!signer || !own) {
    throw new NoOwnerKeyError();
  }
  return signStatement(type, body, signer);
}

/** Signs a MembershipChange at the Gateway's next seq. */
export function signMembershipChange(link: Link, target: MembershipTarget) {
  return signAsOwner(link, "MembershipChange", {
    claw_id: link.clawId ?? "",
    seq: (link.seq ?? 0) + 1,
    target,
    issued_at: Math.floor(Date.now() / 1000),
  });
}
