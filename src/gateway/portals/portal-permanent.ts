import type { ClosedPermanentPortal } from "../../../packages/gateway-protocol/src/index.js";
import type { GatewayPortalPermanentConfig } from "../../config/types.gateway.js";

/** A `gateway.portals.permanent` entry with its config name. */
export type PermanentPortalEntry = GatewayPortalPermanentConfig[string] & { name: string };

/** Config owns permanent portal metadata by app port. */
export function indexPermanentPortals(
  config: GatewayPortalPermanentConfig | undefined,
): Map<number, PermanentPortalEntry> {
  return new Map(
    Object.entries(config ?? {}).map(([name, entry]) => [entry.port, { name, ...entry }]),
  );
}

/** The `permanent` field of a portal summary; config icons ride on lists and change events alike. */
export function permanentPortalSummary(name: string, entry: PermanentPortalEntry | undefined) {
  return { name, ...(entry?.icon ? { icon: entry.icon } : {}) };
}

/** A closed permanent portal as `portal.list` reports it, so the Control UI can offer Reopen. */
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
