import { Option } from "commander";
import { listChannelCatalogEntries } from "../../plugins/channel-catalog-registry.js";
import type {
  PluginPackageChannel,
  PluginPackageChannelCliOption,
} from "../../plugins/manifest.js";
import { dedupeByKey } from "../../shared/dedupe-by-key.js";
import { listRawChannelPluginCatalogEntries } from "./catalog.js";

export type ChannelSetupCliOptionValueMetadata = {
  longFlag: string;
  valueType: NonNullable<PluginPackageChannelCliOption["valueType"]>;
};

function channelCliOptionSwitchKey(flags: string): string {
  const option = new Option(flags);
  return option.long ?? option.short ?? option.flags;
}

function compareChannels(left: PluginPackageChannel, right: PluginPackageChannel): number {
  const leftOrder = left.order ?? Number.MAX_SAFE_INTEGER;
  const rightOrder = right.order ?? Number.MAX_SAFE_INTEGER;
  return leftOrder === rightOrder
    ? (left.id ?? "").localeCompare(right.id ?? "")
    : leftOrder - rightOrder;
}

function channelSetupOptions(channel: PluginPackageChannel): PluginPackageChannelCliOption[] {
  if (channel.setup) {
    return channel.setup.fields.map((field) => field.cli);
  }
  return [...(channel.cliAddOptions ?? [])];
}

export function resolveChannelSetupCliOptionMetadata(
  channelId?: string,
  params: { includeAll?: boolean } = {},
) {
  const bundledChannels = listChannelCatalogEntries({ origin: "bundled" })
    .map((entry) => entry.channel)
    .toSorted(compareChannels);
  const catalogChannels = listRawChannelPluginCatalogEntries({
    excludeWorkspace: true,
    excludeOrigins: ["bundled"],
  })
    .flatMap((entry) => (entry.channel ? [entry.channel] : []))
    .toSorted(compareChannels);
  const orderedChannels = [...bundledChannels, ...catalogChannels];
  const normalizedChannelId = channelId?.trim().toLowerCase();
  const selectedChannel = normalizedChannelId
    ? (orderedChannels.find((channel) => channel.id?.toLowerCase() === normalizedChannelId) ??
      orderedChannels.find((channel) =>
        channel.aliases?.some((alias) => alias.toLowerCase() === normalizedChannelId),
      ))
    : undefined;
  const channels = params.includeAll ? orderedChannels : selectedChannel ? [selectedChannel] : [];
  const optionCandidates = channels.flatMap(channelSetupOptions);
  const options = dedupeByKey(optionCandidates, (option) =>
    channelCliOptionSwitchKey(option.flags),
  );
  const valueMetadataByAttributeName = new Map<string, ChannelSetupCliOptionValueMetadata>();
  if (selectedChannel && !selectedChannel.setup) {
    for (const option of selectedChannel.cliAddOptions ?? []) {
      if (!option.valueType) {
        continue;
      }
      const commanderOption = new Option(option.flags);
      valueMetadataByAttributeName.set(commanderOption.attributeName(), {
        longFlag: commanderOption.long ?? option.flags,
        valueType: option.valueType,
      });
    }
  }

  return { options, optionCandidates, selectedChannel, valueMetadataByAttributeName };
}

export function channelOmitsEnvBackedSetupOption(channelId?: string): boolean {
  const { selectedChannel } = resolveChannelSetupCliOptionMetadata(channelId);
  if (!selectedChannel?.setup) {
    return false;
  }
  return !selectedChannel.setup.fields.some(
    (field) => channelCliOptionSwitchKey(field.cli.flags) === "--use-env",
  );
}
