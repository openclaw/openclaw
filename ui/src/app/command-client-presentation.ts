import type { CommandEntry } from "../../../packages/gateway-protocol/src/index.js";
import type { ApplicationContext } from "./context.ts";
import { readGatewayOperatorAccess } from "./operator-access.ts";

export type CommandClientPresentationAction = NonNullable<
  CommandEntry["clientPresentation"]
>["action"];

export async function dispatchCommandClientPresentation(
  context: ApplicationContext,
  action: CommandClientPresentationAction,
): Promise<boolean> {
  switch (action.kind) {
    case "device-pairing": {
      const gateway = context.gateway.snapshot;
      if (gateway.phase !== "connected" || !readGatewayOperatorAccess(gateway).canAdmin) {
        return false;
      }
      return context.overlays.openDevicePairSetup();
    }
    default: {
      action.kind satisfies never;
      return false;
    }
  }
}
