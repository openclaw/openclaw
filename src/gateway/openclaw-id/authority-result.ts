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

export const UPGRADE_REQUIRES_HTTPS = "Use an HTTPS Discovery address to upgrade remote access.";
export const UPGRADE_REQUIRES_GATEWAY_KEY =
  "Restore the original Gateway key, then restart the Gateway to upgrade.";

const setupFailures = {
  upgrade_account_mismatch:
    "This OpenClaw ID doesn't own this claw. Sign in with the one that does.",
  upgrade_profile_conflict:
    "This OpenClaw ID doesn't match your profile here. Upgrade on the computer that runs this claw instead.",
  linked_elsewhere: "This OpenClaw ID belongs to someone else on this Gateway. Sign in with yours.",
  profile_linked: "Your profile already uses a different OpenClaw ID. Sign in with that one.",
  account_unconfirmed: "Confirm that this OpenClaw ID is yours before it becomes the owner.",
  setup_account_mismatch:
    "A different OpenClaw ID started this setup. Sign in with that one to finish.",
  profile_links_changed: "A profile on this Gateway changed during setup. Start setup again.",
  upgrade_members_changed:
    "Check the former members and their roles, then select who to invite again.",
  upgrade_requires_https: UPGRADE_REQUIRES_HTTPS,
  upgrade_binding_changed:
    "The claw no longer matches the approved setup. Check the address and start again.",
  upgrade_work_unconfirmed:
    "Check the local remote access status for background work to stop before upgrading.",
  upgrade_inventory_unavailable:
    "The automation inventory is unavailable or changed. Check Automations and try again.",
  upgrade_gateway_key_unavailable: UPGRADE_REQUIRES_GATEWAY_KEY,
};

export class OpenClawIdSetupError extends Error {
  constructor(
    readonly code: keyof typeof setupFailures,
    detail: string = setupFailures[code],
  ) {
    super(detail);
  }
}

/** A start failure whose message is safe to show to anyone who can read status. */
export class OpenClawIdStartError extends Error {}

export const SIGN_IN_CLIENT_MISSING =
  "OpenClaw ID sign-in isn't set up. Add its web app client ID in Settings.";

export const DISCOVERY_V2_UNSUPPORTED =
  "Discovery doesn't support OpenClaw ID v2 yet. Ask the Discovery operator to turn on v2, then try again.";

export const DISCOVERY_V2_SETUP_UNSUPPORTED =
  "Your Discovery server doesn't support OpenClaw ID v2 yet. Update it or turn on v2 there to continue.";

const setupSteps = {
  account_session: "Discovery didn't accept the OpenClaw ID sign-in. Sign in again and retry.",
  discovery_confirm: "Discovery refused the setup confirmation. Sign in again and retry.",
  local_commit: "This Gateway couldn't save the approved setup. Start setup again.",
  switch: "Remote access hasn't switched to the new setup yet. Check the remote access status.",
  publish: "Discovery didn't publish the new setup. Check the OpenClaw ID status and retry.",
};

/** A setup commit step that failed after sign-in; carries no tokens, enrollment codes or response text. */
export class OpenClawIdSetupRefusal extends Error {
  readonly httpStatus?: number;
  readonly discoveryCode?: string;
  readonly diagnostic: string;
  constructor(
    readonly step: keyof typeof setupSteps,
    response?: { status: number; code?: unknown },
  ) {
    const httpStatus = response?.status;
    const discoveryCode =
      typeof response?.code === "string" && /^[a-z0-9_]{1,64}$/.test(response.code)
        ? response.code
        : undefined;
    const unsupported = step === "discovery_confirm" && httpStatus === 404;
    const status = httpStatus
      ? ` (HTTP ${httpStatus}${discoveryCode ? `, ${discoveryCode}` : ""})`
      : "";
    super(`${unsupported ? DISCOVERY_V2_UNSUPPORTED : setupSteps[step]}${status}`);
    this.httpStatus = httpStatus;
    this.discoveryCode = discoveryCode;
    this.diagnostic = `${step}${status}`;
  }
}

/** Reads the contract error code from a Discovery error body, if any. */
export async function discoveryErrorCode(response: Response): Promise<unknown> {
  const body: unknown = await response.json().catch(() => undefined);
  return body &&
    typeof body === "object" &&
    "error" in body &&
    body.error &&
    typeof body.error === "object" &&
    "code" in body.error
    ? body.error.code
    : undefined;
}
