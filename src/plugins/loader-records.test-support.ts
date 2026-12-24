import { createPluginRecord } from "./loader-records.js";

export function createEnabledPluginRecord(
  id: string,
  source: string,
  origin: Parameters<typeof createPluginRecord>[0]["origin"],
  { configSchema = false }: { configSchema?: boolean } = {},
) {
  return createPluginRecord({ id, source, origin, enabled: true, configSchema });
}
