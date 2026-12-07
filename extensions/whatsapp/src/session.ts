import type { Agent } from "node:https";
import type {
  GroupMetadata,
  SignalDataTypeMap,
  SignalKeyStore,
  WAMessageKey,
  WAVersion,
  proto,
} from "baileys";
import { formatCliCommand, VERSION } from "openclaw/plugin-sdk/cli-runtime";
import { toErrorObject } from "openclaw/plugin-sdk/error-runtime";
import { createNodeProxyAgent } from "openclaw/plugin-sdk/fetch-runtime";
import { danger, success, getChildLogger, toPinoLikeLogger } from "openclaw/plugin-sdk/runtime-env";
import { ensureDir, resolveUserPath } from "openclaw/plugin-sdk/text-utility-runtime";
import {
  readCredsJsonRaw,
  restoreCredsFromBackupIfNeeded,
  resolveDefaultWebAuthDir,
  resolveWebCredsBackupPath,
  resolveWebCredsPath,
} from "./auth-store.js";
import { assertWebCredsPathRegularFileOrMissing } from "./creds-files.js";
import {
  enqueueCredsSave,
  waitForCredsSaveQueueWithTimeout,
  writeCredsJsonAtomically,
  writeWebCredsRawAtomically,
} from "./creds-persistence.js";
import { renderQrTerminal } from "./qr-terminal.js";
import { formatError, getStatusCode } from "./session-errors.js";
import {
  createBaileysSignalRepository,
  fetchLatestBaileysVersion,
  fetchLatestWaWebVersion,
  makeCacheableSignalKeyStore,
  makeWASocket,
  useMultiFileAuthState,
} from "./session.runtime.js";
import {
  DEFAULT_WHATSAPP_SOCKET_TIMING,
  type WhatsAppSocketTimingOptions,
} from "./socket-timing.js";
export { formatError, getStatusCode } from "./session-errors.js";
export { newConnectionId } from "./reconnect.js";

export {
  getWebAuthAgeMs,
  logoutWeb,
  readWebAuthExistsForDecision,
  readWebSelfId,
  WHATSAPP_AUTH_UNSTABLE_CODE,
  WhatsAppAuthUnstableError,
} from "./auth-store.js";
export {
  waitForCredsSaveQueue,
  waitForCredsSaveQueueWithTimeout,
  writeCredsJsonAtomically,
} from "./creds-persistence.js";
export type { CredsQueueWaitResult } from "./creds-persistence.js";

const LOGGED_OUT_STATUS = 401;
const WHATSAPP_WEBSOCKET_PROXY_TARGET = "https://mmg.whatsapp.net/";
const CREDS_FLUSH_TIMEOUT_MESSAGE =
  "Queued WhatsApp creds save did not finish before auth bootstrap; skipping repair and continuing with primary creds.";
const OPENCLAW_WHATSAPP_WEB_SOCKET_URL_ENV = "OPENCLAW_WHATSAPP_WEB_SOCKET_URL";
const LIVE_WA_WEB_VERSION_TIMEOUT_MS = 10_000;
const DEFAULT_PRESENCE_PING_INTERVAL_MS = 10 * 60 * 1000;

async function rejectUnsafeWebCredsPath(authDir: string): Promise<void> {
  await assertWebCredsPathRegularFileOrMissing(resolveWebCredsPath(authDir));
}

function abortSocketAfterCredentialPersistenceFailure(
  sock: ReturnType<typeof makeWASocket>,
  error: unknown,
): void {
  const failure =
    error instanceof Error ? error : new Error("WhatsApp credential persistence rejected");
  const closeWebSocket = () => {
    try {
      void sock.ws?.close?.();
    } catch {
      // ignore best-effort shutdown failures
    }
  };
  try {
    void sock.end(failure).catch(closeWebSocket);
  } catch {
    closeWebSocket();
  }
}

async function printTerminalQr(qr: string): Promise<void> {
  const output = await renderQrTerminal(qr, { small: true });
  process.stdout.write(output.endsWith("\n") ? output : `${output}\n`);
}

function resolveWaWebSocketUrl(value: string | URL | undefined): string | URL | undefined {
  if (typeof value !== "string") {
    return value;
  }
  return value.trim() || undefined;
}

function resolveEnvWaWebSocketUrl(): string | undefined {
  const value = resolveWaWebSocketUrl(process.env[OPENCLAW_WHATSAPP_WEB_SOCKET_URL_ENV]);
  if (!value) {
    return undefined;
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${OPENCLAW_WHATSAPP_WEB_SOCKET_URL_ENV} must be a valid URL.`);
  }
  if (url.protocol !== "ws:" && url.protocol !== "wss:") {
    throw new Error(`${OPENCLAW_WHATSAPP_WEB_SOCKET_URL_ENV} must use ws:// or wss://.`);
  }
  return url.toString();
}

