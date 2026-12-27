import type { AcpElicitationHandler } from "@openclaw/acp-core/runtime/types";
import type { AcpElicitationHandlerParams } from "./acp-elicitation-handler.js";

export function createLazyAcpElicitationHandler(
  params: AcpElicitationHandlerParams,
): AcpElicitationHandler {
  let handler: Promise<AcpElicitationHandler> | undefined;
  return async (request, context) => {
    handler ??= import("./acp-elicitation-handler.js").then(({ createAcpElicitationHandler }) =>
      createAcpElicitationHandler(params),
    );
    return (await handler)(request, context);
  };
}
