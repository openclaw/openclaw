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
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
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
    } catch {}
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
  } & WhatsAppSocketTimingOptions = {},
): Promise<ReturnType<typeof makeWASocket>> {
  return await createWaSocketInternal(printQr, verbose, opts, "normal");
}

const BAILEYS_REDACTED_LOG_KEYS = new Set([
  "node",
  "child",
  "stanza",
  "content",
  "data",
  "message",
  "messages",
  "attrs",
  "binary",
  "payload",
  "raw",
  "body",
  "text",
  "frame",
  "buffer",
  "bytes",
  "trace",
  "stack",
  "result",
  "uploadresult",
  "response",
  "res",
  "errors",
  "key",
  "jid",
  "jids",
  "remotejid",
  "remotejidalt",
  "participant",
  "participantalt",
  "participants",
  "sender",
  "senderalt",
  "senderpn",
  "senderlid",
  "author",
  "chat",
  "chatid",
  "from",
  "to",
  "pn",
  "pns",
  "lid",
  "lids",
  "pnuser",
  "liduser",
  "user",
  "phone",
  "phonenumber",
  "recipient",
  "target",
  "address",
  "addresses",
  "contacts",
  "pairmap",
]);

const BAILEYS_ERROR_VALUE_KEYS = new Set(["err", "error", "e"]);

const BAILEYS_JID_PATTERN =
  /(?<![A-Za-z0-9])\+?\d+(?:_\d+)?(?::\d+)?(?:-\d+)?@(?:s\.whatsapp\.net|hosted\.lid|hosted|lid|g\.us|c\.us|newsletter|broadcast)(?![A-Za-z0-9-]|\.[A-Za-z0-9])/gi;
const BAILEYS_FORMATTED_PHONE_PATTERN =
  /(?<![A-Za-z0-9.-])(?:(?:(?:\+\d{1,3}|\d)[ .-]?)?\(\d{2,4}\)[ .-]?\d{2,4}[ .-]?\d{3,5}|\+\d{1,3}[ .-]\d{6,14}|\+\d{1,3}(?:[ .-]\d{2,5}){2,4}|\d{1,3}(?:-\d{2,5}){2,4}|\d{1,3}(?:\.\d{2,5}){2,4}|\d{1,3}(?: \d{2,5}){2,4})(?![A-Za-z0-9]|:\d|\.\d)/g;
const BAILEYS_NUMERIC_ID_PATTERN = /(?<![A-Za-z0-9.-])\+?\d{7,15}(?![A-Za-z0-9]|\.\d)/g;
const BAILEYS_IPV4_PATTERN = /^\d{1,3}(?:\.\d{1,3}){3}$/;
const BAILEYS_DOTTED_VERSION_PATTERN = /^\d+\.\d+\.\d+$/;
const BAILEYS_ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const BAILEYS_REDACTED_KEY_SEPARATOR_SUFFIX_PATTERN =
  /(?:^|[_-])(?:jids?|lids?|pns?|phone|participant|sender|author)$/i;
const BAILEYS_REDACTED_KEY_CAMEL_SUFFIX_PATTERN =
  /[a-z0-9](?:Jids?|Lids?|Pns?|JIDs?|LIDs?|PNs?|Phone|Participant|Sender|Author)$/;

const BAILEYS_LOG_MAX_DEPTH = 4;

type BaileysPinoLogger = ReturnType<typeof toPinoLikeLogger>;

function isIpv4Address(value: string): boolean {
  return (
    BAILEYS_IPV4_PATTERN.test(value) && value.split(".").every((octet) => Number(octet) <= 255)
  );
}

function redactFormattedPhoneMatch(match: string): string {
  if (
    isIpv4Address(match) ||
    BAILEYS_DOTTED_VERSION_PATTERN.test(match) ||
    BAILEYS_ISO_DATE_PATTERN.test(match)
  ) {
    return match;
  }
  const digitCount = match.replace(/\D/g, "").length;
  return digitCount >= 7 && digitCount <= 15 ? "[redacted-id]" : match;
}

function sanitizeBaileysLogString(value: string): string {
  return value
    .replace(BAILEYS_JID_PATTERN, "[redacted-jid]")
    .replace(BAILEYS_FORMATTED_PHONE_PATTERN, redactFormattedPhoneMatch)
    .replace(BAILEYS_NUMERIC_ID_PATTERN, "[redacted-id]");
}

