export type ChannelIngressReceiptTimeSource = {
  version: number;
  rawField: string;
};

export function readChannelIngressReceipt(
  payload: unknown,
  source: ChannelIngressReceiptTimeSource | undefined,
): (Record<string, unknown> & { receivedAt: number }) | undefined {
  if (!source || !payload || typeof payload !== "object" || Array.isArray(payload)) {
    return undefined;
  }
  const envelope = payload as Record<string, unknown>;
  return envelope.version === source.version &&
    typeof envelope[source.rawField] === "string" &&
    typeof envelope.receivedAt === "number" &&
    Number.isFinite(envelope.receivedAt)
    ? (envelope as Record<string, unknown> & { receivedAt: number })
    : undefined;
}
