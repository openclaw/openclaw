export const APPROVAL_ORIGIN_KINDS = ["cron", "channel", "parent", "unknown"] as const;

export type ApprovalOrigin = Readonly<{
  kind: (typeof APPROVAL_ORIGIN_KINDS)[number];
}>;

export function summarizeApprovalOrigin(origin: { kind?: unknown } | undefined): string {
  switch (origin?.kind) {
    case "cron":
      return "Scheduled task";
    case "channel":
      return "Channel message";
    case "parent":
      return "Parent-session request";
    default:
      return "Origin unavailable";
  }
}
