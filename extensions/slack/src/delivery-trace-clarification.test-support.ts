import { createSlackHttpRecorder } from "./delivery-trace.test-support.js";
import { registerSlackMessageEvents } from "./monitor/events/messages.js";
import { createSlackSystemEventTestHarness } from "./monitor/events/system-event-test-harness.js";
import { createSlackMessageHandler } from "./monitor/message-handler.js";
import { createInboundSlackTestContext } from "./monitor/message-handler/prepare.test-helpers.js";

export function createSlackClarificationIngress({
  storePath,
  channelId,
  userId,
  runtimeError,
}: {
  storePath: string;
  channelId: string;
  userId: string;
  runtimeError: ReturnType<typeof createInboundSlackTestContext>["runtime"]["error"];
}) {
  const { client, requests } = createSlackHttpRecorder();
  const ingress = createSlackSystemEventTestHarness();
  const ctx = createInboundSlackTestContext({
    app: Object.assign(ingress.ctx.app, { client }),
    cfg: {
      session: { store: storePath },
      messages: { ackReactionScope: "off", inbound: { debounceMs: 0 } },
      channels: {
        slack: {
          replyToMode: "off",
          streaming: { mode: "progress", progress: { style: "compact" } },
        },
      },
    },
  });
  ctx.readRuntimeContext = async () => ctx;
  ctx.isRuntimePolicyCurrent = () => true;
  ctx.resolveChannelName = async () => ({ name: "general", type: "channel" });
  ctx.resolveUserName = async (id) => ({ name: id });
  ctx.runtime.error = runtimeError;
  const handle = createSlackMessageHandler({ ctx });
  registerSlackMessageEvents({
    ctx,
    handleSlackMessage: (event, opts) => handle(event, { ...opts, awaitDispatch: true }),
  });
  const send = (text: string, ts: string, threadTs?: string) =>
    ingress.getHandler("message")!({
      body: { api_app_id: "A1", team_id: "T1" },
      event: {
        type: "message",
        channel: channelId,
        channel_type: "channel",
        user: userId,
        text: `<@B1> ${text}`,
        ts,
        thread_ts: threadTs,
      },
    });
  return { client, requests, send };
}