function sanitizeBaileysErrorCodeNumber(value: number): number | string {
  return Math.abs(value) >= 1_000_000 ? "[redacted-id]" : value;
}

function sanitizeBaileysErrorRecord(
  value: object,
  fallbackName?: string,
): Record<string, unknown> | undefined {
  const out: Record<string, unknown> = {};
  const rawName = "name" in value ? value.name : undefined;
  const name = typeof rawName === "string" ? rawName : fallbackName;
  if (name) {
    out.name = sanitizeBaileysLogString(name);
  }
  const code = "code" in value ? value.code : undefined;
  if (typeof code === "string") {
    out.code = sanitizeBaileysLogString(code);
  } else if (typeof code === "number") {
    out.code = sanitizeBaileysErrorCodeNumber(code);
  }
  const errno = "errno" in value ? value.errno : undefined;
  if (typeof errno === "string") {
    out.errno = sanitizeBaileysLogString(errno);
  } else if (typeof errno === "number") {
    out.errno = sanitizeBaileysErrorCodeNumber(errno);
  }
  const syscall = "syscall" in value ? value.syscall : undefined;
  if (typeof syscall === "string") {
    out.syscall = sanitizeBaileysLogString(syscall);
  }
  const directStatusCode = "statusCode" in value ? value.statusCode : undefined;
  if (typeof directStatusCode === "number") {
    out.statusCode = directStatusCode;
  } else {
    const output = "output" in value ? value.output : undefined;
    if (
      output !== null &&
      (typeof output === "object" || typeof output === "function") &&
      "statusCode" in output
    ) {
      const statusCode = output.statusCode;
      if (typeof statusCode === "number") {
        out.statusCode = statusCode;
      }
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function sanitizeBaileysErrorValue(value: Error): Record<string, unknown> {
  return (
    sanitizeBaileysErrorRecord(value, value.name) ?? {
      name: sanitizeBaileysLogString(value.name),
    }
  );
}

function shouldStripBaileysLogKey(key: string): boolean {
  const normalized = key.toLowerCase();
  return (
    BAILEYS_REDACTED_LOG_KEYS.has(normalized) ||
    normalized.endsWith("node") ||
    normalized.endsWith("trace") ||
    normalized.endsWith("stack") ||
    normalized.endsWith("result") ||
    normalized.endsWith("response") ||
    BAILEYS_REDACTED_KEY_SEPARATOR_SUFFIX_PATTERN.test(key) ||
    BAILEYS_REDACTED_KEY_CAMEL_SUFFIX_PATTERN.test(key)
  );
}

function isBaileysErrorValueKey(key: string): boolean {
  const normalized = key.toLowerCase();
  if (normalized.startsWith("is")) {
    return false;
  }
  return (
    BAILEYS_ERROR_VALUE_KEYS.has(normalized) ||
    normalized.endsWith("err") ||
    normalized.endsWith("error")
  );
}

function sanitizeBaileysLogValue(value: unknown, depth: number, seen: WeakSet<object>): unknown {
  if (typeof value === "string") {
    return sanitizeBaileysLogString(value);
  }
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (value instanceof Error) {
    return sanitizeBaileysErrorValue(value);
  }
  if (value instanceof Uint8Array || ArrayBuffer.isView(value) || value instanceof ArrayBuffer) {
    return undefined;
  }
  if (seen.has(value) || depth >= BAILEYS_LOG_MAX_DEPTH) {
    return undefined;
  }
  seen.add(value);
  if (Array.isArray(value)) {
    const sanitizedItems = value
      .map((item) => sanitizeBaileysLogValue(item, depth + 1, seen))
      .filter((item) => item !== undefined);
    return sanitizedItems.length > 0 ? sanitizedItems : undefined;
  }
  const sanitized: Record<string, unknown> = {};
  for (const [key, entryValue] of Object.entries(value)) {
    if (shouldStripBaileysLogKey(key)) {
      continue;
    }
    const sanitizedKey = sanitizeBaileysLogString(key);
    if (isBaileysErrorValueKey(key)) {
      if (entryValue instanceof Error) {
        sanitized[sanitizedKey] = sanitizeBaileysErrorValue(entryValue);
      } else if (
        entryValue !== null &&
        typeof entryValue === "object" &&
        !Array.isArray(entryValue) &&
        !(entryValue instanceof Uint8Array) &&
        !ArrayBuffer.isView(entryValue) &&
        !(entryValue instanceof ArrayBuffer)
      ) {
        const sanitizedErr = sanitizeBaileysErrorRecord(entryValue);
        if (sanitizedErr) {
          sanitized[sanitizedKey] = sanitizedErr;
        }
      }
      continue;
    }
    const nextValue = sanitizeBaileysLogValue(entryValue, depth + 1, seen);
    if (nextValue !== undefined) {
      sanitized[sanitizedKey] = nextValue;
    }
  }
  return Object.keys(sanitized).length > 0 ? sanitized : undefined;
}

function sanitizeBaileysLogArgs(args: unknown[]): unknown[] {
  const sanitized: unknown[] = [];
  for (const arg of args) {
    const nextArg = sanitizeBaileysLogValue(arg, 0, new WeakSet());
    if (nextArg !== undefined) {
      sanitized.push(nextArg);
    }
  }
  return sanitized.length > 0 ? sanitized : [{}];
}

function sanitizeBaileysLogBindings(
  bindings?: Record<string, unknown>,
): Record<string, unknown> | undefined {
  if (!bindings) {
    return bindings;
  }
  const sanitized = sanitizeBaileysLogValue(bindings, 0, new WeakSet());
  return isRecord(sanitized) ? sanitized : undefined;
}

function wrapSanitizedBaileysLogger(inner: BaileysPinoLogger): BaileysPinoLogger {
  return {
    level: inner.level,
    child: (bindings) =>
      wrapSanitizedBaileysLogger(inner.child(sanitizeBaileysLogBindings(bindings))),
    trace: () => {},
    debug: () => {},
    info: () => {},
    warn: (...args: unknown[]) => inner.warn(...sanitizeBaileysLogArgs(args)),
    error: (...args: unknown[]) => inner.error(...sanitizeBaileysLogArgs(args)),
    fatal: (...args: unknown[]) => inner.fatal(...sanitizeBaileysLogArgs(args)),
  };
}

async function createWaSocketInternal(
  printQr: boolean,
  verbose: boolean,
  opts: NonNullable<Parameters<typeof createWaSocket>[2]>,
  receiveMode: "normal" | "directory",
): Promise<ReturnType<typeof makeWASocket>> {
  const baseLogger = verbose
    ? getChildLogger({ module: "baileys" }, { level: "info" })
    : getChildLogger({ module: "baileys" });
  const rawLogger = toPinoLikeLogger(baseLogger, verbose ? "info" : "warn");
  const logger = verbose ? rawLogger : wrapSanitizedBaileysLogger(rawLogger);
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
    fetchAgent,
    ...(makeSignalRepository ? { makeSignalRepository } : {}),
    ...(waWebSocketUrl ? { waWebSocketUrl } : {}),
    ...(opts.getMessage ? { getMessage: opts.getMessage } : {}),
    ...(opts.cachedGroupMetadata ? { cachedGroupMetadata: opts.cachedGroupMetadata } : {}),
  });
  if (opts.getMessage && sock.messageRetryManager) {
    // Baileys' retry cache also holds every received message and answers retry receipts
    // before getMessage, resending other senders' messages as this account. Resend only
    // what getMessage returns. Baileys keeps its retry counters and session recovery.
    sock.messageRetryManager.getRecentMessage = () => undefined;
  }
  if (receiveMode === "directory") {
    for (const event of [
      "CB:message",
      "CB:call",
      "CB:receipt",
      "CB:status",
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
          const credsPath = resolveWebCredsPath(authDir);
          const backupPath = resolveWebCredsBackupPath(authDir);
          const raw = readCredsJsonRaw(credsPath);
          if (raw) {
            try {
              JSON.parse(raw);
              backup = { content: raw, filePath: backupPath };
            } catch {}
          }
        } catch {}

        if (backup) {
          await beforeCredentialPersistence?.();
          try {
            await writeWebCredsRawAtomically({
              filePath: backup.filePath,
              content: backup.content,
              tempPrefix: ".creds.backup",
            });
          } catch {}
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
      if (connection === "open" && verbose) {
        console.log(success("WhatsApp Web connected."));
      }
    } catch (err) {
      sessionLogger.error({ error: String(err) }, "connection.update handler error");
    }
  });

  if (sock.ws && typeof (sock.ws as unknown as { on?: unknown }).on === "function") {
    sock.ws.on("error", (err: Error) => {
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
