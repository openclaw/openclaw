import type { lookup as dnsLookupCb } from "node:dns";
import fs from "node:fs";
import path from "node:path";
import { runExec } from "openclaw/plugin-sdk/process-runtime";
import { isWSL2Sync } from "openclaw/plugin-sdk/runtime-env";
import { formatErrorMessage } from "openclaw/plugin-sdk/security-runtime";
import { asOptionalRecord, readStringField } from "openclaw/plugin-sdk/string-coerce-runtime";
import { resolvePreferredOpenClawTmpDir } from "openclaw/plugin-sdk/temp-path";
import { rawDataToString } from "openclaw/plugin-sdk/webhook-ingress";
import { WebSocket } from "openclaw/plugin-sdk/websocket-runtime";
import type { Browser, ConnectOverCDPTransport } from "playwright-core";
import { cdpNetworkLogs, createCdpNetworkLog } from "./cdp-network-log.js";
import {
  createCdpObservationSources,
  runWithBrowserObservationSource,
} from "./cdp-observation-source.js";
import { isLoopbackHost, isWebSocketUrl, openCdpWebSocket } from "./cdp.helpers.js";
import { resolveBrowserEngine } from "./engines/registry.js";
import type { BrowserEngineId } from "./engines/types.js";
import { getPlaywrightCore } from "./playwright-core.runtime.js";
type CdpSocketLookup = typeof dnsLookupCb;
const FIRST_INTERNAL_COMMAND_ID = -10_000;
const MAX_DIAGNOSTIC_TARGETS = 3;
const MAX_DIAGNOSTIC_TARGET_ID_CHARS = 128;

export class UnresponsiveCdpTargetError extends Error {
  constructor(targetIds: string[]) {
    const targets = targetIds.map((targetId) => JSON.stringify(targetId)).join(", ");
    const suffix = targetIds.length === 1 ? "" : "s";
    super(
      `Playwright connection timed out while page target${suffix} ${targets} did not respond during initialization. Close the target in the browser or provider dashboard, then retry. If it cannot be closed there, restart the affected browser profile.`,
    );
    this.name = "UnresponsiveCdpTargetError";
  }
}

function isConnectTimeout(error: unknown): boolean {
  if (error instanceof Error && error.name === "TimeoutError") {
    return true;
  }
  const message = formatErrorMessage(error).toLowerCase();
  return message.includes("timeout") || message.includes("timed out");
}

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
  preparedTransport?: ConnectOverCDPTransport;
  engine?: BrowserEngineId;
  noDefaults?: boolean;
};

