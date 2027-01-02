export type CronMessageEditTarget = Readonly<{
  channel: string;
  accountId: string;
  target: string;
  messageId: string;
}>;

export function authorizeScheduledMessageEdit(params: {
  targets: readonly CronMessageEditTarget[];
  channel: string;
  accountId: string;
  target: string;
  messageId: string;
  assertCurrent: () => void;
  assertOwnerCurrent: () => void;
}): void {
  params.assertCurrent();
  params.assertOwnerCurrent();
  if (
    !params.targets.some(
      (entry) =>
        entry.channel === params.channel &&
        entry.accountId === params.accountId &&
        entry.target === params.target &&
        entry.messageId === params.messageId,
    )
  ) {
    throw new Error("Scheduled message edit is outside this job's explicit messageEditTargets.");
  }
}