export async function createWaSocket(
  printQr: boolean,
  verbose: boolean,
  opts: {
    authDir?: string;
    onQr?: (qr: string) => void;
    beforeCredentialPersistence?: () => Promise<void>;
    onCredentialPersistenceError?: (error: unknown) => void;
    onCredentialPersistenceTask?: (task: Promise<unknown>) => void;
    getMessage?: (key: WAMessageKey) => Promise<proto.IMessage | undefined>;
    cachedGroupMetadata?: (jid: string) => Promise<GroupMetadata | undefined>;
    waWebSocketUrl?: string | URL;
    presencePingPresence?: "available" | "unavailable";
    presencePingIntervalMs?: number;
    onPresencePingSuccess?: () => void;
  } & WhatsAppSocketTimingOptions = {},
): Promise<ReturnType<typeof makeWASocket>> {
  return await createWaSocketInternal(printQr, verbose, opts, "normal");
}

async function createWaSocketInternal(
  printQr: boolean,
  verbose: boolean,
  opts: NonNullable<Parameters<typeof createWaSocket>[2]>,
  receiveMode: "normal" | "directory",
): Promise<ReturnType<typeof makeWASocket>> {
  const baseLogger = getChildLogger(
    { module: "baileys" },
    {
      level: verbose ? "info" : "silent",
    },
  );
  const logger = toPinoLikeLogger(baseLogger, verbose ? "info" : "silent");
  const authDir = resolveUserPath(opts.authDir ?? resolveDefaultWebAuthDir());
  await rejectUnsafeWebCredsPath(authDir);
  await opts.beforeCredentialPersistence?.();
  await ensureDir(authDir);
  const sessionLogger = getChildLogger({ module: "web-session" });
  const queueResult = await waitForCredsSaveQueueWithTimeout(authDir);
  if (queueResult === "timed_out") {
    sessionLogger.warn({ authDir }, CREDS_FLUSH_TIMEOUT_MESSAGE);
  } else {
    await rejectUnsafeWebCredsPath(authDir);
    await restoreCredsFromBackupIfNeeded(authDir, {
      beforeCredentialPersistence: opts.beforeCredentialPersistence,
    });
  }
  await rejectUnsafeWebCredsPath(authDir);
  const { state } = await useMultiFileAuthState(authDir);
  const saveCreds = async () => {
    await writeCredsJsonAtomically(authDir, state.creds);
  };
  const version = await resolveWaWebVersion(sessionLogger);
  const waWebSocketUrl = resolveWaWebSocketUrl(opts.waWebSocketUrl) ?? resolveEnvWaWebSocketUrl();
  // The media agent owns proxy failures; an absent agent permits direct uploads.
  const fetchAgent = createNodeProxyAgent({ mode: "env", protocol: "https" });
  const agent = resolveEnvProxyAgent(sessionLogger, WHATSAPP_WEBSOCKET_PROXY_TARGET);
  const socketTiming = {
    keepAliveIntervalMs:
      opts.keepAliveIntervalMs ?? DEFAULT_WHATSAPP_SOCKET_TIMING.keepAliveIntervalMs,
    connectTimeoutMs: opts.connectTimeoutMs ?? DEFAULT_WHATSAPP_SOCKET_TIMING.connectTimeoutMs,
    defaultQueryTimeoutMs:
      opts.defaultQueryTimeoutMs ?? DEFAULT_WHATSAPP_SOCKET_TIMING.defaultQueryTimeoutMs,
  };
  const socketRef: { current?: ReturnType<typeof makeWASocket> } = {};
  let pendingSocketAbort: { error: unknown } | undefined;
  const reportCredentialPersistenceError = (error: unknown) => {
    if (socketRef.current) {
      abortSocketAfterCredentialPersistenceFailure(socketRef.current, error);
    } else {
      pendingSocketAbort = { error };
    }
    opts.onCredentialPersistenceError?.(error);
  };
  const observeCredentialPersistence = <T>(task: Promise<T>, reportError = false): Promise<T> => {
    opts.onCredentialPersistenceTask?.(task);
    if (reportError) {
      void task.then(undefined, reportCredentialPersistenceError);
    }
    return task;
  };
  const persistedSignalKeys: SignalKeyStore = opts.beforeCredentialPersistence
    ? {
        ...state.keys,
        async set(data) {
          await opts.beforeCredentialPersistence?.();
          await state.keys.set(data);
        },
      }
    : state.keys;
  const cachedSignalKeys = makeCacheableSignalKeyStore(persistedSignalKeys, logger);
  const signalKeys: SignalKeyStore = opts.beforeCredentialPersistence
    ? {
        ...cachedSignalKeys,
        get<T extends keyof SignalDataTypeMap>(type: T, ids: string[]) {
          return observeCredentialPersistence(Promise.resolve(cachedSignalKeys.get(type, ids)));
        },
        set(data) {
          return observeCredentialPersistence(Promise.resolve(cachedSignalKeys.set(data)), true);
        },
      }
    : cachedSignalKeys;
  const makeSignalRepository = opts.onCredentialPersistenceTask
    ? (...args: Parameters<typeof createBaileysSignalRepository>) => {
        const repository = createBaileysSignalRepository(...args);
        const storeLidPnMappings = repository.lidMapping.storeLIDPNMappings.bind(
          repository.lidMapping,
        );
        repository.lidMapping.storeLIDPNMappings = (...storeArgs) =>
          observeCredentialPersistence(storeLidPnMappings(...storeArgs), true);
        const migrateSession = repository.migrateSession.bind(repository);
        repository.migrateSession = (...migrateArgs) =>
          observeCredentialPersistence(migrateSession(...migrateArgs), true);
        return repository;
      }
    : undefined;
  const sock = makeWASocket({
    auth: {
      creds: state.creds,
      keys: signalKeys,
    },
    version,
    logger,
    printQRInTerminal: false,
    browser: ["openclaw", "cli", VERSION],
    syncFullHistory: false,
    fireInitQueries: receiveMode !== "directory",
    markOnlineOnConnect: false,
    ...socketTiming,
    agent,
    // Baileys uploads through node:https; its media hosts need per-request proxy routing.
    fetchAgent,
    ...(makeSignalRepository ? { makeSignalRepository } : {}),
    ...(waWebSocketUrl ? { waWebSocketUrl } : {}),
    ...(opts.getMessage ? { getMessage: opts.getMessage } : {}),
    ...(opts.cachedGroupMetadata ? { cachedGroupMetadata: opts.cachedGroupMetadata } : {}),
  });
  if (receiveMode === "directory") {
    // A standalone directory lookup must not consume, acknowledge, or react to user
    // traffic. Keep only Baileys connection/query machinery for the group IQ request.
    for (const event of [
      "CB:message",
      "CB:call",
      "CB:receipt",
      "CB:notification",
      "CB:ack,class:message",
      "CB:presence",
      "CB:chatstate",
      "CB:ib,,dirty",
      "CB:ib,,offline_preview",
      "CB:ib,,offline",
      "CB:ib,,edge_routing",
    ]) {
      sock.ws.removeAllListeners(event);
    }
  }
  socketRef.current = sock;
  if (pendingSocketAbort) {
    abortSocketAfterCredentialPersistenceFailure(sock, pendingSocketAbort.error);
  }

  sock.ev.on("creds.update", () =>
    enqueueCredsSave(
      authDir,
      async () => {
        const beforeCredentialPersistence = opts.beforeCredentialPersistence;
        let backup: { content: string; filePath: string } | undefined;
        try {
          // Best-effort backup so we can recover after abrupt restarts.
          // Important: don't clobber a good backup with a corrupted/truncated creds.json.
          const credsPath = resolveWebCredsPath(authDir);
          const backupPath = resolveWebCredsBackupPath(authDir);
          const raw = readCredsJsonRaw(credsPath);
          if (raw) {
            try {
              JSON.parse(raw);
              backup = { content: raw, filePath: backupPath };
            } catch {
              // keep existing backup
            }
          }
        } catch {
          // ignore backup failures
        }

        if (backup) {
          await beforeCredentialPersistence?.();
          try {
            await writeWebCredsRawAtomically({
              filePath: backup.filePath,
              content: backup.content,
              tempPrefix: ".creds.backup",
            });
          } catch {
            // keep existing backup
          }
        }

        await beforeCredentialPersistence?.();
        try {
          await Promise.resolve(saveCreds());
        } catch (err) {
          sessionLogger.warn({ error: String(err) }, "failed saving WhatsApp creds");
          if (beforeCredentialPersistence) {
            throw err;
          }
        }
      },
      (err) => {
        sessionLogger.warn({ error: String(err) }, "WhatsApp creds save queue error");
        reportCredentialPersistenceError(err);
      },
    ),
  );
  const presencePingPresence = opts.presencePingPresence;
  const presencePingIntervalMs =
    opts.presencePingIntervalMs && opts.presencePingIntervalMs > 0
      ? opts.presencePingIntervalMs
      : DEFAULT_PRESENCE_PING_INTERVAL_MS;
  let presencePingTimer: ReturnType<typeof setInterval> | null = null;
  const stopPresencePing = () => {
    if (presencePingTimer) {
      clearInterval(presencePingTimer);
      presencePingTimer = null;
    }
  };
  const sendPresencePing = () => {
    if (!presencePingPresence || typeof sock.sendPresenceUpdate !== "function") {
      return;
    }
    void Promise.resolve(sock.sendPresenceUpdate(presencePingPresence))
      .then(() => {
        opts.onPresencePingSuccess?.();
      })
      .catch((err: unknown) => {
        sessionLogger.warn({ error: String(err) }, "WhatsApp presence-ping failed");
      });
  };

  sock.ev.on("connection.update", (update: Partial<import("baileys").ConnectionState>) => {
    try {
      const { connection, lastDisconnect, qr } = update;
      if (qr) {
        opts.onQr?.(qr);
        if (printQr) {
          console.log("Open the WhatsApp app, go to Linked Devices, then scan this QR:");
          void printTerminalQr(qr).catch((err: unknown) => {
            sessionLogger.warn({ error: String(err) }, "failed rendering WhatsApp QR");
          });
        }
      }
      if (connection === "close") {
        stopPresencePing();
        agent?.destroy();
        fetchAgent?.destroy();
        const status = getStatusCode(lastDisconnect?.error);
        if (status === LOGGED_OUT_STATUS) {
          console.error(
            danger(
              `WhatsApp session logged out. Run: ${formatCliCommand("openclaw channels login")}`,
            ),
          );
        }
      }
      if (connection === "open") {
        if (verbose) {
          console.log(success("WhatsApp Web connected."));
        }
        if (presencePingPresence) {
          stopPresencePing();
          presencePingTimer = setInterval(sendPresencePing, presencePingIntervalMs);
          presencePingTimer.unref?.();
        }
      }
    } catch (err) {
      sessionLogger.error({ error: String(err) }, "connection.update handler error");
    }
  });

  // Handle WebSocket-level errors to prevent unhandled exceptions from crashing the process
  if (sock.ws && typeof (sock.ws as unknown as { on?: unknown }).on === "function") {
    sock.ws.on("error", (err: Error) => {
      stopPresencePing();
      sessionLogger.error({ error: String(err) }, "WebSocket error");
    });
  }

  return sock;
}

