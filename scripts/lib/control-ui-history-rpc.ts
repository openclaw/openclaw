import type { Page, WebSocket } from "playwright";

export type HistoryRpc = {
  id: string;
  sessionKey: string;
  phase: string;
  branches?: number;
  activeLeaf?: string;
  activeHeadline?: string;
  method: string;
  sentAt: number;
  receivedAt?: number;
  closedAt?: number;
  disposedAt?: number;
  ok?: boolean;
  cursor: boolean;
  olderCursor?: boolean;
  messages?: number;
  responseBytes?: number;
};

export function trackHistoryRpc(
  page: Pick<Page, "on" | "off">,
  options: { sessionKeys: readonly string[]; trackBranches?: boolean },
) {
  let phase = "cold-open";
  const records: HistoryRpc[] = [];
  const pending = new Set<HistoryRpc>();
  const observers = new Map<WebSocket, () => void>();
  const observeSocket = (socket: WebSocket) => {
    // Request IDs belong to one connection; retired replies must not settle a replacement's ID.
    const socketPending = new Map<string, HistoryRpc>();
    const retire = (terminal: "closedAt" | "disposedAt") => {
      for (const record of socketPending.values()) {
        record[terminal] = Date.now();
        record.ok = false;
        pending.delete(record);
      }
      socketPending.clear();
    };
    const sent = ({ payload }: { payload: string | Buffer }) => {
      const frame = JSON.parse(payload.toString()) as {
        id?: unknown;
        method?: unknown;
        params?: Record<string, unknown>;
      };
      const params = frame.params ?? {};
      const initial = params.initialHistory as Record<string, unknown> | undefined;
      const branchRead = options.trackBranches && frame.method === "sessions.branches.list";
      const history = frame.method === "chat.history" || branchRead ? params : initial;
      if (
        typeof frame.id !== "string" ||
        !history ||
        !options.sessionKeys.includes(String(params.sessionKey ?? params.key))
      ) {
        return;
      }
      const record: HistoryRpc = {
        id: frame.id,
        sessionKey: String(params.sessionKey ?? params.key),
        phase,
        method: String(frame.method),
        sentAt: Date.now(),
        cursor: typeof history.cursor === "string",
      };
      records.push(record);
      socketPending.set(frame.id, record);
      pending.add(record);
    };
    const received = ({ payload }: { payload: string | Buffer }) => {
      const text = payload.toString();
      const frame = JSON.parse(text) as { id?: unknown; ok?: unknown; payload?: unknown };
      const record = typeof frame.id === "string" ? socketPending.get(frame.id) : undefined;
      if (!record || typeof frame.id !== "string") {
        return;
      }
      socketPending.delete(frame.id);
      pending.delete(record);
      const body = (frame.payload ?? {}) as Record<string, unknown>;
      const initial = body.initialHistory as Record<string, unknown> | undefined;
      const history = (
        record.method === "chat.history" ? body : (initial?.payload ?? {})
      ) as Record<string, unknown>;
      record.receivedAt = Date.now();
      record.ok = frame.ok === true;
      record.responseBytes = Buffer.byteLength(text);
      record.branches = Array.isArray(body.branches) ? body.branches.length : undefined;
      const active = Array.isArray(body.branches)
        ? body.branches.find((entry) => entry.active === true)
        : undefined;
      record.activeLeaf = active?.leafEntryId;
      record.activeHeadline = active?.headline;
      record.olderCursor = typeof history.olderCursor === "string";
      record.messages = Array.isArray(history.messages) ? history.messages.length : undefined;
    };
    const detach = () => {
      socket.off("framesent", sent);
      socket.off("framereceived", received);
      socket.off("close", closed);
      observers.delete(socket);
    };
    const closed = () => {
      // A retired connection cannot answer its requests or keep the live page busy.
      retire("closedAt");
      detach();
    };
    observers.set(socket, () => {
      retire("disposedAt");
      detach();
    });
    socket.on("framesent", sent);
    socket.on("framereceived", received);
    socket.on("close", closed);
  };
  page.on("websocket", observeSocket);
  return {
    records,
    inFlight: () => pending.size,
    dispose: () => {
      page.off("websocket", observeSocket);
      for (const detach of observers.values()) {
        detach();
      }
    },
    setPhase: (next: string) => {
      phase = next;
    },
  };
}
