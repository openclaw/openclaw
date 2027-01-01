import type { PluginRecord } from "./registry-types.js";

export function pluginHandsOverTurns(
  record: Pick<PluginRecord, "turnHandover" | "generationOverlap"> | undefined,
): boolean {
  return record?.turnHandover === true && record.generationOverlap !== true;
}
