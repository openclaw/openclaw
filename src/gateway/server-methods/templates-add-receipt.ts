import type {
  TemplatesAddStatusParams,
  TemplatesAddStatusResult,
} from "../../../packages/gateway-protocol/src/schema/templates.js";
import { DEDUPE_TTL_MS } from "../server-constants.js";
import type { DedupeEntry } from "../server-shared.js";
import type { GatewayRequestHandlerOptions } from "./types.js";

type Terminal = Extract<TemplatesAddStatusResult, { status: "settled" | "rejected" }>;

function receiptKey(scope: string, requestId: string, agentId: string) {
  return "templates.add:" + JSON.stringify([scope, requestId, agentId]);
}

/** Observation borrows the original response. It never joins, retries, or owns the write. */
export function captureTemplateAddReceipt({ client, context, req }: GatewayRequestHandlerOptions) {
  const scope = client?.recoveryScope;
  if (!scope) {
    return undefined;
  }
  const { dedupe } = context;
  let key: string | undefined;
  const running: DedupeEntry = {
    ts: Date.now(),
    ok: true,
    retainUntilSettled: true,
    payload: { status: "running" },
  };
  const bind = (agentId: string) => {
    if (key) {
      return;
    }
    key = receiptKey(scope, req.id, agentId);
    // Request IDs are transport correlations, not global operation IDs. If two
    // writes would share a receipt, neither result can be attributed safely.
    dedupe.set(
      key,
      dedupe.has(key) ? { ts: Date.now(), ok: true, payload: { status: "unknown" } } : running,
    );
  };
  return {
    bind,
    settle(outcome: Terminal) {
      if (outcome.status === "settled") {
        bind(outcome.result.agentId);
      }
      if (key && dedupe.get(key) === running) {
        dedupe.set(key, { ts: Date.now(), ok: true, payload: outcome });
      }
    },
    [Symbol.dispose]() {
      if (key && dedupe.get(key) === running) {
        dedupe.delete(key);
      }
    },
  };
}

export function readTemplateAddReceipt({
  client,
  context,
  params: { requestId, agentId },
}: Pick<GatewayRequestHandlerOptions, "client" | "context"> & {
  params: TemplatesAddStatusParams;
}) {
  const scope = client?.recoveryScope;
  const entry = scope ? context.dedupe.get(receiptKey(scope, requestId, agentId)) : undefined;
  return entry && (entry.retainUntilSettled || Date.now() - entry.ts <= DEDUPE_TTL_MS)
    ? entry.payload
    : { status: "unknown" };
}
