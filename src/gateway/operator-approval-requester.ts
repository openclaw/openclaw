import type { OpenClawIdTunnelPrincipal } from "./openclaw-id/tunnel-principal.js";

type Authority = NonNullable<OpenClawIdTunnelPrincipal["authority"]>;

const TERMINAL_RETENTION_MS = 10 * 60_000;
const remoteRequesters = new Map<
  string,
  { profileId: string; authority: Authority; expiresAtMs: number }
>();

type ApprovalRecord = {
  id: string;
  expiresAtMs: number;
  approvalReviewerDeviceIds?: readonly string[];
};
type RemoteRun = {
  profileId: string;
  openclawIdPrincipal?: OpenClawIdTunnelPrincipal;
  openclawIdDeviceId?: string;
};
const startedBy = new WeakMap<ApprovalRecord, RemoteRun>();

export function bindRemoteApprovalRequester(
  record: ApprovalRecord,
  run: RemoteRun | undefined,
): void {
  if (run) {
    startedBy.set(record, run);
  }
}

/** Another device may answer only what was addressed solely to the device that started the run. */
export function acceptRemoteApprovalRequester(record: ApprovalRecord): void {
  const run = startedBy.get(record);
  const reviewers = record.approvalReviewerDeviceIds;
  const now = Date.now();
  for (const [id, { expiresAtMs }] of remoteRequesters) {
    if (expiresAtMs + TERMINAL_RETENTION_MS < now) {
      remoteRequesters.delete(id);
    }
  }
  const principal = run?.openclawIdPrincipal;
  if (
    run?.openclawIdDeviceId &&
    reviewers?.length === 1 &&
    reviewers[0] === run.openclawIdDeviceId &&
    principal?.authority &&
    principal.kind !== "node" &&
    "v" in principal.authority
  ) {
    remoteRequesters.set(record.id, {
      profileId: run.profileId,
      authority: principal.authority,
      expiresAtMs: record.expiresAtMs,
    });
  }
}

export function hasRemoteApprovalRequester(approvalId: string): boolean {
  return remoteRequesters.has(approvalId);
}

export function readRemoteApprovalRequester(approvalId: string) {
  return remoteRequesters.get(approvalId);
}

export function listRemoteApprovalIds(): string[] {
  return [...remoteRequesters.keys()];
}