export async function createWaDirectorySocket(
  authDir: string,
): Promise<ReturnType<typeof makeWASocket>> {
  return await createWaSocketInternal(false, false, { authDir }, "directory");
}

// WhatsApp closes clients older than its live Web revision with status 405, and the
// version on Baileys' master branch can lag behind it.
async function resolveWaWebVersion(logger: ReturnType<typeof getChildLogger>): Promise<WAVersion> {
  const live = await fetchLatestWaWebVersion({
    signal: AbortSignal.timeout(LIVE_WA_WEB_VERSION_TIMEOUT_MS),
  });
  if (live.isLatest) {
    return live.version;
  }
  const { version } = await fetchLatestBaileysVersion();
  logger.warn(
    { error: formatError(live.error), version: version.join(".") },
    "Failed to read the live WhatsApp Web version; using the Baileys version",
  );
  return version;
}

function resolveEnvProxyAgent(
  logger: ReturnType<typeof getChildLogger>,
  targetUrl: string,
): Agent | undefined {
  try {
    const agent = createNodeProxyAgent({
      mode: "env",
      targetUrl,
      protocol: "https",
    });
    if (agent) {
      logger.info("Using ambient env proxy for WhatsApp connection");
    }
    return agent;
  } catch (error) {
    logger.warn(
      { error: String(error) },
      "Failed to initialize env proxy agent for WhatsApp connection",
    );
    return undefined;
  }
}

