import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { createDedupeCache } from "openclaw/plugin-sdk/dedupe-runtime";
import { resolveWhatsAppGroupsConfigPath } from "../../group-config-path.js";

const MAX_GROUP_DROP_WARNINGS = 100;
const groupDropWarned = createDedupeCache({
  ttlMs: 0,
  maxSize: MAX_GROUP_DROP_WARNINGS,
});

export function warnWhatsAppGroupNotRegistered(params: {
  cfg: OpenClawConfig;
  accountId: string;
  conversationId: string;
  warn: (context: Record<string, unknown>, message: string) => void;
}): void {
  const { cfg, accountId, conversationId } = params;
  if (groupDropWarned.check(JSON.stringify([accountId, conversationId, "group registry"]))) {
    return;
  }
  const groupsPath = resolveWhatsAppGroupsConfigPath({ cfg, accountId });
  params.warn(
    { conversationId, accountId, groupsPath },
    `WhatsApp group ${conversationId} not in ${groupsPath} — inbound dropped. Add the group JID to ${groupsPath} (or add "*" there to admit all groups). Sender authorization still applies.`,
  );
}
