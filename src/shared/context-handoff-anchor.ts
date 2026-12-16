import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";

export type HandoffAnchor = { goalEntryId: string; total: number };

export function readHandoffAnchor(message: object): HandoffAnchor | undefined {
  const meta = asOptionalRecord(Reflect.get(message, "__openclaw"));
  const handoff = asOptionalRecord(meta?.contextHandoff);
  const anchor = asOptionalRecord(handoff?.anchor);
  const goalEntryId = anchor?.goalEntryId;
  const total = anchor?.total;
  if (
    typeof goalEntryId === "string" &&
    goalEntryId &&
    typeof total === "number" &&
    Number.isSafeInteger(total) &&
    total > 0
  ) {
    return { goalEntryId, total };
  }
  return undefined;
}
