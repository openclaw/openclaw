import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";

export function normalizeCompatibilityConfig({ cfg }: { cfg: OpenClawConfig }) {
  const config = structuredClone(cfg);
  const path = "channels.synology-chat";
  const channel = config.channels?.["synology-chat"] as
    | { dmPolicy?: unknown; accounts?: Record<string, { dmPolicy?: unknown } | null> }
    | undefined;
  const changes: string[] = [];
  if (channel?.dmPolicy === "pairing") {
    channel.dmPolicy = "allowlist";
    changes.push(
      `${path}.dmPolicy: changed pairing to allowlist; configure allowedUserIds to admit senders.`,
    );
  }
  for (const [id, account] of Object.entries(channel?.accounts ?? {})) {
    if (account?.dmPolicy === "pairing") {
      account.dmPolicy = "allowlist";
      changes.push(
        `${path}.accounts.${id}.dmPolicy: changed pairing to allowlist; configure allowedUserIds to admit senders.`,
      );
    }
  }
  return { config: changes.length > 0 ? config : cfg, changes };
}
