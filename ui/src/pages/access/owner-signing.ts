import {
  signStatement,
  type MembershipTarget,
  type SignedStatement,
  type StatementBodies,
  type StatementType,
} from "../../../../packages/openclaw-id-protocol/src/index.ts";
import { loadThisOwnerDevice, thisOwnerDevice } from "../../lib/openclaw-id/owner-devices.ts";
import type { Link } from "./types.ts";

export { thisOwnerDevice };

export async function signAsOwner<T extends StatementType>(
  link: Link,
  type: T,
  body: StatementBodies[T],
): Promise<SignedStatement<T>> {
  const { signer, device: own } = await loadThisOwnerDevice(link);
  if (!signer || !own) {
    throw Object.assign(
      new Error("This browser cannot manage access to this claw. Use an approved owner browser."),
      { code: "no_owner_key" },
    );
  }
  return signStatement(type, body, signer);
}

export function signMembershipChange(link: Link, target: MembershipTarget) {
  return signAsOwner(link, "MembershipChange", {
    claw_id: link.clawId ?? "",
    seq: (link.seq ?? 0) + 1,
    target,
    issued_at: Math.floor(Date.now() / 1000),
  });
}
