import { AsyncLocalStorage } from "node:async_hooks";
import { channel } from "node:diagnostics_channel";
import type { DiagnosticsChannel } from "undici";
import { getPluginExecutionFrame } from "../../plugins/plugin-instance-invocation.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";

const families = ["provider", "web-fetch", "media", "mcp", "plugin", "other"] as const;
export type OutboundHttpFamily = (typeof families)[number];

type BodyCounts = { family: OutboundHttpFamily; requests: number; bytes: number; chunks: number };
const state = resolveGlobalSingleton<{
  context: AsyncLocalStorage<OutboundHttpFamily>;
  totals: BodyCounts[];
  observers: number;
  stop?: () => void;
}>(Symbol.for("openclaw.outboundHttpBodyMetrics"), () => ({
  context: new AsyncLocalStorage<OutboundHttpFamily>(),
  totals: families.map((family) => ({ family, requests: 0, bytes: 0, chunks: 0 })),
  observers: 0,
}));

export function withOutboundHttpFamily<T>(
  family: OutboundHttpFamily | undefined,
  fetch: () => T,
): T {
  return state.observers && family ? state.context.run(family, fetch) : fetch();
}

export function resolveOutboundHttpFamily(): OutboundHttpFamily | undefined {
  if (!state.observers) {
    return undefined;
  }
  return (
    state.context.getStore() ?? (getPluginExecutionFrame()?.runtimePluginId ? "plugin" : undefined)
  );
}

/** Process totals, borrowed synchronously by the stall monitor and the exporter. */
export function getOutboundHttpBodyMetrics(): readonly Readonly<BodyCounts>[] {
  return state.totals;
}

export function observeOutboundHttpBodies(): () => void {
  if (++state.observers === 1) {
    const byFamily = new Map(state.totals.map((total) => [total.family, total]));
    const other = byFamily.get("other")!;
    // The creation event captures the caller's context. Body events later run in socket context.
    const requests = new WeakMap<DiagnosticsChannel.Request, typeof other>();
    const onRequest = (message: unknown) => {
      // SAFETY: Undici publishes a RequestCreateMessage on this channel.
      const { request } = message as DiagnosticsChannel.RequestCreateMessage;
      if (request.method === "CONNECT") {
        return;
      }
      const family = resolveOutboundHttpFamily();
      const total = (family && byFamily.get(family)) || other;
      total.requests++;
      requests.set(request, total);
    };
    const onChunk = (message: unknown) => {
      // SAFETY: Undici publishes a RequestBodyChunkReceivedMessage on this channel.
      const { request, chunk } = message as DiagnosticsChannel.RequestBodyChunkReceivedMessage;
      const total = requests.get(request);
      if (total) {
        total.chunks++;
        total.bytes += chunk.byteLength;
      }
    };
    const create = channel("undici:request:create");
    const body = channel("undici:request:bodyChunkReceived");
    create.subscribe(onRequest);
    body.subscribe(onChunk);
    state.stop = () => {
      create.unsubscribe(onRequest);
      body.unsubscribe(onChunk);
    };
  }
  let active = true;
  return () => {
    if (active) {
      active = false;
      if (--state.observers === 0) {
        state.stop?.();
        state.stop = undefined;
      }
    }
  };
}
