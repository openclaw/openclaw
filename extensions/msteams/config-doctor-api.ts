import type {
  ChannelDoctorConfigMutation,
  ChannelDoctorLegacyConfigRule,
} from "openclaw/plugin-sdk/channel-contract";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import {
  asObjectRecord,
  createLegacyWebhookListenerDoctorContract,
  defineChannelAliasMigration,
} from "openclaw/plugin-sdk/runtime-doctor-migrations";
import { resolveMSTeamsCredentials } from "./src/token-config.js";

const webhookMigration = createLegacyWebhookListenerDoctorContract({
  channelKey: "msteams",
  defaultPort: 3978,
  webhookKey: "webhook",
  portKey: "port",
  hostKey: null,
  preserveAuthoredActivation: true,
});
export const { historicalWebhookListener } = webhookMigration;

const streamingAliasMigration = defineChannelAliasMigration({
  channelId: "msteams",
  streaming: { defaultMode: "partial" },
});

const LEGACY_BROADCAST_PREFIX = "msteams:conversation:";

function listLegacyBroadcastKeys(broadcast: unknown, bindings: unknown) {
  const entries = asObjectRecord(broadcast);
  if (!entries) {
    return [];
  }
  const groups = new Set<string>();
  const otherPeers = new Set<string>();
  for (const binding of Array.isArray(bindings) ? bindings : []) {
    const match = asObjectRecord(asObjectRecord(binding)?.match);
    const peer = asObjectRecord(match?.peer);
    if (match?.channel !== "msteams" || typeof peer?.id !== "string") {
      continue;
    }
    if (peer.kind === "group") {
      groups.add(peer.id);
    } else if (peer.kind === "direct" || peer.kind === "channel") {
      otherPeers.add(peer.id);
    }
  }
  const repairs = [];
  for (const legacyKey of Object.keys(entries)) {
    if (!legacyKey.startsWith(LEGACY_BROADCAST_PREFIX)) {
      continue;
    }
    const id = legacyKey.slice(LEGACY_BROADCAST_PREFIX.length);
    if (!id || (otherPeers.has(id) && !groups.has(id))) {
      continue;
    }
    const canonicalKey = `msteams:${id}`;
    const move = groups.has(id) && !otherPeers.has(id);
    if (move || !Object.hasOwn(entries, canonicalKey)) {
      repairs.push({ legacyKey, canonicalKey, move });
    }
  }
  return repairs;
}

const broadcastKeyRule: ChannelDoctorLegacyConfigRule = {
  path: ["broadcast"],
  message: 'Run "openclaw doctor --fix" to add bare Teams group chat broadcast keys.',
  match: (value, root) => listLegacyBroadcastKeys(value, root.bindings).length > 0,
};

export function normalizeLegacyBroadcastKeys({
  cfg,
}: {
  cfg: OpenClawConfig;
}): ChannelDoctorConfigMutation {
  const legacyKeys = listLegacyBroadcastKeys(cfg.broadcast, cfg.bindings);
  if (legacyKeys.length === 0) {
    return { config: cfg, changes: [] };
  }
  const broadcast: NonNullable<OpenClawConfig["broadcast"]> = { ...cfg.broadcast };
  const changes: string[] = [];
  for (const { legacyKey, canonicalKey, move } of legacyKeys) {
    if (Object.hasOwn(broadcast, canonicalKey)) {
      const differs =
        JSON.stringify(broadcast[canonicalKey]) !== JSON.stringify(broadcast[legacyKey]);
      changes.push(
        `Removed broadcast."${legacyKey}"; kept existing broadcast."${canonicalKey}"${differs ? " (participants differed)" : ""}.`,
      );
    } else {
      broadcast[canonicalKey] = broadcast[legacyKey];
      changes.push(
        `${move ? "Moved" : "Copied"} broadcast."${legacyKey}" → broadcast."${canonicalKey}".`,
      );
    }
    if (move) {
      delete broadcast[legacyKey];
    }
  }
  return { config: { ...cfg, broadcast }, changes };
}

export const legacyConfigRules: ChannelDoctorLegacyConfigRule[] = [
  ...webhookMigration.legacyConfigRules,
  ...streamingAliasMigration.legacyConfigRules,
  broadcastKeyRule,
];

export function normalizeHistoricalWebhookConfig({
  cfg,
}: {
  cfg: OpenClawConfig;
}): ChannelDoctorConfigMutation {
  const webhook = webhookMigration.normalizeCompatibilityConfig({ cfg });
  return {
    ...webhook,
    historicalWebhookAccountIds:
      cfg.channels?.msteams === undefined && !resolveMSTeamsCredentials()
        ? null
        : cfg.channels?.msteams?.enabled === false
          ? []
          : [undefined],
  };
}

export function normalizeCompatibilityConfig({
  cfg,
}: {
  cfg: OpenClawConfig;
}): ChannelDoctorConfigMutation {
  const webhook = normalizeHistoricalWebhookConfig({ cfg });
  const channel = streamingAliasMigration.normalizeChannelConfig({
    cfg: webhook.config,
    changes: webhook.changes,
  });
  const broadcast = normalizeLegacyBroadcastKeys({ cfg: channel.config });
  return {
    ...channel,
    config: broadcast.config,
    changes: [...channel.changes, ...broadcast.changes],
    historicalWebhookAccountIds: webhook.historicalWebhookAccountIds,
  };
}
