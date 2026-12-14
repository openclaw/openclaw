import { isRecord } from "@openclaw/normalization-core/record-coerce";

export type ChannelIngressReceiptTimeSource = {
  version: number;
  rawField: string;
};

function isChannelIngressReceipt(
  payload: unknown,
  source: ChannelIngressReceiptTimeSource | undefined,
): payload is Record<string, unknown> & { receivedAt: number } {
  if (!source || !isRecord(payload)) {
    return false;
  }
  return (
    payload.version === source.version &&
    typeof payload[source.rawField] === "string" &&
    typeof payload.receivedAt === "number" &&
    Number.isFinite(payload.receivedAt)
  );
}

export function readChannelIngressReceipt(
  payload: unknown,
  source: ChannelIngressReceiptTimeSource | undefined,
): (Record<string, unknown> & { receivedAt: number }) | undefined {
  return isChannelIngressReceipt(payload, source) ? payload : undefined;
}
