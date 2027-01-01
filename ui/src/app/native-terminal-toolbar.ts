import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { listen } from "../lib/reactive/listener.ts";

type ToolbarBridge = Pick<EventTarget, "addEventListener" | "removeEventListener"> & {
  postMessage(message: string): void;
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

function isToolbarBridge(value: unknown): value is ToolbarBridge {
  return (
    isRecord(value) &&
    typeof value.postMessage === "function" &&
    typeof value.addEventListener === "function" &&
    typeof value.removeEventListener === "function"
  );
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
  const bridge: unknown = Reflect.get(window, "OpenClawTerminalToolbar");
  if (!isToolbarBridge(bridge)) {
    return undefined;
  }
  const send = bridge.postMessage.bind(bridge);
  return {
    back: () => send("back"),
    setVisible: (visible) => send(visible ? "shown" : "hidden"),
    onHost: (listener) =>
      listen(bridge, "message", (event) => {
        if ("data" in event) {
          listener(readHost(event.data));
        }
      }),
  };
}
