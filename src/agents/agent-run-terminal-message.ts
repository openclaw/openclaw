import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";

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

export function readAgentRunTerminalMessageId(value: unknown): string | undefined {
  const carrier = asNullableRecord(value);
  if (!carrier) {
    return undefined;
  }
  const direct = savedMessageIds.get(carrier);
  if (direct) {
    return direct;
  }
  const receipt =
    asNullableRecord(carrier.terminalReceipt) ??
    asNullableRecord(asNullableRecord(carrier.agentMeta)?.terminalReceipt);
  return receipt ? savedMessageIds.get(receipt) : undefined;
}
