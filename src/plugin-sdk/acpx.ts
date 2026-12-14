import { getBoundLegacyPluginSdkResourceHost } from "../plugins/legacy-sdk-resource-host.js";
import type {
  PluginHookReplyDispatchContext,
  PluginHookReplyDispatchEvent,
  PluginHookReplyDispatchResult,
} from "../plugins/types.js";
import { createLazyRuntimeMethod, createLazyRuntimeModule } from "../shared/lazy-runtime.js";

export { ACPX_STALE_HANDLE, AcpRuntimeError, isAcpRuntimeError } from "../acp/runtime/errors.js";
export type { AcpRuntimeErrorCode } from "../acp/runtime/errors.js";
export {
  createToolsBridgeHost,
  type ToolsBridgeHost,
  type ToolsBridgeServer,
} from "../mcp/tools-bridge-host.js";
export {
  getAcpRuntimeBackend,
  registerAcpRuntimeBackend,
  requireAcpRuntimeBackend,
  unregisterAcpRuntimeBackend,
} from "../acp/runtime/registry.js";
export type {
  AcpRuntime,
  AcpRuntimeCapabilities,
  AcpRuntimeConfigOptionResult,
  AcpRuntimeDoctorReport,
  AcpRuntimeEnsureInput,
  AcpRuntimeEvent,
  AcpRuntimeHandle,
  AcpRuntimeStatus,
  AcpRuntimeTurn,
  AcpRuntimeTurnAttachment,
  AcpRuntimeTurnInput,
  AcpRuntimeTurnResult,
  AcpRuntimeTurnResultError,
  AcpSessionUpdateTag,
} from "@openclaw/acp-core/runtime/types";

const dispatch = createLazyRuntimeMethod(
  createLazyRuntimeModule(() => import("../auto-reply/reply/dispatch-acp-sdk.js")),
  (runtime) => runtime.tryDispatchAcpReplyHookCore,
);

export async function tryDispatchAcpReplyHook(
  event: PluginHookReplyDispatchEvent,
  ctx: PluginHookReplyDispatchContext,
): Promise<PluginHookReplyDispatchResult | void> {
  const host = getBoundLegacyPluginSdkResourceHost();
  return host
    ? host.invokeReplyDispatch((reply) => reply.tryDispatchAcpReplyHook(event, ctx))
    : dispatch(event, ctx);
}
