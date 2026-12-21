import type { AuthorityEvent } from "../../../packages/openclaw-id-protocol/src/index.js";

export type AuthorityRefusal = {
  ok: false;
  code: string;
  detail: string;
};

export type AuthorityAccepted = {
  ok: true;
  status: "applied" | "pending";
  events: AuthorityEvent[];
};

const setupFailures = {
  upgrade_members_changed:
    "Check the former members and their roles, then select who to invite again.",
  upgrade_requires_https: "Use an HTTPS Discovery address to upgrade remote access.",
  upgrade_binding_changed:
    "The claw no longer matches the approved setup. Check the address and start again.",
  upgrade_work_unconfirmed:
    "Check the local remote access status for background work to stop before upgrading.",
  upgrade_inventory_unavailable:
    "The automation inventory is unavailable or changed. Check Automations and try again.",
  upgrade_gateway_key_unavailable:
    "Restore the original Gateway key before upgrading remote access.",
};

export class OpenClawIdSetupError extends Error {
  constructor(readonly code: keyof typeof setupFailures) {
    super(setupFailures[code]);
  }
}
