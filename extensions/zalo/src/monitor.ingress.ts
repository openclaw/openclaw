import type { ZaloUpdate } from "./api.js";
import type { ZaloRuntimeEnv, ZaloStatusSink } from "./monitor.types.js";
import type { ZaloWebhookIngressLifecycle } from "./webhook-spool.js";

type StartZaloIngressParams = {
  accountId: string;
  runtime: ZaloRuntimeEnv;
  statusSink?: ZaloStatusSink;
  processUpdate: (
    update: ZaloUpdate,
    turnAdoptionLifecycle: ZaloWebhookIngressLifecycle,
  ) => Promise<void>;
};

// Both transports hand updates to the durable ingress so a running turn never blocks
// reading the next update (otherwise a /stop sent mid-turn waits for the turn to finish).
export async function startZaloIngress(params: StartZaloIngressParams) {
  const { accountId, runtime, statusSink, processUpdate } = params;
  const spool = await import("./webhook-spool.js");
  const ingress = spool.zaloWebhookIngressRuntime.createZaloWebhookIngress({
    accountId,
    runtime,
    deliver: async (update, turnAdoptionLifecycle) => {
      statusSink?.({ lastInboundAt: Date.now() });
      await processUpdate(update, turnAdoptionLifecycle);
    },
  });
  ingress.start();
  return {
    accept: ingress.accept,
    stop: ingress.stop,
    // Polling admits only; the ingress delivers per chat lane, so the poll loop keeps reading
    // while a turn runs and an abort text (/stop) is dispatched mid-turn.
    acceptPolled: async (result: unknown) => {
      try {
        await ingress.accept(JSON.stringify(result));
      } catch (err) {
        if (!(err instanceof spool.ZaloWebhookPayloadError)) {
          throw err;
        }
        runtime.error?.(
          `[${accountId}] Zalo polling skipped malformed update: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    },
  };
}
