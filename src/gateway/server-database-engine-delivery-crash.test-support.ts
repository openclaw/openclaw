import fs from "node:fs/promises";
import type pg from "pg";
import { expect } from "vitest";
import type { InternalSessionEntry } from "../config/sessions/types.js";
import { openNodeSqliteDatabase } from "../infra/node-sqlite.js";
import { OUTBOUND_DELIVERY_QUEUE_NAME } from "../infra/outbound/delivery-queue-namespaces.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";
import type { OpenClawTestState } from "../test-utils/openclaw-test-state.js";

type Anchor = { storeId: string; namespace: string };

export async function readPostgresAnchor(
  state: OpenClawTestState,
  pathname = resolveOpenClawStateSqlitePath(state.env),
): Promise<Anchor | undefined> {
  try {
    await fs.stat(pathname);
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
      return undefined;
    }
    throw error;
  }
  using db = openNodeSqliteDatabase(pathname, { readOnly: true });
  const sqliteState = db.prepare(
    "SELECT name FROM sqlite_master WHERE name IN ('schema_meta', 'config_machine_state')",
  );
  expect(sqliteState.all()).toEqual([]);
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'openclaw_engine_anchor'").get()) {
    return undefined;
  }
  const rows = db.prepare("SELECT store_id, engine, schema FROM openclaw_engine_anchor").all();
  expect(rows).toHaveLength(1);
  const row = rows[0];
  expect(row?.engine).toBe("postgres");
  if (typeof row?.store_id !== "string" || typeof row.schema !== "string") {
    throw new Error("PostgreSQL bootstrap did not persist a complete anchor identity");
  }
  return { storeId: row.store_id, namespace: row.schema };
}

export function createDeliveryCrashReader(
  client: pg.Client,
  stateNamespace: string,
  agentNamespace: string,
  sessionKey: string,
  id: string,
) {
  const [state, agent] = [stateNamespace, agentNamespace].map(
    (namespace) => `"${namespace.replaceAll('"', '""')}"`,
  );
  return {
    readEntry: async (): Promise<InternalSessionEntry> => {
      const { rows } = await client.query<{ entry_json: string }>(
        `SELECT entry_json FROM ${agent}.session_nodes WHERE session_key = $1`,
        [sessionKey],
      );
      expect(rows).toHaveLength(1);
      return JSON.parse(rows[0]!.entry_json);
    },
    readQueue: async (entryId = id) => {
      return (
        await client.query<{ status: string; entry_json: string }>(
          `SELECT status, entry_json FROM ${state}.delivery_queue_entries WHERE queue_name = $1 AND id = $2`,
          [OUTBOUND_DELIVERY_QUEUE_NAME, entryId],
        )
      ).rows;
    },
  };
}

export function createDeliveryCrashPreload({
  window,
  id,
  serverUrl,
  observe = false,
  offset = 0,
}: {
  window: "receipt-before-ack" | "acceptance-before-receipt" | "response-lost";
  id: string;
  serverUrl: string;
  observe?: boolean;
  offset?: number;
}) {
  const identity = JSON.stringify(id);
  const receiptCommitted = window === "receipt-before-ack";
  const holdReply = !observe && window === "response-lost";
  let matches: string;
  if (observe) {
    matches = receiptCommitted
      ? `command?.type === "deliveryQueue.ack" && input?.id === ${identity}`
      : `command?.type === "deliveryQueue.finalizeFailure" &&
         JSON.parse(input.entry.entryJson).id === ${identity}`;
  } else if (window === "acceptance-before-receipt") {
    matches = `command?.type === "session.actor.deliverySettled" &&
      input?.settlement?.deliveryId === ${identity} && input.settlement.state === "delivered"`;
  } else if (window === "response-lost") {
    matches = `command?.type === "deliveryQueue.mutateOutbound" &&
      input?.id === ${identity} && input.kind === "fail"`;
  } else {
    matches = `command?.type === "deliveryQueue.ack" && input?.id === ${identity}`;
  }
  // Windows hold receipt/ACK requests or committed transport-failure replies.
  // Restart observes real terminal replies with one clock across Gateway threads.
  return `data:text/javascript,${encodeURIComponent(`
    import threads, { Worker, isMainThread } from "node:worker_threads";
    import { syncBuiltinESMExports } from "node:module";
    import { deserialize } from "node:v8";
    const now = Date.now.bind(Date);
    Date.now = () => now() + ${offset};
    threads.Worker = class extends Worker {
      constructor(url, options = {}) {
        super(url, { ...options, execArgv: [
          ...(options.execArgv ?? process.execArgv), "--import", import.meta.url,
        ] });
      }
    };
    syncBuiltinESMExports();
    if (isMainThread) {
      const post = Worker.prototype.postMessage;
      const emit = Worker.prototype.emit;
      let target;
      const report = () => fetch(${JSON.stringify(`${serverUrl}/${observe ? "recovered" : "held"}`)}, {
        method: "POST", body: JSON.stringify({ id: ${identity}, pid: process.pid })
      }).then((response) => { if (!response.ok) throw new Error("Boundary report failed"); });
      Worker.prototype.postMessage = function(request, ...rest) {
        if (request?.type === "execute") {
          const command = deserialize(request.input);
          const input = command?.input;
          if (${matches}) {
            ${
              observe || holdReply
                ? "target = { worker: this, requestId: request.id };"
                : "void report(); return;"
            }
          }
        }
        return Reflect.apply(post, this, [request, ...rest]);
      };
      Worker.prototype.emit = function(event, ...args) {
        const reply = args[0];
        if (target?.worker === this && event === "message" &&
            reply?.id === target.requestId && reply.ok === true
            ${observe && !receiptCommitted ? "&& reply.value instanceof Uint8Array && deserialize(reply.value) === true" : ""}) {
          target = undefined;
          void report();
          ${holdReply ? "return true;" : ""}
        }
        return Reflect.apply(emit, this, [event, ...args]);
      };
    }
  `)}`;
}
