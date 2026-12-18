import {
  emitChannelMessageSentHooks,
  type EmitChannelMessageSentHookParams,
} from "openclaw/plugin-sdk/outbound-echo-runtime";

type EmitSlackMessageSentHookParams = Omit<
  EmitChannelMessageSentHookParams,
  "channel" | "logPrefix" | "runId"
>;

export function emitSlackMessageSentHooks(params: EmitSlackMessageSentHookParams): void {
  emitChannelMessageSentHooks({
    ...params,
    channel: "slack",
    accountId: params.accountId ?? undefined,
  });
}
