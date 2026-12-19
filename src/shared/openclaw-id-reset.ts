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
