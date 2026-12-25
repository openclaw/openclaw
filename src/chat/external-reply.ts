import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";

export type ExternalReplyReference = { channelLabel: string; messageId: string };

export function readExternalReplyReference(value: unknown): ExternalReplyReference | undefined {
  const record = asOptionalRecord(value);
  const channelLabel = normalizeOptionalString(record?.channelLabel);
  const messageId = normalizeOptionalString(record?.messageId);
  return channelLabel && channelLabel.length <= 80 && messageId && messageId.length <= 256
    ? { channelLabel, messageId }
    : undefined;
}
