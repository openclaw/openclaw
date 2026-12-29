import type { ClosedPermanentPortal } from "../../../packages/gateway-protocol/src/index.js";
import type { GatewayPortalPermanentConfig } from "../../config/types.gateway.js";

export type PermanentPortalEntry = GatewayPortalPermanentConfig[string] & { name: string };

export function indexPermanentPortals(
  config: GatewayPortalPermanentConfig | undefined,
): Map<number, PermanentPortalEntry> {
  return new Map(
    Object.entries(config ?? {}).map(([name, entry]) => [entry.port, { name, ...entry }]),
  );
}

export function permanentPortalSummary(name: string, entry: PermanentPortalEntry | undefined) {
  return { name, ...(entry?.icon ? { icon: entry.icon } : {}) };
}

export function closedPermanentPortal(
  port: number,
  entry: PermanentPortalEntry | undefined,
): ClosedPermanentPortal[] {
  return entry
    ? [
        {
          name: entry.name,
          title: entry.title ?? `Port ${port}`,
          port,
          ...(entry.description ? { description: entry.description } : {}),
          ...(entry.icon ? { icon: entry.icon } : {}),
        },
      ]
    : [];
}
