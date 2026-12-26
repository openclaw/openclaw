import type { ChannelId } from "../../channel-id.types.js";
import { getSurfaceContractRegistryShardIds } from "./surface-contract-registry.js";

type PluginContractRef = {
  id: ChannelId;
};

export function getPluginContractRegistryShardRefs(params: {
  shardIndex: number;
  shardCount: number;
}): PluginContractRef[] {
  return getSurfaceContractRegistryShardIds(params).map((id) => ({ id }));
}
