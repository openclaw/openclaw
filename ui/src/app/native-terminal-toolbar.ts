import { isRecord } from "@openclaw/normalization-core/record-coerce";

type ToolbarBridge = {
  postMessage(message: string): void;
  onmessage: ((event: { data: unknown }) => void) | null;
};

export type NativeTerminalHost = {
  gatewayName?: string;
  keyboardVisible?: boolean;
  choosesFiles?: boolean;
};

export type NativeTerminalToolbar = {
  back(): void;
  setVisible(visible: boolean): void;
  onHost(listener: (host: NativeTerminalHost) => void): () => void;
};

function toolbarBridge(): ToolbarBridge | undefined {
  const bridge: unknown = Reflect.get(window, "OpenClawTerminalToolbar");
  return typeof bridge === "object" &&
    bridge !== null &&
    "postMessage" in bridge &&
    typeof bridge.postMessage === "function"
    ? (bridge as ToolbarBridge) // SAFETY: Only the Android host defines this message port, checked above.
    : undefined;
}

function readHost(data: unknown): NativeTerminalHost {
  try {
    const host: unknown = typeof data === "string" ? JSON.parse(data) : undefined;
    return isRecord(host)
      ? {
          gatewayName: typeof host.gatewayName === "string" ? host.gatewayName : undefined,
          keyboardVisible: host.keyboardVisible === true,
          choosesFiles: host.choosesFiles === true,
        }
      : {};
  } catch {
    return {};
  }
}

export function nativeTerminalToolbar(): NativeTerminalToolbar | undefined {
  const bridge = toolbarBridge();
  if (!bridge) {
    return undefined;
  }
  const send = (message: string) => {
    // oxlint-disable-next-line unicorn/require-post-message-target-origin
    bridge.postMessage(message);
  };
  const receive = (handler: ToolbarBridge["onmessage"]) => {
    // oxlint-disable-next-line unicorn/prefer-add-event-listener
    bridge.onmessage = handler;
  };
  return {
    back: () => send("back"),
    setVisible: (visible) => send(visible ? "shown" : "hidden"),
    onHost: (listener) => {
      receive(({ data }) => listener(readHost(data)));
      return () => receive(null);
    },
  };
}
