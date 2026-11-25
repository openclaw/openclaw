import type { lookup as dnsLookupCb } from "node:dns";
import { runExec } from "openclaw/plugin-sdk/process-runtime";
import { isWSL2Sync } from "openclaw/plugin-sdk/runtime-env";
import { formatErrorMessage } from "openclaw/plugin-sdk/security-runtime";
import { asOptionalRecord, readStringField } from "openclaw/plugin-sdk/string-coerce-runtime";
import { rawDataToString } from "openclaw/plugin-sdk/webhook-ingress";
import { WebSocket } from "openclaw/plugin-sdk/websocket-runtime";
import type { Browser, ConnectOverCDPTransport } from "playwright-core";
import { isLoopbackHost, isWebSocketUrl, openCdpWebSocket } from "./cdp.helpers.js";
import { resolveBrowserEngine } from "./engines/registry.js";
import type { BrowserEngineId } from "./engines/types.js";
import { getPlaywrightCore } from "./playwright-core.runtime.js";
type CdpSocketLookup = typeof dnsLookupCb;
// Playwright allocates positive command IDs and reserves -9999 for Browser.close.
// Keep transport-owned replies below that range so Playwright never consumes them.
const FIRST_INTERNAL_COMMAND_ID = -10_000;

// Playwright's browser-root handler requires browserContextId for non-browser targets.
// Release only those root targets; nested sessions belong to Playwright's frame handler.
function contextlessTargetParams(
  message: Record<string, unknown>,
): Record<string, unknown> | undefined {
  if (readStringField(message, "method") !== "Target.attachedToTarget") {
    return undefined;
  }
  const params = asOptionalRecord(message.params);
  const targetInfo = asOptionalRecord(params?.targetInfo);
  if (
    readStringField(message, "sessionId") ||
    readStringField(targetInfo, "type") === "browser" ||
    readStringField(targetInfo, "browserContextId")
  ) {
    return undefined;
  }
  return params ?? {};
}

type CdpTransportOptions = {
  timeout: number;
  headers: Record<string, string>;
  lookup?: CdpSocketLookup;
  resolveWebSocketUrl?: () => Promise<string | undefined>;
  preparedTransport?: ConnectOverCDPTransport;
  engine?: BrowserEngineId;
};

async function openCdpTransportSocket(
  connectionUrl: string,
  opts: CdpTransportOptions,
): Promise<ConnectOverCDPTransport> {
  const resolvedConnectionUrl = isWebSocketUrl(connectionUrl)
    ? connectionUrl
    : await opts.resolveWebSocketUrl?.();
  if (!resolvedConnectionUrl) {
    throw new Error("CDP endpoint did not expose a usable WebSocket URL.");
  }
  const ws = openCdpWebSocket(resolvedConnectionUrl, {
    headers: opts.headers,
    handshakeTimeoutMs: opts.timeout,
    lookup: opts.lookup,
    playwrightTransportDefaults: true,
  });
  try {
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", reject);
      ws.once("close", () => reject(new Error("CDP socket closed")));
    });
  } catch (error) {
    ws.close();
    throw error;
  }
  const wire: ConnectOverCDPTransport = {
    send: (message) => ws.send(JSON.stringify(message)),
    close: () => {
      ws.close();
      const timer = setTimeout(() => {
        if (ws.readyState !== WebSocket.CLOSED) {
          ws.terminate();
        }
      }, 100);
      timer.unref?.();
    },
  };
  ws.on("message", (raw) => {
    try {
      const parsed = asOptionalRecord(JSON.parse(rawDataToString(raw)));
      if (!parsed) {
        wire.close();
        return;
      }
      wire.onmessage?.(parsed);
    } catch {
      wire.close();
    }
  });
  ws.on("close", () => wire.onclose?.("CDP socket closed"));
  ws.on("error", (error) => wire.onclose?.(formatErrorMessage(error)));
  return wire;
}

