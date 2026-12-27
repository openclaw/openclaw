import { isDeepStrictEqual } from "node:util";
import type { AnyChannelPlugin } from "../channels/plugins/types.plugin.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { DEFAULT_ACCOUNT_ID, normalizeOptionalAccountId } from "../routing/account-id.js";
import { isPlainObject } from "../utils.js";

export type ChannelAccountReload = Map<string, "restart" | "remove">;

export function classifyChannelAccountReload(
  plugin: Pick<AnyChannelPlugin, "id" | "config">,
  selection:
    | { keys: ReadonlyMap<string, string>; paths: ReadonlySet<string> }
    | { accountIds: ReadonlySet<string> },
  configs: {
    previousConfig?: OpenClawConfig;
    nextConfig: OpenClawConfig;
    previousSource?: OpenClawConfig;
    nextSource?: OpenClawConfig;
  },
): ChannelAccountReload | undefined {
  let keys: ReadonlyMap<string, string>;
  if ("keys" in selection) {
    keys = selection.keys;
  } else {
    const ids = new Map<string, string>();
    for (const id of selection.accountIds) {
      const normalized = normalizeOptionalAccountId(id);
      if (!normalized || normalized === DEFAULT_ACCOUNT_ID || ids.has(normalized)) {
        return undefined;
      }
      ids.set(normalized, id);
    }
    keys = ids;
  }

  const readSnapshot = (runtime: OpenClawConfig, source: OpenClawConfig) => {
    const accounts = source.channels?.[plugin.id]?.accounts;
    if (accounts !== undefined && !isPlainObject(accounts)) {
      return undefined;
    }
    const authored = new Map<string, string>();
    for (const key of Object.keys(accounts ?? {})) {
      if (key.includes(".")) {
        const prefix = `channels.${plugin.id}.accounts.${key}`;
        const first = normalizeOptionalAccountId(key.split(".", 1)[0]);
        if (
          "paths" in selection
            ? [...selection.paths].some((path) => path === prefix || path.startsWith(prefix + "."))
            : first && keys.has(first)
        ) {
          return undefined;
        }
      }
      const normalized = normalizeOptionalAccountId(key);
      if (normalized && keys.has(normalized)) {
        if (authored.has(normalized) || ("paths" in selection && keys.get(normalized) !== key)) {
          return undefined;
        }
        authored.set(normalized, key);
      }
    }
    const listed = new Map<string, string>();
    const others = new Set<string>();
    for (const id of plugin.config.listAccountIds(runtime)) {
      const normalized = normalizeOptionalAccountId(id);
      if (!normalized || !keys.has(normalized)) {
        others.add(id);
      } else if (
        !authored.has(normalized) ||
        (listed.has(normalized) && listed.get(normalized) !== id) ||
        ("accountIds" in selection && keys.get(normalized) !== id)
      ) {
        return undefined;
      } else {
        listed.set(normalized, id);
      }
    }
    return listed.size === authored.size ? { authored, listed, others } : undefined;
  };
  const next = readSnapshot(configs.nextConfig, configs.nextSource ?? configs.nextConfig);
  const previous =
    configs.previousConfig &&
    readSnapshot(configs.previousConfig, configs.previousSource ?? configs.previousConfig);
  if (
    !next ||
    (configs.previousConfig && (!previous || !isDeepStrictEqual(previous.others, next.others)))
  ) {
    return undefined;
  }
  const targets: ChannelAccountReload = new Map();
  for (const normalized of keys.keys()) {
    const before = previous?.listed.get(normalized);
    const after = next.listed.get(normalized);
    if (
      before &&
      after &&
      (before !== after || previous?.authored.get(normalized) !== next.authored.get(normalized))
    ) {
      return undefined;
    }
    if (after) {
      targets.set(after, "restart");
    } else if (before) {
      targets.set(before, "remove");
    } else {
      return undefined;
    }
  }
  return targets;
}
