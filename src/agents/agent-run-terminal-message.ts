const savedMessageIds = new WeakMap<object, string>();

export function bindAgentRunTerminalMessageId<T extends object>(
  receipt: T,
  messageId: string | undefined,
): T {
  if (messageId) {
    savedMessageIds.set(receipt, messageId);
  }
  return receipt;
}

export function readAgentRunTerminalMessageId(receipt: object | undefined): string | undefined {
  return receipt ? savedMessageIds.get(receipt) : undefined;
}
