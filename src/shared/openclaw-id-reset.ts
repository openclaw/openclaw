export type ResetImpact = {
  hostname: string | null;
  members: number | null;
  ownerDevices: number | null;
  memberDevices: number | null;
  nodes: number | null;
  openInvites: number | null;
  pendingApprovals: number | null;
  scheduledWork: { suspended: number; retained: number } | null;
};

/**
 * Running commands that a reset or unlink didn't stop, because nothing shows who started them.
 * The count is null if the Gateway couldn't check. `endedAccess` identifies the reset or unlink.
 */
export type UnknownCommands = { count: number | null; endedAccess: string };

type ResetApproval = { code: string; approveUrl: string; expiresAtMs: number };

export type ResetStatus = Partial<ResetApproval> & {
  state:
    | "idle"
    | "waiting_keys"
    | "keys"
    | "planned"
    | "approved"
    | "committing"
    | "publication_pending"
    | "published"
    | "expired"
    | "cancelled"
    | "failed";
  operationId?: string;
  error?: string;
  unknownCommands?: UnknownCommands;
};

export type ResetReplies = {
  preview: { impact: ResetImpact };
  start: ResetApproval & { requestId: string };
  status: ResetStatus;
  cancel: { cancelled: boolean };
};

export function canCancelReset(state: ResetStatus["state"]) {
  return (
    state === "waiting_keys" || state === "keys" || state === "planned" || state === "approved"
  );
}

export function resetInProgress(state: ResetStatus["state"]) {
  return canCancelReset(state) || state === "committing" || state === "publication_pending";
}