async function openCdpTransportSocket(
  connectionUrl: string,
  opts: CdpTransportOptions,
): Promise<ConnectOverCDPTransport> {
  if (!isWebSocketUrl(connectionUrl)) {
    throw new Error("CDP endpoint did not expose a usable WebSocket URL.");
  }
  const ws = openCdpWebSocket(connectionUrl, {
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
      setTimeout(() => {
        if (ws.readyState !== WebSocket.CLOSED) {
          ws.terminate();
        }
      }, 100).unref();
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

// A Windows Gateway path means nothing to a browser on another system: it gets this root instead.
const posixDownloads = new WeakSet<Browser>();
const posixDownloadPath = (dir: string) => path.posix.join("/tmp/openclaw", path.basename(dir));

/** The browser's own name for a download that Playwright reports under a local path. */
export function browserSidePath(browser: Browser | null, file: string): string {
  return browser && posixDownloads.has(browser)
    ? path.posix.join(posixDownloadPath(path.dirname(file)), path.basename(file))
    : file;
}

export async function connectOverCdpTransport(
  connectionUrl: string,
  opts: CdpTransportOptions,
): Promise<Browser> {
  const networkLog = createCdpNetworkLog();
  const observationSources = createCdpObservationSources();
  const normalizer = resolveBrowserEngine(opts.engine).createCdpNormalizer?.();
  const translateLocalDownloads =
    !opts.preparedTransport && isWSL2Sync() && isLoopbackHost(new URL(connectionUrl).hostname);
  const wire = opts.preparedTransport ?? (await openCdpTransportSocket(connectionUrl, opts));
  let artifactsDir: string | undefined;
  const removeArtifacts = () =>
    artifactsDir && fs.promises.rm(artifactsDir, { recursive: true, force: true }).catch(() => {});
  let versionCommandId: number | undefined;
  let windowsBrowser = false;
  let posixDownloadDir = false;
  const windowsHost = process.platform === "win32";
  const pageTargetIdsBySession = new Map<string, string>();
  const pendingTargetCommands = new Map<number, string>();
  let trackInitializationCommands = true;
  try {
    let onMessage: ((message: object) => void) | undefined;
    let onClose: ((reason?: string) => void) | undefined;
    type ObservationContext = ReturnType<typeof observationSources.receive>;
    const pendingMessages: Array<{ message: object; source: ObservationContext }> = [];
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
      void removeArtifacts();
      networkLog.clear();
      observationSources.clear();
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
        return;
      }
      const resumeId = sendInternalCommand("Runtime.runIfWaitingForDebugger", undefined, sessionId);
      pendingContextlessTargetResumes.set(resumeId, sessionId);
    };
    const scheduleMessage = (message: object, source: ObservationContext) => {
      setImmediate(() => {
        if (transportClosed || closingReason) {
          return;
        }
        if (!onMessage) {
          pendingMessages.push({ message, source });
          return;
        }
        try {
          void Promise.resolve(
            runWithBrowserObservationSource(source, () => onMessage?.(message)),
          ).catch((error: unknown) => {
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
        const sessionId = readStringField(command, "sessionId");
        if (trackInitializationCommands && typeof id === "number" && id > 0 && sessionId) {
          pendingTargetCommands.set(id, sessionId);
        }
        const method = readStringField(command, "method");
        if (
          (translateLocalDownloads || windowsHost) &&
          method === "Browser.getVersion" &&
          typeof id === "number"
        ) {
          versionCommandId = id;
        }
        let outgoing = message;
        if (posixDownloadDir && method === "Browser.setDownloadBehavior") {
          const params = asOptionalRecord(command?.params);
          const downloadPath = readStringField(params, "downloadPath");
          if (downloadPath) {
            const next = { ...params, downloadPath: posixDownloadPath(downloadPath) };
            outgoing = { ...command, params: next };
          }
        }
        if (translateLocalDownloads && windowsBrowser && method === "Browser.setDownloadBehavior") {
          const params = asOptionalRecord(command?.params);
          const downloadPath = readStringField(params, "downloadPath");
          if (downloadPath) {
            void runExec("wslpath", ["-w", downloadPath], 1000)
              .then(
                ({ stdout }) => ({
                  ...command,
                  params: { ...params, downloadPath: stdout.trim() },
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
          wire.send(normalizer?.send(outgoing) ?? outgoing);
        } catch (error) {
          if (typeof id === "number") {
            pendingTargetCommands.delete(id);
          }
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
            scheduleMessage(pending.message, pending.source);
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
          const messages = normalizer ? normalizer.receive(received) : [received];
          for (const parsed of messages) {
            const id = parsed.id;
            if (typeof id === "number" && id <= FIRST_INTERNAL_COMMAND_ID) {
              const targetSessionId = pendingContextlessTargetResumes.get(id);
              if (targetSessionId) {
                pendingContextlessTargetResumes.delete(id);
                sendInternalCommand("Target.detachFromTarget", { sessionId: targetSessionId });
              }
              continue;
            }
            if (versionCommandId !== undefined && id === versionCommandId) {
              versionCommandId = undefined;
              const userAgent = readStringField(asOptionalRecord(parsed.result), "userAgent");
              windowsBrowser = userAgent?.includes("Windows NT") ?? false;
              posixDownloadDir = windowsHost && Boolean(userAgent) && !windowsBrowser;
            }
            if (typeof id === "number") {
              pendingTargetCommands.delete(id);
            }
            const method = readStringField(parsed, "method");
            const params = asOptionalRecord(parsed.params);
            if (trackInitializationCommands && method === "Target.attachedToTarget") {
              const sessionId = readStringField(params, "sessionId");
              const targetInfo = asOptionalRecord(params?.targetInfo);
              const targetId = readStringField(targetInfo, "targetId");
              if (
                sessionId &&
                targetId &&
                targetId.length <= MAX_DIAGNOSTIC_TARGET_ID_CHARS &&
                readStringField(targetInfo, "type") === "page"
              ) {
                pageTargetIdsBySession.set(sessionId, targetId);
              }
            } else if (trackInitializationCommands && method === "Target.detachedFromTarget") {
              const sessionId = readStringField(params, "sessionId");
              if (sessionId) {
                pageTargetIdsBySession.delete(sessionId);
                for (const [commandId, pendingSessionId] of pendingTargetCommands) {
                  if (pendingSessionId === sessionId) {
                    pendingTargetCommands.delete(commandId);
                  }
                }
              }
            }
            const contextlessParams = contextlessTargetParams(parsed);
            if (contextlessParams) {
              releaseContextlessTarget(contextlessParams);
              continue;
            }
            const source = observationSources.receive(parsed);
            networkLog.receive(parsed, source?.kind === "request" ? source.source : undefined);
            scheduleMessage(parsed, source);
          }
        } catch {
          closeTransportSocket();
        }
      },
      onclose: (reason?: string) =>
        scheduleTransportClosed(closingReason ?? reason ?? "CDP socket closed"),
    });
    artifactsDir = fs.mkdtempSync(path.join(resolvePreferredOpenClawTmpDir(), "playwright-"));
    const browser = await getPlaywrightCore().chromium.connectOverCDP(transport, {
      artifactsDir,
      timeout: opts.timeout,
      noDefaults: opts.noDefaults,
    });
    cdpNetworkLogs.set(browser, networkLog);
    if (posixDownloadDir) {
      posixDownloads.add(browser);
    }
    trackInitializationCommands = false;
    pageTargetIdsBySession.clear();
    pendingTargetCommands.clear();
    return browser;
  } catch (error) {
    void removeArtifacts();
    networkLog.clear();
    observationSources.clear();
    normalizer?.clear();
    wire.close();
    if (isConnectTimeout(error)) {
      const targetIds = [
        ...new Set(
          [...pendingTargetCommands.values()]
            .map((sessionId) => pageTargetIdsBySession.get(sessionId))
            .filter((targetId): targetId is string => Boolean(targetId)),
        ),
      ].slice(0, MAX_DIAGNOSTIC_TARGETS);
      if (targetIds.length > 0) {
        throw new UnresponsiveCdpTargetError(targetIds);
      }
    }
    throw error;
  }
}
