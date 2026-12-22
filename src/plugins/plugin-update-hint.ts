import { formatCliCommand } from "../cli/command-format.js";
import { quoteCliArg } from "../cli/quote-cli-arg.js";
import type { PluginInstallRecord } from "../config/types.plugins.js";
import { resolveClawHubBaseUrl } from "../infra/clawhub-client.js";
import { parseRegistryNpmSpec } from "../infra/npm-registry-spec.js";
import { loadInstalledPluginIndexInstallRecordsSync } from "./installed-plugin-index-record-reader.js";
import {
  getOfficialExternalPluginCatalogEntryForPackage,
  resolveOfficialExternalPluginLegacyIds,
} from "./official-external-plugin-catalog.js";
import { formatOfflinePluginUpdateHint } from "./offline-plugin-update-hint.js";

type RecordedSource = Pick<PluginInstallRecord, "source" | "spec" | "clawhubUrl">;
type HintOptions = { purpose?: string; env?: NodeJS.ProcessEnv };
export type PluginUpdateHint = {
  kind: "online" | "pinned" | "local" | "offline";
  text: string;
  /** Offline step that `plugins update <id>` cannot replace, because it names a version. */
  command?: string;
};

/**
 * Reinstalling the recorded source goes through a running Gateway; `plugins update` cannot.
 * `--no-enable` keeps the enablement, allowlist and denylist the user already chose.
 */
export function resolvePluginUpdateHint(
  params: HintOptions & {
    pluginId: string;
    record: RecordedSource | undefined;
    /** Version that resolves the problem; without it an exact pin gets no command. */
    targetVersion?: string;
    /**
     * False when the running Gateway may be another release than the target. It installs plugins
     * for its own release, so the command must run in this CLI with the Gateway stopped.
     */
    gatewayOnTargetRelease?: boolean;
  },
): PluginUpdateHint {
  const { pluginId, record, targetVersion, gatewayOnTargetRelease = true, purpose, env } = params;
  const source = record?.source;
  const spec = record?.spec?.trim().replace(/^(?:npm|clawhub):/iu, "");
  const parsed =
    spec && (source === "npm" || source === "clawhub") ? parseRegistryNpmSpec(spec) : null;
  if (source === "path" || source === "archive") {
    return {
      kind: "local",
      text: `Plugin ${pluginId} was installed from a local ${source === "path" ? "folder" : "archive"}, so OpenClaw cannot update it. Update that copy, then install it again.`,
    };
  }
  const official = getOfficialExternalPluginCatalogEntryForPackage(parsed?.name);
  const pinned = parsed?.selectorKind === "exact-version";
  if (parsed && official && resolveOfficialExternalPluginLegacyIds(official).includes(pluginId)) {
    // Only updates move settings to a renamed plugin's new id; an install would leave it disabled.
    if (source === "npm" && pinned && targetVersion) {
      const target = quoteCliArg(`${parsed.name}@${targetVersion}`);
      const command = formatCliCommand(`openclaw plugins update ${target}`, env);
      return {
        kind: "offline",
        text: formatOfflinePluginUpdateHint([], { purpose, env, commands: [command] }),
        command,
      };
    }
  } else if (parsed) {
    if (pinned && !targetVersion) {
      return {
        kind: "pinned",
        text: `Plugin ${pluginId} is pinned to ${parsed.raw}; reinstalling it keeps that version. To change the pin, install the version you want from ${source}:${parsed.name} with \`--force --no-enable\`.`,
      };
    }
    // `plugins install` uses the configured ClawHub, so another registry would change the source.
    const sameRegistry =
      source === "npm" ||
      resolveClawHubBaseUrl(record?.clawhubUrl, env) === resolveClawHubBaseUrl(undefined, env);
    // Updates can move an official tag such as `beta` to another release line; installs keep the tag.
    const sameTarget = pinned || parsed.selectorKind === "none" || parsed.selector === "latest";
    // Installs can pick another release than updates for these: official npm plugins get the npm
    // latest, ClawHub plugins the running Gateway's release. Naming a version would pin them.
    const floatingInstall = source === "npm" && !official;
    if (sameRegistry && sameTarget && (pinned || (floatingInstall && gatewayOnTargetRelease))) {
      const target = `${source}:${pinned ? `${parsed.name}@${targetVersion}` : parsed.raw}`;
      const command = formatCliCommand(
        `openclaw plugins install ${quoteCliArg(target)} --force --no-enable`,
        env,
      );
      if (!gatewayOnTargetRelease) {
        return {
          kind: "offline",
          text: formatOfflinePluginUpdateHint([], { purpose, env, commands: [command] }),
          command,
        };
      }
      return { kind: "online", text: `Run \`${command}\`${purpose ? ` ${purpose}` : ""}.` };
    }
  }
  return { kind: "offline", text: formatOfflinePluginUpdateHint([pluginId], { purpose, env }) };
}

/** For callers that only know the plugin id. */
export function resolveInstalledPluginUpdateHint(
  pluginId: string,
  options: HintOptions = {},
): PluginUpdateHint {
  let record: PluginInstallRecord | undefined;
  try {
    record = loadInstalledPluginIndexInstallRecordsSync(options.env ? { env: options.env } : {})[
      pluginId
    ];
  } catch {
    // Unreadable install state is reported by its owner; the hint only loses the online command.
  }
  return resolvePluginUpdateHint({ ...options, pluginId, record });
}
