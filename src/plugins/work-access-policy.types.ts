import type { GatewayAccessGrantTerminationResult } from "./gateway-access-policy.types.js";
import type { PluginJsonValue } from "./host-hook-json.js";

export type PluginWorkAccessLifetime<Facts extends PluginJsonValue> = Readonly<{
  version: 1;
  attach(facts: Readonly<Facts>): Readonly<{ signal: AbortSignal; assertActive(): void }>;
  stopLostAccess(
    losesAccess: (facts: Readonly<Facts>) => boolean,
    reason: "access-removed" | "access-reduced",
  ): Promise<GatewayAccessGrantTerminationResult>;
}>;
export type PluginWorkAccessPolicy<Facts extends PluginJsonValue> = Readonly<{
  version: 1;
  bindLifetime(lifetime: PluginWorkAccessLifetime<Facts>): void;
}>;
