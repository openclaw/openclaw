import {
  dispatchInboundMessageWithBufferedDispatcher,
  dispatchInboundMessageWithDispatcher,
} from "../dispatch.js";
import type {
  DispatchReplyWithBufferedBlockDispatcher,
  DispatchReplyWithDispatcher,
} from "./provider-dispatcher.types.js";

export type {
  DispatchReplyWithBufferedBlockDispatcher,
  DispatchReplyWithDispatcher,
} from "./provider-dispatcher.types.js";

function projectDispatchParams(params: Parameters<DispatchReplyWithDispatcher>[0]) {
  return {
    ctx: params.ctx,
    cfg: params.cfg,
    dispatcherOptions: params.dispatcherOptions,
    toolsAllow: params.toolsAllow,
    replyResolver: params.replyResolver,
    replyOptions: params.replyOptions,
  };
}

export const dispatchReplyWithBufferedBlockDispatcherCore: DispatchReplyWithBufferedBlockDispatcher =
  async (params) =>
    await dispatchInboundMessageWithBufferedDispatcher({
      ...projectDispatchParams(params),
      dispatchReplyFromConfig: params.dispatchReplyFromConfig,
    });

export const dispatchReplyWithDispatcherCore: DispatchReplyWithDispatcher = async (params) =>
  await dispatchInboundMessageWithDispatcher(projectDispatchParams(params));
