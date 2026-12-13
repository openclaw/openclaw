import type { PreparedGatewayModelCatalog } from "../server-model-catalog.types.js";
import type { GatewayRequestContext } from "./types.js";

export async function readPreparedServerMethodModelCatalog(
  context: GatewayRequestContext,
  options?: { agentId?: string; includeSessionRowPolicy?: boolean },
): Promise<PreparedGatewayModelCatalog | undefined> {
  try {
    return await context.readPreparedGatewayModelCatalog?.(options);
  } catch {
    return undefined;
  }
}

export async function readPreparedServerMethodModelCatalogs(
  context: GatewayRequestContext,
  agentIds: readonly string[],
  options?: { includeSessionRowPolicy?: boolean },
): Promise<Map<string, PreparedGatewayModelCatalog | undefined>> {
  const catalogs = new Map<string, PreparedGatewayModelCatalog | undefined>();
  if (!context.readPreparedGatewayModelCatalogBatch) {
    for (const agentId of agentIds) {
      catalogs.set(
        agentId,
        await readPreparedServerMethodModelCatalog(context, { ...options, agentId }),
      );
    }
    return catalogs;
  }
  try {
    const results = await context.readPreparedGatewayModelCatalogBatch(agentIds, options);
    agentIds.forEach((agentId, index) => {
      const result = results[index];
      catalogs.set(agentId, result?.status === "fulfilled" ? result.value : undefined);
    });
  } catch {
    for (const agentId of agentIds) {
      catalogs.set(agentId, undefined);
    }
  }
  return catalogs;
}
