type WarmConnectPrivacyObservation = {
  transcript: boolean;
  title: boolean;
  sidebar: boolean;
  link: boolean;
};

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
    releaseWarmConnectIdentity?: () => WarmConnectPrivacyObservation;
    readWarmConnectPrivacy?: () => WarmConnectPrivacyObservation;
    warmConnectIdentityPending?: boolean;
    warmConnectHeldHistoryResponses?: number;
    releaseWarmConnectHistory?: () => void;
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
  const input = JSON.parse(sessionStorage.getItem("warm-connect-private-fixture") ?? "null") as {
    sidebarKey: string;
    sidebarTitle: string;
    title: string;
  };
  const observed: WarmConnectPrivacyObservation = {
    transcript: false,
    title: false,
    sidebar: false,
    link: false,
  };
  const inspectText = (text: string | null) => {
    observed.transcript ||= text?.includes("Cached warm connection transcript.") ?? false;
    observed.title ||= text?.includes(input.title) ?? false;
    observed.sidebar ||= text?.includes(input.sidebarTitle) ?? false;
    observed.link ||= text?.includes("Linked mission") ?? false;
  };
  const inspect = (node: Node) => {
    inspectText(node.textContent);
    if (node instanceof Element) {
      const elements = [node, ...node.querySelectorAll("[data-session-key], a[href]")];
      for (const element of elements) {
        observed.sidebar ||=
          element.matches(".sidebar-recent-session[data-session-key]") &&
          element.getAttribute("data-session-key") === input.sidebarKey;
        observed.link ||= element.getAttribute("href") === "/chat/main/3c4d5e6f";
      }
    }
  };
  const process = (records: MutationRecord[]) => {
    for (const record of records) {
      inspectText(record.oldValue);
      observed.link ||=
        record.attributeName === "href" && record.oldValue === "/chat/main/3c4d5e6f";
      observed.sidebar ||=
        record.attributeName === "data-session-key" &&
        record.oldValue === input.sidebarKey &&
        record.target instanceof Element &&
        record.target.matches(".sidebar-recent-session");
      inspect(record.target);
      for (const node of [...record.addedNodes, ...record.removedNodes]) {
        inspect(node);
      }
    }
    inspectText(document.title);
    if (document.documentElement) {
      inspect(document.documentElement);
    }
  };
  const observer = new MutationObserver(process);
  observer.observe(document, {
    subtree: true,
    childList: true,
    characterData: true,
    characterDataOldValue: true,
    attributes: true,
    attributeOldValue: true,
  });
  window.readWarmConnectPrivacy = () => {
    process(observer.takeRecords());
    return { ...observed };
  };
  const identity = JSON.parse(localStorage.getItem("openclaw-device-identity-v1") ?? "null") as {
    publicKey: string;
  };
  const publicKey = Uint8Array.from(
    atob(identity.publicKey.replaceAll("-", "+").replaceAll("_", "/")),
    (character) => character.charCodeAt(0),
  );
  const digest = crypto.subtle.digest.bind(crypto.subtle);
  const gate = Promise.withResolvers<void>();
  window.releaseWarmConnectIdentity = () => {
    const result = window.readWarmConnectPrivacy!();
    observer.disconnect();
    sessionStorage.removeItem("warm-connect-hold-identity");
    sessionStorage.removeItem("warm-connect-private-fixture");
    gate.resolve();
    return result;
  };
  crypto.subtle.digest = async (algorithm, data) => {
    const bytes =
      data instanceof ArrayBuffer
        ? new Uint8Array(data)
        : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    if (
      (typeof algorithm === "string" ? algorithm : algorithm.name) === "SHA-256" &&
      bytes.length === publicKey.length &&
      bytes.every((value, index) => value === publicKey[index])
    ) {
      window.warmConnectIdentityPending = true;
      await gate.promise;
    }
    return digest(algorithm, data);
  };
}

export function installWarmConnectSocketTrace(): void {
  let holdHistory =
    window === window.top && sessionStorage.getItem("warm-connect-hold-identity") === "1";
  const historyRequests = new Set<string>();
  const heldHistory: Array<{ socket: WebSocket; data: string; origin: string }> = [];
  let replaying = false;
  window.warmConnectHeldHistoryResponses = 0;
  window.releaseWarmConnectHistory = () => {
    holdHistory = false;
    replaying = true;
    for (const { socket, data, origin } of heldHistory.splice(0)) {
      socket.dispatchEvent(new MessageEvent("message", { data, origin }));
    }
    replaying = false;
  };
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
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(data);
    } catch {
      return;
    }
    if (typeof parsed !== "object" || parsed === null) {
      return;
    }
    const value = parsed as Record<string, unknown>;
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
  };
  window.WebSocket = new Proxy(window.WebSocket, {
    construct(Target, args) {
      const socket = Reflect.construct(Target, args) as WebSocket;
      const id = ++trace.sockets;
      record({ socket: id, direction: "create" });
      const send = socket.send.bind(socket);
      const close = socket.close.bind(socket);
      socket.send = (data) => {
        if (holdHistory && typeof data === "string") {
          const request = JSON.parse(data) as { type?: string; id?: string; method?: string };
          if (
            request.type === "req" &&
            request.id &&
            ["chat.startup", "chat.history", "sessions.messages.subscribe"].includes(
              request.method ?? "",
            )
          ) {
            historyRequests.add(request.id);
          }
        }
        frame(id, "send", data);
        send(data);
      };
      socket.close = (code, reason) => {
        trace.closeRequests++;
        record({ socket: id, direction: "close-request", code, reason });
        close(code, reason);
      };
      socket.addEventListener("open", () => record({ socket: id, direction: "open" }));
      socket.addEventListener("message", (event: MessageEvent) => {
        if (replaying) {
          return;
        }
        frame(id, "receive", event.data);
        if (!holdHistory || typeof event.data !== "string") {
          return;
        }
        const response: unknown = JSON.parse(event.data);
        const responseId = Array.isArray(response)
          ? response[0] === "session-reply-parts-v1"
            ? response[1]
            : undefined
          : typeof response === "object" &&
              response !== null &&
              "type" in response &&
              response.type === "res" &&
              "id" in response
            ? response.id
            : undefined;
        if (typeof responseId === "string" && historyRequests.has(responseId)) {
          event.stopImmediatePropagation();
          heldHistory.push({ socket, data: event.data, origin: event.origin });
          window.warmConnectHeldHistoryResponses!++;
        }
      });
      socket.addEventListener("close", (event: CloseEvent) => {
        trace.closes++;
        record({ socket: id, direction: "close-event", code: event.code, reason: event.reason });
      });
      return socket;
    },
  });
}
