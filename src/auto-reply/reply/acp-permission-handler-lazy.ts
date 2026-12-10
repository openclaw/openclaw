import type { AcpPermissionHandler } from "@openclaw/acp-core/runtime/types";
import type { AcpPermissionHandlerParams } from "./acp-permission-handler.js";

/** Defers the plugin-approval stack while preserving one exact handler per turn. */
export function createLazyAcpPermissionHandler(
  params: AcpPermissionHandlerParams,
): AcpPermissionHandler {
  let handler: Promise<AcpPermissionHandler> | undefined;
  return async (request, context) => {
    handler ??= import("./acp-permission-handler.js").then(({ createAcpPermissionHandler }) =>
      createAcpPermissionHandler(params),
    );
    return (await handler)(request, context);
  };
}
