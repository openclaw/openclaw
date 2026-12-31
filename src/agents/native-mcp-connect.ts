import { SdkError, SdkErrorCode, type Transport } from "@modelcontextprotocol/client";
import {
  collectErrorGraphCandidates,
  readErrorCauses,
} from "@openclaw/normalization-core/error-coercion";
import { OpenClawStreamableHTTPClientTransport } from "./mcp-http-transport.js";
import { OpenClawStdioClientTransport } from "./mcp-stdio-transport.js";

type NativeMcpProbe = {
  canRestartLegacy(error: unknown): boolean;
  detach(): void;
};

function observeHttpProbe(transport: OpenClawStreamableHTTPClientTransport): NativeMcpProbe {
  let probing = false;
  const methods: {
    send: (
      this: OpenClawStreamableHTTPClientTransport,
      ...args: Parameters<Transport["send"]>
    ) => ReturnType<Transport["send"]>;
  } = transport;
  const originalSend = methods.send;
  const send: Transport["send"] = function (message, options) {
    probing = "method" in message && message.method === "server/discover";
    return originalSend.call(transport, message, options);
  };
  methods.send = send;
  return {
    canRestartLegacy(error) {
      if (!probing || transport.protocolVersion || transport.postRefused !== false) {
        return false;
      }
      return collectErrorGraphCandidates(error, readErrorCauses).some(
        (cause) =>
          (cause instanceof SdkError &&
            (cause.code === SdkErrorCode.EraNegotiationFailed ||
              cause.code === SdkErrorCode.RequestTimeout)) ||
          (cause instanceof DOMException && cause.name === "TimeoutError"),
      );
    },
    detach: () => {
      if (methods.send === send) {
        methods.send = originalSend;
      }
    },
  };
}

export function observeNativeMcpProbe(transport: OpenClawStdioClientTransport): NativeMcpProbe;
export function observeNativeMcpProbe(transport: Transport): NativeMcpProbe | undefined;
export function observeNativeMcpProbe(transport: Transport): NativeMcpProbe | undefined {
  if (transport instanceof OpenClawStreamableHTTPClientTransport) {
    return observeHttpProbe(transport);
  }
  if (!(transport instanceof OpenClawStdioClientTransport)) {
    return undefined;
  }
  let closeRequested = false;
  let spontaneousExit = false;
  let failedIo = false;
  let observing = true;
  const methods: {
    close: (this: OpenClawStdioClientTransport) => ReturnType<Transport["close"]>;
    send: (
      this: OpenClawStdioClientTransport,
      ...args: Parameters<Transport["send"]>
    ) => ReturnType<Transport["send"]>;
  } = transport;
  const originalClose = methods.close;
  const originalSend = methods.send;
  const close: typeof transport.close = function () {
    if (observing) {
      closeRequested = true;
    }
    return originalClose.call(transport);
  };
  const send: Transport["send"] = async function (message, options) {
    try {
      await originalSend.call(transport, message, options);
    } catch (error) {
      if (observing) {
        failedIo = true;
      }
      throw error;
    }
  };
  const onexit = () => {
    if (observing) {
      spontaneousExit = !closeRequested;
    }
  };
  const onerror = () => {
    if (observing) {
      failedIo = true;
    }
  };
  transport.close = close;
  transport.send = send;
  transport.addEventListener("exit", onexit);
  transport.addEventListener("error", onerror);
  return {
    canRestartLegacy(error: unknown): boolean {
      return (
        error instanceof SdkError &&
        error.code === SdkErrorCode.EraNegotiationFailed &&
        spontaneousExit &&
        !failedIo
      );
    },
    detach(): void {
      observing = false;
      if (transport.close === close) {
        transport.close = originalClose;
      }
      if (transport.send === send) {
        transport.send = originalSend;
      }
      transport.removeEventListener("exit", onexit);
      transport.removeEventListener("error", onerror);
    },
  };
}
