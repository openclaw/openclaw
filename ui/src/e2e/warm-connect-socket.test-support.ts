type WarmConnectSocketEvent = {
  socket: number;
  atMs?: number;
  direction: "create" | "open" | "send" | "receive" | "close-request" | "close-event";
  type?: string;
  id?: string;
  method?: string;
  event?: string;
  ok?: boolean;
  errorCode?: string;
  code?: number;
  reason?: string;
};

declare global {
  interface Window {
    releaseWarmConnectIdentity?: () => void;
    warmConnectIdentityPending?: boolean;
    warmConnectExposure?: string[];
    releaseWarmHistory?: () => number;
    warmConnectSocketTrace?: {
      sockets: number;
      connects: number;
      closes: number;
      closeRequests: number;
      dropped: number;
      events: WarmConnectSocketEvent[];
    };
  }
}

export function installWarmConnectIdentityGate(): void {
  if (window !== window.top || sessionStorage.getItem("warm-connect-hold-identity") !== "1") {
    return;
  }
  const digest = crypto.subtle.digest.bind(crypto.subtle);
  const gate = Promise.withResolvers<void>();
  window.releaseWarmConnectIdentity = () => {
    sessionStorage.removeItem("warm-connect-hold-identity");
    gate.resolve();
  };
  crypto.subtle.digest = async (...args) => {
    if (args[1] instanceof ArrayBuffer && args[1].byteLength === 32) {
      window.warmConnectIdentityPending = true;
      await gate.promise;
    }
    return digest(...args);
  };
}

export function installWarmConnectSocketTrace(markers: string[]): void {
  let holding =
    window === window.top && sessionStorage.getItem("warm-connect-hold-identity") === "1";
  const delayed: (() => void)[] = [];
  window.releaseWarmHistory = () => {
    holding = false;
    const requests = delayed.splice(0);
    for (const send of requests) {
      send();
    }
    return requests.length;
  };
  const exposed = new Set<string>();
  const observe = (records: MutationRecord[]) => {
    const text = [document.title, document.body?.innerHTML];
    for (const record of records) {
      text.push(record.oldValue ?? "");
      for (const node of record.removedNodes) {
        text.push(node.textContent ?? "");
      }
    }
    for (const marker of markers) {
      if (text.some((part) => part?.includes(marker))) {
        exposed.add(marker);
      }
    }
  };
  const observer = new MutationObserver(observe);
  if (holding) {
    observer.observe(document, {
      subtree: true,
      childList: true,
      characterDataOldValue: true,
      attributeOldValue: true,
    });
  }
  const trace = {
    sockets: 0,
    connects: 0,
    closes: 0,
    closeRequests: 0,
    dropped: 0,
    events: [] as WarmConnectSocketEvent[],
  };
  window.warmConnectSocketTrace = trace;
  const record = (entry: WarmConnectSocketEvent) => {
    if (trace.events.length === 2048) {
      trace.events.shift();
      trace.dropped++;
    }
    trace.events.push({ ...entry, atMs: performance.now() });
  };
  const frame = (socket: number, direction: "send" | "receive", data: unknown) => {
    if (typeof data !== "string") {
      return undefined;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(data);
    } catch {
      return undefined;
    }
    if (typeof parsed !== "object" || parsed === null) {
      return undefined;
    }
    const value = parsed as Record<string, unknown>;
    if (
      holding &&
      direction === "receive" &&
      value.type === "res" &&
      typeof value.payload === "object" &&
      value.payload &&
      "type" in value.payload &&
      value.payload.type === "hello-ok"
    ) {
      observe(observer.takeRecords());
      observer.disconnect();
      window.warmConnectExposure ??= [...exposed];
    }
    const error =
      typeof value.error === "object" && value.error !== null
        ? (value.error as Record<string, unknown>)
        : undefined;
    if (direction === "send" && value.type === "req" && value.method === "connect") {
      trace.connects++;
    }
    record({
      socket,
      direction,
      ...(typeof value.type === "string" ? { type: value.type } : {}),
      ...(typeof value.id === "string" ? { id: value.id } : {}),
      ...(typeof value.method === "string" ? { method: value.method } : {}),
      ...(typeof value.event === "string" ? { event: value.event } : {}),
      ...(typeof value.ok === "boolean" ? { ok: value.ok } : {}),
      ...(typeof error?.code === "string" ? { errorCode: error.code } : {}),
    });
    return typeof value.method === "string" ? value.method : undefined;
  };
  window.WebSocket = new Proxy(window.WebSocket, {
    construct(Target, args) {
      const socket = Reflect.construct(Target, args) as WebSocket;
      const id = ++trace.sockets;
      record({ socket: id, direction: "create" });
      const send = socket.send.bind(socket);
      const close = socket.close.bind(socket);
      socket.send = (data) => {
        const method = frame(id, "send", data);
        if (
          holding &&
          method &&
          ["chat.startup", "chat.history", "sessions.messages.subscribe"].includes(method)
        ) {
          delayed.push(() => send(data));
          return;
        }
        send(data);
      };
      socket.close = (code, reason) => {
        trace.closeRequests++;
        record({ socket: id, direction: "close-request", code, reason });
        close(code, reason);
      };
      socket.addEventListener("open", () => record({ socket: id, direction: "open" }));
      socket.addEventListener("message", (event: MessageEvent) => frame(id, "receive", event.data));
      socket.addEventListener("close", (event: CloseEvent) => {
        trace.closes++;
        record({ socket: id, direction: "close-event", code: event.code, reason: event.reason });
      });
      return socket;
    },
  });
}