type WhatsAppConnectionWaitOptions =
  | {
      timeout: "none";
    }
  | {
      timeoutMs: number;
    };

export async function waitForWaConnection(
  sock: ReturnType<typeof makeWASocket>,
  options: WhatsAppConnectionWaitOptions = { timeout: "none" },
) {
  return new Promise<void>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;

    const cleanup = () => {
      sock.ev.off?.("connection.update", handler);
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
    };

    const handler = (update: Partial<import("baileys").ConnectionState> = {}) => {
      if (update.connection === "open") {
        cleanup();
        resolve();
      }
      if (update.connection === "close") {
        cleanup();
        const disconnectError = update.lastDisconnect?.error ?? update.lastDisconnect;
        reject(
          toErrorObject(disconnectError ?? new Error("Connection closed"), "Non-Error rejection"),
        );
      }
    };

    sock.ev.on("connection.update", handler);

    if ("timeoutMs" in options) {
      const timeoutMs = options.timeoutMs;
      timer = setTimeout(() => {
        cleanup();
        const error = new Error(`WhatsApp connection timed out after ${timeoutMs}ms`);
        Object.assign(error, {
          output: {
            statusCode: 408,
          },
        });
        reject(error);
      }, timeoutMs);
      timer.unref?.();
    }
  });
}
