import { truncateUtf8Prefix } from "../../utils/utf8-truncate.js";

export function truncateCloseReason(reason: string): string {
  if (!reason) {
    return "invalid handshake";
  }
  return truncateUtf8Prefix(reason, 120);
}
