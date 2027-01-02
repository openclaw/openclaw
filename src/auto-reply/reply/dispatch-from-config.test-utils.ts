import { dispatchReplyFromConfig } from "./dispatch-from-config.test-support.js";
import type { DispatchFromConfigParams } from "./dispatch-from-config.types.js";

export function dispatchTestReply(
  ctx: DispatchFromConfigParams["ctx"],
  cfg: DispatchFromConfigParams["cfg"],
  dispatcher: DispatchFromConfigParams["dispatcher"],
  replyResolver: DispatchFromConfigParams["replyResolver"],
  ...options: [replyOptions?: DispatchFromConfigParams["replyOptions"]]
) {
  return dispatchReplyFromConfig({
    ctx,
    cfg,
    dispatcher,
    replyResolver,
    ...(options.length ? { replyOptions: options[0] } : {}),
  });
}