export async function connectOverCdpTransport(
  connectionUrl: string,
  opts: CdpTransportOptions,
): Promise<Browser> {
  const normalizer = resolveBrowserEngine(opts.engine).createCdpNormalizer?.();
  const translateLocalDownloads =
    !opts.preparedTransport && isWSL2Sync() && isLoopbackHost(new URL(connectionUrl).hostname);
  let versionCommandId: number | undefined;
  let windowsBrowser = false;
  const wire = opts.preparedTransport ?? (await openCdpTransportSocket(connectionUrl, opts));
  try {
    let onMessage: ((message: object) => void) | undefined;
    let onClose: ((reason?: string) => void) | undefined;
    const pendingMessages: object[] = [];
    let pendingCloseReason: string | undefined;
    let transportClosed = false;
    let closingReason: string | undefined;
    let transportCloseScheduled = false;
    let nextInternalCommandId = FIRST_INTERNAL_COMMAND_ID;
    const pendingContextlessTargetResumes = new Map<number, string>();
    const notifyTransportClosed = (reason: string) => {
      if (transportClosed) {
        return;
      }
      transportClosed = true;
      normalizer?.clear();
      if (onClose) {
        onClose(reason);
        return;
      }
      pendingCloseReason = reason;
    };
    const scheduleTransportClosed = (reason: string) => {
      if (transportClosed || transportCloseScheduled) {
        return;
      }
      transportCloseScheduled = true;
      setImmediate(() => {
        transportCloseScheduled = false;
        notifyTransportClosed(reason);
      });
    };
    const closeTransportSocket = (reason = "CDP socket closed") => {
      closingReason = reason;
      normalizer?.clear();
      // Borrowed streams close only after the real owner acknowledges native cleanup.
      wire.close();
    };
    const sendInternalCommand = (
      method: string,
      params: Record<string, unknown> | undefined,
      sessionId?: string,
    ): number => {
      const id = nextInternalCommandId--;
      wire.send({ id, method, ...(params ? { params } : {}), sessionId });
      return id;
    };
    const releaseContextlessTarget = (params: Record<string, unknown>) => {
      const sessionId = readStringField(params, "sessionId");
      if (!sessionId) {
        // A root attach without a session cannot use the session command path.
        // Consume only that malformed event so Playwright cannot crash before the
        // shared browser transport handles the next valid message.
        return;
      }
      // Chrome dispatches session and root commands independently. Wait for the
      // resume response before detach so the hidden target cannot stay paused.
      const resumeId = sendInternalCommand("Runtime.runIfWaitingForDebugger", undefined, sessionId);
      pendingContextlessTargetResumes.set(resumeId, sessionId);
    };
    const scheduleMessage = (message: object) => {
      setImmediate(() => {
        if (transportClosed || closingReason) {
          return;
        }
        if (!onMessage) {
          pendingMessages.push(message);
          return;
        }
        try {
          void Promise.resolve(onMessage(message)).catch((error: unknown) => {
            closeTransportSocket(formatErrorMessage(error));
          });
        } catch (error) {
          closeTransportSocket(formatErrorMessage(error));
        }
      });
    };
    const transport: ConnectOverCDPTransport = {
      send: (message) => {
        if (closingReason || transportClosed) {
          throw new Error("CDP transport closed");
        }
        const command = asOptionalRecord(message);
        const id = command?.id;
        const method = readStringField(command, "method");
        if (translateLocalDownloads && method === "Browser.getVersion" && typeof id === "number") {
          versionCommandId = id;
        }
        if (windowsBrowser && method === "Browser.setDownloadBehavior") {
          const params = asOptionalRecord(command?.params);
          const downloadPath = readStringField(params, "downloadPath");
          if (downloadPath) {
            // Windows Chrome cannot write to a WSL path; Playwright keeps reading and
            // cleaning up the original directory. Without wslpath, send it unchanged.
            void runExec("wslpath", ["-w", downloadPath], 1000)
              .then(
                ({ stdout }) => ({
                  ...command,
                  params: { ...params, downloadPath: stdout.trim() || downloadPath },
                }),
                () => message,
              )
              .then((next) => {
                if (!closingReason && !transportClosed) {
                  wire.send(normalizer?.send(next) ?? next);
                }
              })
              .catch((error: unknown) => closeTransportSocket(formatErrorMessage(error)));
            return;
          }
        }
        try {
          wire.send(normalizer?.send(message) ?? message);
        } catch (error) {
          closeTransportSocket(formatErrorMessage(error));
          throw error;
        }
      },
      close: () => {
        closeTransportSocket();
      },
      get onmessage() {
        return onMessage;
      },
      set onmessage(handler) {
        onMessage = handler;
        if (!handler) {
          return;
        }
        while (pendingMessages.length > 0) {
          const pending = pendingMessages.shift();
          if (pending) {
            scheduleMessage(pending);
          }
        }
      },
      get onclose() {
        return onClose;
      },
      set onclose(handler) {
        onClose = handler;
        if (handler && pendingCloseReason !== undefined) {
          const reason = pendingCloseReason;
          pendingCloseReason = undefined;
          handler(reason);
        }
      },
    };
    Object.assign(wire, {
      onmessage: (message: object) => {
        try {
          const received = asOptionalRecord(message);
          if (!received) {
            closeTransportSocket();
            return;
          }
          const parsed = normalizer ? normalizer.receive(received) : received;
          if (!parsed) {
            return;
          }
          const id = parsed.id;
          if (typeof id === "number" && id <= FIRST_INTERNAL_COMMAND_ID) {
            const targetSessionId = pendingContextlessTargetResumes.get(id);
            if (targetSessionId) {
              pendingContextlessTargetResumes.delete(id);
              sendInternalCommand("Target.detachFromTarget", { sessionId: targetSessionId });
            }
            return;
          }
          if (versionCommandId !== undefined && id === versionCommandId) {
            versionCommandId = undefined;
            windowsBrowser =
              readStringField(asOptionalRecord(parsed.result), "userAgent")?.includes(
                "Windows NT",
              ) ?? false;
          }
          const contextlessParams = contextlessTargetParams(parsed);
          if (contextlessParams) {
            releaseContextlessTarget(contextlessParams);
            return;
          }
          scheduleMessage(parsed);
        } catch {
          closeTransportSocket();
        }
      },
      onclose: (reason?: string) =>
        scheduleTransportClosed(closingReason ?? reason ?? "CDP socket closed"),
    });
    return await getPlaywrightCore().chromium.connectOverCDP(transport, { timeout: opts.timeout });
  } catch (error) {
    normalizer?.clear();
    wire.close();
    throw error;
  }
}
