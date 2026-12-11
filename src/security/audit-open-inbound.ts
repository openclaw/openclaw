import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import {
  resolveChannelDmPolicy,
  type ChannelDmAllowFromMode,
} from "../channels/plugins/dm-access.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { PluginPackageChannel } from "../plugins/manifest.js";

export type OpenInboundPolicy = {
  path: string;
  kind: "group" | "dm";
  /** Account scope from a channel adapter, not a literal config policy value. */
  resolved?: true;
};

/** Resolve configured open scopes once, using the selected channel metadata's DM precedence. */
export function listConfiguredOpenInboundPolicyPaths(
  cfg: OpenClawConfig,
  channels: readonly PluginPackageChannel[] = [],
): OpenInboundPolicy[] {
  const modes = new Map<string, ChannelDmAllowFromMode>();
  for (const channel of channels) {
    const mode = channel.doctorCapabilities?.dmAllowFromMode;
    if (mode && channel.id) {
      for (const id of [channel.id, ...(channel.aliases ?? [])]) {
        modes.set(id, mode);
      }
    }
  }
  const policies: OpenInboundPolicy[] = [];
  const visit = (value: unknown, scope: string, mode: ChannelDmAllowFromMode) => {
    const record = asNullableRecord(value);
    if (!record) {
      return;
    }
    if (record.groupPolicy === "open") {
      policies.push({ path: `${scope}.groupPolicy`, kind: "group" });
    }
    if (resolveChannelDmPolicy({ account: record, mode }) === "open") {
      const nestedWins =
        mode === "nestedOnly"
          ? asNullableRecord(record.dm)?.policy != null
          : record.dmPolicy == null;
      policies.push({ path: `${scope}.${nestedWins ? "dm.policy" : "dmPolicy"}`, kind: "dm" });
    }
    for (const [key, nested] of Object.entries(record)) {
      visit(nested, `${scope}.${key}`, mode);
    }
  };
  for (const [id, channel] of Object.entries(cfg.channels ?? {})) {
    if (id !== "modelByChannel" && id !== "tools") {
      visit(channel, `channels.${id}`, modes.get(id) ?? "topOnly");
    }
  }
  return policies.toSorted((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}
