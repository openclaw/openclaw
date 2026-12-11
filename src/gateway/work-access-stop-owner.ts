import type { ExecRequestOwner } from "../infra/exec-request-context.js";
import type { GatewayAccessGrantTerminationResult } from "../plugins/gateway-access-policy.types.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import type { GatewayRequestContext } from "./server-methods/types.js";

type Stop = (selection: {
  owners: readonly ExecRequestOwner[];
  stopReason: "access-removed" | "access-reduced" | "plugin-retired";
}) => Promise<GatewayAccessGrantTerminationResult>;
const owners = resolveGlobalSingleton(
  Symbol.for("openclaw.workAccessStopOwners"),
  () => new WeakMap<GatewayRequestContext, Stop>(),
);
export function bindWorkAccessStopOwner(context: GatewayRequestContext, stop: Stop): void {
  owners.set(context, stop);
}
export function readWorkAccessStopOwner(context: GatewayRequestContext): Stop | undefined {
  return owners.get(context);
}
