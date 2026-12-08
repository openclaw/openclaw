// Read-only detection of retired channel pairing JSON files without loading pairing writers.
import fs from "node:fs";
import { normalizeUniqueStringEntries } from "@openclaw/normalization-core/string-normalization";
import { CHANNEL_IDS } from "../channels/ids.js";
import { resolveAllowFromAccountId } from "../pairing/pairing-store-keys.js";
import { DEFAULT_ACCOUNT_ID } from "../routing/session-key.js";

export const PAIRING_SUFFIX = "-pairing.json";
export const ALLOW_FROM_SUFFIX = "-allowFrom.json";

export type LegacyChannelPairingStateDetection = {
  sourceDir: string;
  files: string[];
  knownChannelIds: string[];
  defaultAccountIds: Record<string, string>;
  accountIds: Record<string, string[]>;
  accountDiscoveryDeferred: boolean;
  hasLegacy: boolean;
};

export function detectLegacyChannelPairingState(params: {
  sourceDir: string;
  configuredChannelIds?: readonly string[];
  resolveAccounts?: () => {
    defaultAccountIds?: Readonly<Record<string, string>>;
    accountIds?: Readonly<Record<string, readonly string[]>>;
  };
  deferConfiguredAccountDiscovery?: boolean;
}): LegacyChannelPairingStateDetection {
  let directoryEntries: fs.Dirent[] = [];
  try {
    directoryEntries = fs.readdirSync(params.sourceDir, { withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      throw err;
    }
  }
  const files = directoryEntries
    .filter(
      (entry) =>
        entry.isFile() &&
        (entry.name.endsWith(PAIRING_SUFFIX) || entry.name.endsWith(ALLOW_FROM_SUFFIX)),
    )
    .map((entry) => entry.name)
    .toSorted();
  const pairedChannelIds = files
    .filter((filename) => filename.endsWith(PAIRING_SUFFIX))
    .map((filename) => filename.slice(0, -PAIRING_SUFFIX.length));
  const configuredChannelIds = params.configuredChannelIds ?? [];
  const accountDiscoveryDeferred =
    params.deferConfiguredAccountDiscovery === true &&
    files.some((filename) => {
      if (!filename.endsWith(ALLOW_FROM_SUFFIX)) {
        return false;
      }
      const stem = filename.slice(0, -ALLOW_FROM_SUFFIX.length);
      return configuredChannelIds.some(
        (channelId) =>
          !(CHANNEL_IDS.includes(channelId) && stem === `${channelId}-${DEFAULT_ACCOUNT_ID}`) &&
          (stem === channelId || stem.startsWith(`${channelId}-`)),
      );
    });
  // Pairing requests carry their own account metadata. Only allowFrom filenames need
  // config facts, which can materialize channel runtimes even when no input exists.
  const accounts =
    !accountDiscoveryDeferred && files.some((filename) => filename.endsWith(ALLOW_FROM_SUFFIX))
      ? params.resolveAccounts?.()
      : undefined;
  const knownChannelIds = normalizeUniqueStringEntries([
    ...CHANNEL_IDS,
    ...configuredChannelIds,
    ...pairedChannelIds,
  ]).toSorted((left, right) => right.length - left.length || left.localeCompare(right));
  return {
    sourceDir: params.sourceDir,
    files,
    knownChannelIds,
    defaultAccountIds: { ...accounts?.defaultAccountIds },
    accountIds: Object.fromEntries(
      Object.entries(accounts?.accountIds ?? {}).map(([channel, accountIds]) => [
        channel,
        normalizeUniqueStringEntries(
          accountIds.map((accountId) => resolveAllowFromAccountId(accountId)),
        ),
      ]),
    ),
    accountDiscoveryDeferred,
    hasLegacy: files.length > 0,
  };
}
