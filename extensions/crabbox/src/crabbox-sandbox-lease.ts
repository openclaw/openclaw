import { randomBytes } from "node:crypto";

export const CRABBOX_SANDBOX_LEASE_ID_PATTERN = /^cbx_[a-f0-9]{12}$/u;

export function mintCrabboxSandboxLeaseId(): string {
  return `cbx_${randomBytes(6).toString("hex")}`;
}
