/** A single provider read destination, admitted by the scheduler, not supplied by the tool. */
export type ScheduledReadDestination = Readonly<{
  channel: string;
  channelId: string;
  accountId: string;
}>;

export function scheduledDestinationReadAccount(
  destination: ScheduledReadDestination | undefined,
  action: unknown,
  channel: unknown,
  target: unknown,
): string | undefined {
  return destination &&
    action === "read" &&
    channel === destination.channel &&
    (target === destination.channelId || target === `channel:${destination.channelId}`)
    ? destination.accountId
    : undefined;
}
