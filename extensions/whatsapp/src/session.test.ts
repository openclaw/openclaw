import { EventEmitter } from "node:events";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { setImmediate as flushCredsUpdate } from "node:timers/promises";
import { resetLogger, setLoggerOverride } from "openclaw/plugin-sdk/runtime-env";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  type MockInstance,
  vi,
} from "vitest";
import { createRuntimeSpies } from "../../test-support/runtime-spies.js";
import { logWebSelfId } from "./auth-store.js";
import { enqueueCredsSave } from "./creds-persistence.js";
import { baileys, getLastSocket, resetBaileysMocks, resetLoadConfigMock } from "./test-helpers.js";

const useMultiFileAuthStateMock = vi.mocked(baileys.useMultiFileAuthState);

let createWaSocket: typeof import("./session.js").createWaSocket;
let createWaDirectorySocket: typeof import("./session.js").createWaDirectorySocket;
let formatError: typeof import("./session.js").formatError;
const OPENCLAW_WHATSAPP_WEB_SOCKET_URL_ENV = "OPENCLAW_WHATSAPP_WEB_SOCKET_URL";
let renderQrTerminalMock: ReturnType<typeof vi.fn>;
let waitForWaConnection: typeof import("./session.js").waitForWaConnection;
let waitForCredsSaveQueue: typeof import("./session.js").waitForCredsSaveQueue;
let writeCredsJsonAtomically: typeof import("./session.js").writeCredsJsonAtomically;
let DEFAULT_WHATSAPP_SOCKET_TIMING: typeof import("./socket-timing.js").DEFAULT_WHATSAPP_SOCKET_TIMING;

async function emitCredsUpdate(authDir?: string) {
  const sock = getLastSocket();
  sock.ev.emit("creds.update", {});
  await flushCredsUpdate();
  if (authDir) {
    await waitForCredsSaveQueue(authDir);
  }
}

function createTempAuthDir(prefix: string) {
  return path.resolve(
    fsSync.mkdtempSync(path.join((process.env.TMPDIR ?? "/tmp").replace(/\/+$/, ""), `${prefix}-`)),
  );
}

function mockFsOpenForCredsWrites(params?: {
  onTempWrite?: (filePath: string) => Promise<void> | void;
}) {
  const open = fs.open.bind(fs);
  const writeFile = fs.writeFile.bind(fs);
  type FileHandle = Awaited<ReturnType<typeof fs.open>>;
  const handles: Array<{
    filePath: string;
    flags: string | number | undefined;
    mode: number | undefined;
    handle: FileHandle;
    chmod: MockInstance<FileHandle["chmod"]>;
    sync: MockInstance<FileHandle["sync"]>;
    close: MockInstance<FileHandle["close"]>;
  }> = [];
  const writes: Array<{ filePath: string; data: unknown }> = [];
  const writeFileSpy = vi
    .spyOn(fs, "writeFile")
    .mockImplementation(async (target, data, options) => {
      const observed = handles.find(({ handle }) => handle === target);
      if (observed && path.basename(observed.filePath).startsWith(".creds.")) {
        writes.push({ filePath: observed.filePath, data });
        await params?.onTempWrite?.(observed.filePath);
      }
      return await writeFile(target, data, options);
    });
  const openSpy = vi.spyOn(fs, "open").mockImplementation(async (filePath, flags, mode) => {
    const handle = await open(filePath, flags, mode);
    if (typeof filePath === "string") {
      handles.push({
        filePath,
        flags,
        mode: typeof mode === "number" ? mode : undefined,
        handle,
        chmod: vi.spyOn(handle, "chmod"),
        sync: vi.spyOn(handle, "sync"),
        close: vi.spyOn(handle, "close"),
      });
    }
    return handle;
  });
  return {
    handles,
    writes,
    get tempHandles() {
      return handles.filter(
        ({ filePath, flags }) => flags === "wx" && path.basename(filePath).startsWith(".creds."),
      );
    },
    get dirHandles() {
      return handles.filter(({ flags }) => flags === "r");
    },
    restore() {
      writeFileSpy.mockRestore();
      openSpy.mockRestore();
    },
  };
}

function readLastSocketOptions() {
  return requireValue(vi.mocked(baileys.makeWASocket).mock.calls[0]?.[0], "Baileys socket options");
}

function symlinkedParent(prefix: string) {
  const rootDir = createTempAuthDir(prefix);
  const targetBaseDir = path.join(rootDir, "target-base");
  const linkedBaseDir = path.join(rootDir, "linked-base");
  fsSync.mkdirSync(targetBaseDir);
  fsSync.symlinkSync(targetBaseDir, linkedBaseDir, "dir");
  return {
    authDir: path.join(linkedBaseDir, "default"),
    target: path.join(targetBaseDir, "default"),
  };
}

function symlinkedCreds(prefix: string, bytes: string) {
  const authDir = createTempAuthDir(prefix);
  const targetPath = path.join(authDir, "target-creds.json");
  const credsPath = path.join(authDir, "creds.json");
  fsSync.writeFileSync(targetPath, bytes, "utf-8");
  fsSync.symlinkSync(targetPath, credsPath);
  return { authDir, targetPath, credsPath };
}

function connectionWait(options: Parameters<typeof waitForWaConnection>[1]) {
  const ev = new EventEmitter();
  const promise = waitForWaConnection(
    { ev } as unknown as ReturnType<typeof baileys.makeWASocket>,
    options,
  );
  return { ev, promise };
}

function credentialGuard() {
  const guardError = new Error("verified inference route changed");
  let current = true;
  return {
    guardError,
    revoke: () => {
      current = false;
    },
    beforeCredentialPersistence: vi.fn(async () => {
      if (!current) {
        throw guardError;
      }
    }),
    onCredentialPersistenceError: vi.fn(),
  };
}

function requireValue<T>(value: T | undefined, label: string): T {
  if (value === undefined) {
    throw new Error(`expected ${label}`);
  }
  return value;
}

function expectRuntimeLogContaining(
  runtime: { log: ReturnType<typeof vi.fn> },
  text: string,
): void {
  expect(runtime.log.mock.calls.map(([message]) => String(message)).join("\n")).toContain(text);
}

describe("web session", () => {
  beforeAll(async () => {
    ({
      createWaDirectorySocket,
      createWaSocket,
      formatError,
      waitForWaConnection,
      waitForCredsSaveQueue,
      writeCredsJsonAtomically,
    } = await import("./session.js"));
    renderQrTerminalMock = vi.mocked((await import("./qr-terminal.js")).renderQrTerminal);
    ({ DEFAULT_WHATSAPP_SOCKET_TIMING } = await import("./socket-timing.js"));
  });

  beforeEach(() => {
    vi.clearAllMocks();
    resetBaileysMocks();
    resetLoadConfigMock();
  });

  afterEach(async () => {
    await waitForCredsSaveQueue();
    resetLogger();
    setLoggerOverride(null);
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });

  it("creates WA socket with QR handler", async () => {
    await createWaSocket(true, false, { authDir: createTempAuthDir("openclaw-wa-creds-test") });
    const passed = readLastSocketOptions();
    expect(passed.printQRInTerminal).toBe(false);
    expect(passed.fireInitQueries).toBe(true);
    expect(passed.keepAliveIntervalMs).toBe(DEFAULT_WHATSAPP_SOCKET_TIMING.keepAliveIntervalMs);
    expect(passed.connectTimeoutMs).toBe(DEFAULT_WHATSAPP_SOCKET_TIMING.connectTimeoutMs);
    expect(passed.defaultQueryTimeoutMs).toBe(DEFAULT_WHATSAPP_SOCKET_TIMING.defaultQueryTimeoutMs);
    const passedLogger = (passed as { logger?: { level?: string; trace?: unknown } }).logger;
    expect(passedLogger?.level).toBe("warn");
    if (typeof passedLogger?.trace !== "function") {
      throw new Error("expected WhatsApp socket logger trace no-op");
    }
    passedLogger.trace("ignored");
  });

  it("sets Baileys logger level to info when verbose is enabled", async () => {
    const logPath = path.join(createTempAuthDir("openclaw-wa-verbose-log-file"), "session.log");
    setLoggerOverride({ level: "debug", file: logPath });
    await createWaSocket(false, true, { authDir: createTempAuthDir("openclaw-wa-verbose-log") });
    const passed = readLastSocketOptions();
    const passedLogger = (
      passed as { logger?: { level?: string; info?: (...args: unknown[]) => void } }
    ).logger;
    expect(passedLogger?.level).toBe("info");
    passedLogger?.info?.("verbose-info-visible");
    await vi.waitFor(() =>
      expect(fsSync.readFileSync(logPath, "utf8")).toContain("verbose-info-visible"),
    );
  });

  it("strips protocol and message payload fields from non-verbose Baileys warn/error logs while suppressing info/debug", async () => {
    const logPath = path.join(createTempAuthDir("openclaw-wa-sanitized-log"), "session.log");
    setLoggerOverride({ level: "debug", file: logPath });
    await createWaSocket(false, false, {
      authDir: createTempAuthDir("openclaw-wa-sanitized-auth"),
    });
    const passed = readLastSocketOptions();
    const passedLogger = (
      passed as {
        logger?: {
          level?: string;
          debug?: (...args: unknown[]) => void;
          info?: (...args: unknown[]) => void;
          warn?: (...args: unknown[]) => void;
          error?: (...args: unknown[]) => void;
          child?: (bindings?: Record<string, unknown>) => {
            warn?: (...args: unknown[]) => void;
            error?: (...args: unknown[]) => void;
            info?: (...args: unknown[]) => void;
          };
        };
      }
    ).logger;
    expect(passedLogger?.level).toBe("warn");

    passedLogger?.debug?.({ detail: "suppressed-debug-data" }, "suppressed-debug-msg");
    passedLogger?.info?.({ detail: "suppressed-info-data" }, "suppressed-info-msg");

    const decryptErr = Object.assign(new Error("decrypt failed"), {
      code: "ERR_DECRYPT",
      output: { statusCode: 422 },
      data: { tag: "message", content: "secret-boom-data" },
    });
    passedLogger?.warn?.(
      {
        node: { tag: "message", content: "secret" },
        child: { tag: "plaintext" },
        stanza: "<message>secret-stanza</message>",
        attrs: { from: "secret-sender" },
        content: "secret-content",
        data: "secret-data",
        message: { conversation: "secret-message" },
        messages: [{ body: "secret-messages" }],
        payload: "secret-payload",
        raw: "secret-raw",
        body: "secret-body",
        text: "secret-text",
        binary: new Uint8Array([1, 2, 3]),
        err: decryptErr,
        tag: "message",
      },
      "baileys warning summary",
    );

    const childLogger = passedLogger?.child?.({
      class: "baileys",
      node: { content: "secret-binding" },
    });
    childLogger?.info?.("suppressed-child-info");
    let mexParseError: unknown;
    try {
      JSON.parse("secret-note");
    } catch (err) {
      mexParseError = err;
    }
    childLogger?.error?.(
      {
        payloadNode: { tag: "plaintext", content: "secret-child-node" },
        err: mexParseError,
        opName: "NotificationUserReachoutTimelockUpdate",
        isSessionRecordError: true,
      },
      "baileys child error summary",
    );

    const uploadResult = { message: "secret-note", detail: "secret-upload-detail" };
    const uploadFailure = new Error(`upload failed, reason: ${JSON.stringify(uploadResult)}`);
    childLogger?.warn?.(
      {
        trace: uploadFailure.stack ?? uploadFailure.message,
        uploadResult,
        response: { body: "secret-response" },
        errors: [{ message: "secret-gql", reason: "secret-gql-reason" }],
        error: `Error: secret-sync-stack\n    at sync`,
        err: "secret-tctoken-message",
        uploadError: "Error: secret-prekey-upload",
        errorType: "Error",
        count: 3,
      },
      "Error in uploading to media.example , retrying...",
    );

    await vi.waitFor(() => {
      const content = fsSync.readFileSync(logPath, "utf8");
      expect(content).toContain("baileys warning summary");
      expect(content).toContain("baileys child error summary");
      expect(content).toContain("Error in uploading to media.example , retrying...");
    });

    const logContent = fsSync.readFileSync(logPath, "utf8");
    expect(logContent).toContain("ERR_DECRYPT");
    expect(logContent).toContain("422");
    expect(logContent).toContain("SyntaxError");
    expect(logContent).toContain("NotificationUserReachoutTimelockUpdate");
    expect(logContent).toContain("isSessionRecordError");
    expect(logContent).not.toContain("decrypt failed");
    expect(logContent).not.toContain("suppressed-debug");
    expect(logContent).not.toContain("suppressed-info");
    expect(logContent).not.toContain("suppressed-child-info");
    expect(logContent).not.toContain("secret");
    expect(logContent).not.toContain("plaintext");
    expect(logContent).not.toContain("upload failed, reason");
  });

  it("preserves direct numeric statusCode without reading output and supports callable output", async () => {
    const logPath = path.join(createTempAuthDir("openclaw-wa-statuscode-log"), "session.log");
    setLoggerOverride({ level: "warn", file: logPath });
    await createWaSocket(false, false, {
      authDir: createTempAuthDir("openclaw-wa-statuscode-auth"),
    });
    const passedLogger = readLastSocketOptions().logger;

    class DirectStatusError extends Error {
      statusCode = 429;
      get output(): never {
        throw new Error("output getter must not be read when statusCode is numeric");
      }
    }

    const callableOutput = Object.assign(() => "ignored", { statusCode: 503 });
    const callableOutputError = Object.assign(new Error("callable output"), {
      output: callableOutput,
    });

    expect(() =>
      passedLogger?.warn?.({ err: new DirectStatusError("direct status") }, "direct-status-log"),
    ).not.toThrow();
    passedLogger?.warn?.({ err: callableOutputError }, "callable-output-log");

    await vi.waitFor(() => {
      const content = fsSync.readFileSync(logPath, "utf8");
      expect(content).toContain("direct-status-log");
      expect(content).toContain("callable-output-log");
    });

    const logContent = fsSync.readFileSync(logPath, "utf8");
    expect(logContent).toContain("429");
    expect(logContent).toContain("503");
    expect(logContent).not.toContain("direct status");
    expect(logContent).not.toContain("callable output");
    expect(logContent).not.toContain("output getter must not be read");
  });

  it("strips contact identifiers and redacts JIDs and phone/LID strings from non-verbose Baileys logs", async () => {
    const logPath = path.join(createTempAuthDir("openclaw-wa-privacy-log"), "session.log");
    setLoggerOverride({ level: "warn", file: logPath });
    await createWaSocket(false, false, {
      authDir: createTempAuthDir("openclaw-wa-privacy-auth"),
    });
    const passedLogger = readLastSocketOptions().logger;

    passedLogger?.error?.(
      {
        key: {
          remoteJid: "15550001234@s.whatsapp.net",
          participant: "987654321012345@lid",
          id: "MSG-1",
        },
        sender: "15550001234@s.whatsapp.net",
        author: "987654321012345@lid",
        messageType: "pkmsg",
        isSessionRecordError: true,
        err: Object.assign(new Error("Bad MAC"), { statusCode: 400 }),
      },
      "failed to decrypt message",
    );
    passedLogger?.warn?.(
      {
        sender: "15550001234@s.whatsapp.net",
        senderAlt: "987654321012345@lid",
        peerJid: "15550001234@s.whatsapp.net",
        contactPhone: "+15550001234",
        nestedNote: "retry for 15550001234@s.whatsapp.net via 987654321012345",
        httpStatus: 500,
        code: "ECONNRESET",
      },
      "Failed to store LID mapping",
    );
    passedLogger?.warn?.("Invalid LID-PN mapping: 987654321012345@lid, 15550001234@s.whatsapp.net");
    passedLogger?.warn?.('Invalid or empty LID user for PN 15550001234: lidUser = ""');
    passedLogger?.warn?.("Invalid entry for +15550001234 (pair not resolved)");
    passedLogger?.warn?.(
      "Formatted phone numbers: +1 (555) 000-1234, 1-555-000-1234, +1 555 000 1234, (555) 000-1234",
    );
    passedLogger?.warn?.("+1 (555) 000-1234: retry");
    passedLogger?.warn?.("(555) 000-1234: retry");
    passedLogger?.warn?.("1-555-000-1234: retry");
    passedLogger?.warn?.("+1 555 000 1234: retry");
    passedLogger?.warn?.("Dotted phone numbers: +1.555.000.1234, 1.555.000.1234, 192.168.100.100");
    passedLogger?.warn?.("Agent device JID: 15550001234_1:12@s.whatsapp.net");
    passedLogger?.warn?.("Try +15550001234.");
    passedLogger?.warn?.("Version 7.0.0-rc14 and 10.100.100 at 12:34:56 returned 400");
    passedLogger?.warn?.(
      {
        map: {
          "15550001234@s.whatsapp.net": true,
          "+15550001234": true,
        },
        valid: false,
        invalid: true,
        isValid: false,
        status: 503,
        senderLid: "987654321012345@lid",
        target_lid: "111222333444555@lid",
        err: Object.assign(new Error("boom"), {
          name: "ERR_15550001234@s.whatsapp.net",
          code: "ERR_15550001234",
          errno: 15550001234,
        }),
        numericCodeErr: Object.assign(new Error("numeric"), {
          code: 15550001234,
        }),
        smallCodeErr: Object.assign(new Error("small"), {
          code: 401,
          errno: -110,
        }),
      },
      "privacy edge cases",
    );
    const childLogger = passedLogger?.child?.({
      map: {
        "15550001234@s.whatsapp.net": true,
        "+15550001234": true,
      },
      valid: false,
    });
    childLogger?.warn?.("child map log");
    passedLogger?.error?.("failed to parse mex notification JSON");

    await vi.waitFor(() => {
      const content = fsSync.readFileSync(logPath, "utf8");
      expect(content).toContain("failed to decrypt message");
      expect(content).toContain("Failed to store LID mapping");
      expect(content).toContain("Invalid LID-PN mapping");
      expect(content).toContain("Invalid or empty LID user");
      expect(content).toContain("Invalid entry");
      expect(content).toContain("Formatted phone numbers");
      expect(content).toContain("Agent device JID");
      expect(content).toContain("Try [redacted-id].");
      expect(content).toContain("privacy edge cases");
      expect(content).toContain("child map log");
      expect(content).toContain("failed to parse mex notification JSON");
    });

    const logContent = fsSync.readFileSync(logPath, "utf8");
    const childLogLine = logContent.split("\n").find((line) => line.includes("child map log"));
    expect(childLogLine).toContain('\\"[redacted-jid]\\":true');
    expect(childLogLine).toContain('\\"[redacted-id]\\":true');
    expect(childLogLine).toContain('\\"valid\\":false');
    expect(childLogLine).not.toContain("15550001234");
    expect(logContent).toContain("statusCode");
    expect(logContent).toContain("400");
    expect(logContent).toContain("401");
    expect(logContent).toContain("-110");
    expect(logContent).toContain("500");
    expect(logContent).toContain("503");
    expect(logContent).toContain("7.0.0-rc14");
    expect(logContent).toContain("10.100.100");
    expect(logContent).toContain("12:34:56");
    expect(logContent).toContain("ECONNRESET");
    expect(logContent).toContain("Error");
    expect(logContent).toContain("pkmsg");
    expect(logContent).toContain("[redacted-jid]");
    expect(logContent).toContain("[redacted-id]");
    expect(logContent).toContain(
      "Formatted phone numbers: [redacted-id], [redacted-id], [redacted-id], [redacted-id]",
    );
    expect(logContent).toContain(
      "Dotted phone numbers: [redacted-id], [redacted-id], 192.168.100.100",
    );
    const retryLines = logContent
      .split("\n")
      .filter((line) => line.includes("[redacted-id]: retry"));
    expect(retryLines).toHaveLength(4);
    expect(logContent).toContain("Agent device JID: [redacted-jid]");
    expect(logContent).toContain("ERR_[redacted-jid]");
    expect(logContent).toContain("ERR_[redacted-id]");
    expect(logContent).toContain('"numericCodeErr":{"name":"Error","code":"[redacted-id]"}');
    expect(logContent).toContain('"map":{"[redacted-jid]":true,"[redacted-id]":true}');
    expect(logContent).toContain('"valid":false');
    expect(logContent).toContain('"invalid":true');
    expect(logContent).toContain('"isValid":false');
    expect(logContent).not.toContain("15550001234");
    expect(logContent).not.toContain("987654321012345");
    expect(logContent).not.toContain("111222333444555");
    expect(logContent).not.toContain("555) 000-1234");
    expect(logContent).not.toContain("1-555-000-1234");
    expect(logContent).not.toContain("555 000 1234");
    expect(logContent).not.toContain("555.000.1234");
    expect(logContent).not.toContain("senderLid");
    expect(logContent).not.toContain("target_lid");
    expect(logContent).not.toContain("s.whatsapp.net");
    expect(logContent).not.toContain("@lid");
    expect(logContent).not.toContain("Bad MAC");
  });

  it("inherits restrictive logging.level thresholds (error/fatal) and config reloads on non-verbose Baileys sockets", async () => {
    const logPath = path.join(createTempAuthDir("openclaw-wa-threshold-log"), "session.log");
    setLoggerOverride({ level: "error", file: logPath });
    await createWaSocket(false, false, {
      authDir: createTempAuthDir("openclaw-wa-threshold-auth"),
    });
    const passed = readLastSocketOptions();
    const passedLogger = (
      passed as {
        logger?: {
          warn?: (...args: unknown[]) => void;
          error?: (...args: unknown[]) => void;
          fatal?: (...args: unknown[]) => void;
          child?: (bindings?: Record<string, unknown>) => {
            warn?: (...args: unknown[]) => void;
            error?: (...args: unknown[]) => void;
            fatal?: (...args: unknown[]) => void;
          };
        };
      }
    ).logger;

    const childLogger = passedLogger?.child?.({ class: "baileys" });
    passedLogger?.warn?.({ opName: "GqlWarn" }, "suppressed-at-error-level-root-warn");
    childLogger?.warn?.({ opName: "GqlWarn" }, "suppressed-at-error-level-child-warn");
    childLogger?.error?.({ opName: "MexErr" }, "allowed-at-error-level-child-error");

    await vi.waitFor(() => {
      const content = fsSync.readFileSync(logPath, "utf8");
      expect(content).toContain("allowed-at-error-level-child-error");
    });

    const atErrorLevel = fsSync.readFileSync(logPath, "utf8");
    expect(atErrorLevel).not.toContain("suppressed-at-error-level-root-warn");
    expect(atErrorLevel).not.toContain("suppressed-at-error-level-child-warn");

    setLoggerOverride({ level: "fatal", file: logPath });
    passedLogger?.warn?.("suppressed-after-reload-fatal-warn");
    childLogger?.error?.("suppressed-after-reload-fatal-error");
    childLogger?.fatal?.("allowed-after-reload-fatal");

    await vi.waitFor(() => {
      const content = fsSync.readFileSync(logPath, "utf8");
      expect(content).toContain("allowed-after-reload-fatal");
    });

    const atFatalLevel = fsSync.readFileSync(logPath, "utf8");
    expect(atFatalLevel).not.toContain("suppressed-after-reload-fatal-warn");
    expect(atFatalLevel).not.toContain("suppressed-after-reload-fatal-error");
  });

  it("advertises WhatsApp's live version over a stale Baileys pin, else logs the fallback", async () => {
    const logPath = path.join(createTempAuthDir("openclaw-wa-version-log"), "session.log");
    setLoggerOverride({ level: "warn", file: logPath });
    vi.mocked(baileys.fetchLatestBaileysVersion).mockResolvedValue({
      version: [2, 3000, 1043857760],
      isLatest: true,
    });
    vi.mocked(baileys.fetchLatestWaWebVersion)
      .mockResolvedValueOnce({ version: [2, 3000, 1056616254], isLatest: true })
      .mockResolvedValueOnce({ version: [2, 3000, 1], isLatest: false, error: new Error("503") });

    await createWaSocket(false, false, { authDir: createTempAuthDir("openclaw-wa-live") });
    await createWaSocket(false, false, { authDir: createTempAuthDir("openclaw-wa-fallback") });

    const versions = vi.mocked(baileys.makeWASocket).mock.calls.map(([options]) => options.version);
    expect(versions).toEqual([
      [2, 3000, 1056616254],
      [2, 3000, 1043857760],
    ]);
    await vi.waitFor(() =>
      expect(fsSync.readFileSync(logPath, "utf8")).toContain("2.3000.1043857760"),
    );
  });

  it("creates standalone directory sockets without inbound message consumers", async () => {
    const authDir = createTempAuthDir("openclaw-wa-directory-socket");
    const ws = new EventEmitter() as EventEmitter & { close: ReturnType<typeof vi.fn> };
    ws.close = vi.fn();
    const events = [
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
    ];
    for (const event of events) {
      ws.on(event, vi.fn());
    }
    const sock = {
      ev: new EventEmitter(),
      ws,
      groupFetchAllParticipating: vi.fn().mockResolvedValue({}),
    };
    vi.mocked(baileys.makeWASocket).mockReturnValueOnce(sock as never);

    await createWaDirectorySocket(authDir);

    expect(readLastSocketOptions().fireInitQueries).toBe(false);
    for (const event of events) {
      expect(ws.listenerCount(event), event).toBe(0);
    }
  });

  it("prints compact terminal QR output when requested", async () => {
    const authDir = createTempAuthDir("openclaw-wa-terminal-qr");
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);

    try {
      await createWaSocket(true, false, { authDir });
      getLastSocket().ev.emit("connection.update", { qr: "qr-data" });
      await flushCredsUpdate();

      expect(logSpy).toHaveBeenCalledWith(
        "Open the WhatsApp app, go to Linked Devices, then scan this QR:",
      );
      expect(renderQrTerminalMock).toHaveBeenCalledWith("qr-data", { small: true });
      expect(stdoutSpy).toHaveBeenCalledWith("ASCII-QR\n");
    } finally {
      logSpy.mockRestore();
      stdoutSpy.mockRestore();
    }
  });

  it.runIf(process.platform !== "win32")(
    "rejects symlinked creds before Baileys auth state reads",
    async () => {
      const { authDir, targetPath, credsPath } = symlinkedCreds(
        "openclaw-wa-creds-symlink-runtime",
        JSON.stringify({ me: { id: "15551234567@s.whatsapp.net" } }),
      );

      await expect(createWaSocket(false, false, { authDir })).rejects.toThrow(
        "creds.json must be a regular file or missing",
      );

      expect(useMultiFileAuthStateMock).not.toHaveBeenCalled();
      expect(fsSync.lstatSync(credsPath).isSymbolicLink()).toBe(true);
      expect(fsSync.readFileSync(targetPath, "utf-8")).toContain("15551234567");
    },
  );

  it.runIf(process.platform !== "win32")(
    "rejects symlinked auth directories before Baileys auth state reads",
    async () => {
      const rootDir = createTempAuthDir("openclaw-wa-authdir-symlink-runtime");
      const targetAuthDir = path.join(rootDir, "target-auth");
      const authDir = path.join(rootDir, "linked-auth");
      fsSync.mkdirSync(targetAuthDir);
      fsSync.writeFileSync(
        path.join(targetAuthDir, "creds.json"),
        JSON.stringify({ me: { id: "15551234567@s.whatsapp.net" } }),
        "utf-8",
      );
      fsSync.symlinkSync(targetAuthDir, authDir, "dir");

      await expect(createWaSocket(false, false, { authDir })).rejects.toThrow(
        "creds.json must be a regular file or missing",
      );

      expect(useMultiFileAuthStateMock).not.toHaveBeenCalled();
      expect(fsSync.lstatSync(authDir).isSymbolicLink()).toBe(true);
    },
  );

  it.runIf(process.platform !== "win32")(
    "rejects symlinked auth directory parents before creating the auth directory",
    async () => {
      const { authDir, target } = symlinkedParent("openclaw-wa-auth-parent-symlink-runtime");

      await expect(createWaSocket(false, false, { authDir })).rejects.toThrow(
        "creds.json must be a regular file or missing",
      );

      expect(useMultiFileAuthStateMock).not.toHaveBeenCalled();
      expect(fsSync.existsSync(target)).toBe(false);
    },
  );

  it.runIf(process.platform !== "win32")(
    "rejects symlinked creds before atomic credential saves",
    async () => {
      const { authDir, targetPath, credsPath } = symlinkedCreds(
        "openclaw-wa-creds-symlink-save",
        "keep",
      );

      await expect(
        writeCredsJsonAtomically(authDir, { me: { id: "15551234567@s.whatsapp.net" } }),
      ).rejects.toThrow("creds.json must be a regular file or missing");

      expect(fsSync.lstatSync(credsPath).isSymbolicLink()).toBe(true);
      expect(fsSync.readFileSync(targetPath, "utf-8")).toBe("keep");
    },
  );

  it.runIf(process.platform !== "win32")(
    "rejects symlinked credential parents before atomic credential saves",
    async () => {
      const { authDir, target } = symlinkedParent("openclaw-wa-creds-parent-symlink-save");

      await expect(
        writeCredsJsonAtomically(authDir, { me: { id: "15551234567@s.whatsapp.net" } }),
      ).rejects.toThrow("creds.json must be a regular file or missing");

      expect(fsSync.existsSync(target)).toBe(false);
    },
  );

  it("passes explicit Baileys socket timing overrides", async () => {
    await createWaSocket(false, false, {
      keepAliveIntervalMs: 10_000,
      connectTimeoutMs: 90_000,
      defaultQueryTimeoutMs: 120_000,
    });

    const passed = readLastSocketOptions();
    expect(passed.keepAliveIntervalMs).toBe(10_000);
    expect(passed.connectTimeoutMs).toBe(90_000);
    expect(passed.defaultQueryTimeoutMs).toBe(120_000);
  });

  it("answers retry receipts only through getMessage, not Baileys' received-message cache", async () => {
    const received = { message: { conversation: "someone else wrote this" }, timestamp: 0 };
    const retryCache = (getRecentMessage = vi.fn((_to: string, _id: string) => received)) => ({
      ev: new EventEmitter(),
      ws: { close: vi.fn() },
      messageRetryManager: { getRecentMessage },
    });
    const gatewaySock = retryCache();
    const plainSock = retryCache();
    vi.mocked(baileys.makeWASocket)
      .mockReturnValueOnce(gatewaySock as never)
      .mockReturnValueOnce(plainSock as never);

    await createWaSocket(false, false, { getMessage: async () => undefined });
    await createWaSocket(false, false);

    expect(gatewaySock.messageRetryManager.getRecentMessage("123@g.us", "peer")).toBeUndefined();
    expect(plainSock.messageRetryManager.getRecentMessage("123@g.us", "peer")).toBe(received);
  });

  it("uses OPENCLAW_WHATSAPP_WEB_SOCKET_URL as the default Baileys WebSocket URL", async () => {
    vi.stubEnv(OPENCLAW_WHATSAPP_WEB_SOCKET_URL_ENV, " ws://127.0.0.1:49153/ws/chat ");

    await createWaSocket(false, false);

    expect(readLastSocketOptions().waWebSocketUrl).toBe("ws://127.0.0.1:49153/ws/chat");
  });

  it("ignores blank Baileys WebSocket URL environment overrides", async () => {
    vi.stubEnv(OPENCLAW_WHATSAPP_WEB_SOCKET_URL_ENV, " ");

    await createWaSocket(false, false);

    expect(readLastSocketOptions().waWebSocketUrl).toBeUndefined();
  });

  it("rejects invalid OPENCLAW_WHATSAPP_WEB_SOCKET_URL values", async () => {
    vi.stubEnv(OPENCLAW_WHATSAPP_WEB_SOCKET_URL_ENV, "http://127.0.0.1:14567/ws");

    await expect(createWaSocket(false, false)).rejects.toThrow(
      "OPENCLAW_WHATSAPP_WEB_SOCKET_URL must use ws:// or wss://.",
    );
    expect(baileys.makeWASocket).not.toHaveBeenCalled();
  });

  it("preserves explicit Baileys WebSocket URL options over invalid environment", async () => {
    vi.stubEnv(OPENCLAW_WHATSAPP_WEB_SOCKET_URL_ENV, "http://127.0.0.1:49153/ws/chat");

    await createWaSocket(false, false, { waWebSocketUrl: " ws://127.0.0.1:49154/ws/chat " });

    expect(readLastSocketOptions().waWebSocketUrl).toBe("ws://127.0.0.1:49154/ws/chat");
  });

  it("keeps one-argument callers on the old no-timeout wait policy", async () => {
    const ev = new EventEmitter();
    const promise = waitForWaConnection({ ev } as unknown as ReturnType<
      typeof baileys.makeWASocket
    >);
    ev.emit("connection.update", { connection: "open" });
    await expect(promise).resolves.toBeUndefined();
  });

  it("preserves the underlying Baileys disconnect error", async () => {
    const { ev, promise } = connectionWait({ timeout: "none" });
    const disconnectError = Object.assign(new Error("logged out"), {
      output: { statusCode: 401 },
    });
    ev.emit("connection.update", {
      connection: "close",
      lastDisconnect: { date: new Date(), error: disconnectError },
    });
    const error = await promise.catch((caught: unknown) => caught);
    expect(error).toBe(disconnectError);
    expect(error).toMatchObject({ message: "logged out", output: { statusCode: 401 } });
  });

  it("rejects after timeout with no connection event", async () => {
    vi.useFakeTimers();
    const { ev, promise } = connectionWait({ timeoutMs: 100 });
    vi.advanceTimersByTime(100);
    const error = await promise.catch((err: unknown) => err);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain("timed out after 100ms");
    expect(error).toMatchObject({ output: { statusCode: 408 } });
    expect(ev.listenerCount("connection.update")).toBe(0);
    vi.useRealTimers();
  });

  it("clears timeout when connection opens before timeout", async () => {
    vi.useFakeTimers();
    const { ev, promise } = connectionWait({ timeoutMs: 5000 });
    ev.emit("connection.update", { connection: "open" });
    await expect(promise).resolves.toBeUndefined();
    expect(ev.listenerCount("connection.update")).toBe(0);
    vi.useRealTimers();
  });

  it("logWebSelfId prints cached lid details when creds include a lid", () => {
    const authDir = createTempAuthDir("openclaw-wa-log-self-lid");
    fsSync.writeFileSync(
      path.join(authDir, "creds.json"),
      JSON.stringify({
        me: {
          id: "12345@s.whatsapp.net",
          lid: "777@lid",
        },
      }),
      "utf-8",
    );
    const runtime = createRuntimeSpies();

    logWebSelfId(authDir, runtime as never, true);

    expectRuntimeLogContaining(
      runtime,
      "Web Channel: +12345 (jid 12345@s.whatsapp.net, lid 777@lid)",
    );
  });

  it("formatError prints Boom-like payload message", () => {
    const result = formatError({
      error: {
        isBoom: true,
        output: {
          statusCode: 408,
          payload: {
            statusCode: 408,
            error: "Request Time-out",
            message: "QR refs attempts ended",
          },
        },
      },
    });
    for (const detail of ["status=408", "Request Time-out", "QR refs attempts ended"]) {
      expect(result).toContain(detail);
    }
  });

  it("formatError keeps truncated object details free of lone surrogates", () => {
    const emptyEnvelope = JSON.stringify({ detail: "" }, null, 2);
    const insertionIndex = emptyEnvelope.indexOf('""') + 1;
    const detail = `${"a".repeat(799 - insertionIndex)}😀tail`;
    const loneSurrogate = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u;

    const result = formatError({ detail });

    expect(result.endsWith("…")).toBe(true);
    expect(result).not.toMatch(loneSurrogate);
  });

  it("does not clobber creds backup when creds.json is corrupted", async () => {
    const authDir = createTempAuthDir("openclaw-wa-corrupt-backup");
    const backupPath = path.join(authDir, "creds.json.bak");
    fsSync.writeFileSync(path.join(authDir, "creds.json"), "{", "utf-8");
    const openMock = mockFsOpenForCredsWrites();

    try {
      await createWaSocket(false, false, { authDir });
      await emitCredsUpdate(authDir);

      expect(fsSync.existsSync(backupPath)).toBe(false);
      expect(openMock.tempHandles).toHaveLength(1);
    } finally {
      openMock.restore();
    }
  });

  it("revalidates setup ownership immediately before a delayed creds.update write", async () => {
    const authDir = createTempAuthDir("openclaw-wa-guarded-creds");
    const { guardError, revoke, beforeCredentialPersistence, onCredentialPersistenceError } =
      credentialGuard();

    await createWaSocket(false, false, {
      authDir,
      beforeCredentialPersistence,
      onCredentialPersistenceError,
    });
    expect(beforeCredentialPersistence).toHaveBeenCalledTimes(1);

    revoke();
    const sock = getLastSocket();
    sock.ev.emit("creds.update", {});
    await waitForCredsSaveQueue(authDir);

    expect(beforeCredentialPersistence).toHaveBeenCalledTimes(2);
    expect(onCredentialPersistenceError).toHaveBeenCalledWith(guardError);
    expect(fsSync.existsSync(path.join(authDir, "creds.json"))).toBe(false);
    expect(sock.ws.close).toHaveBeenCalledTimes(1);
  });

  it("revalidates setup ownership before Baileys persists signal keys", async () => {
    const authDir = createTempAuthDir("openclaw-wa-guarded-keys");
    const { guardError, revoke, beforeCredentialPersistence, onCredentialPersistenceError } =
      credentialGuard();
    const onCredentialPersistenceTask = vi.fn();

    await createWaSocket(false, false, {
      authDir,
      beforeCredentialPersistence,
      onCredentialPersistenceError,
      onCredentialPersistenceTask,
    });
    revoke();
    const guardedKeys = readLastSocketOptions().auth.keys;

    await expect(
      guardedKeys.set({
        "pre-key": { test: { public: Buffer.from("public"), private: Buffer.from("private") } },
      }),
    ).rejects.toBe(guardError);
    expect(beforeCredentialPersistence).toHaveBeenCalledTimes(2);
    expect(onCredentialPersistenceError).toHaveBeenCalledWith(guardError);
    expect(onCredentialPersistenceTask).toHaveBeenCalledTimes(1);
    expect(getLastSocket().ws.close).toHaveBeenCalledTimes(1);
  });

  it("serializes creds.update saves to avoid overlapping writes", async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const gate = Promise.withResolvers<void>();

    const authDir = createTempAuthDir("openclaw-wa-queue");
    const openMock = mockFsOpenForCredsWrites({
      onTempWrite: async (filePath) => {
        if (filePath.startsWith(authDir)) {
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
          await gate.promise;
          inFlight -= 1;
        }
      },
    });

    await createWaSocket(false, false, { authDir });
    const sock = getLastSocket();

    sock.ev.emit("creds.update", {});
    sock.ev.emit("creds.update", {});

    try {
      await vi.waitFor(() => {
        expect(inFlight).toBe(1);
      });
    } finally {
      gate.resolve();
    }

    await waitForCredsSaveQueue(authDir);

    expect(openMock.tempHandles).toHaveLength(3);
    expect(maxInFlight).toBe(1);
    expect(inFlight).toBe(0);
    openMock.restore();
  });

  it("lets different authDir queues flush independently", async () => {
    const queues = ["a", "b"].map((id) => ({
      authDir: createTempAuthDir(`openclaw-wa-${id}`),
      gate: Promise.withResolvers<void>(),
      inFlight: 0,
    }));
    const onError = vi.fn();
    for (const queue of queues) {
      enqueueCredsSave(
        queue.authDir,
        async () => {
          queue.inFlight += 1;
          await queue.gate.promise;
          queue.inFlight -= 1;
        },
        onError,
      );
    }

    try {
      await vi.waitFor(() => {
        expect(queues.map((queue) => queue.inFlight)).toEqual([1, 1]);
      });
    } finally {
      for (const queue of queues) {
        queue.gate.resolve();
      }
    }

    await Promise.all(queues.map((queue) => waitForCredsSaveQueue(queue.authDir)));
    expect(queues.map((queue) => queue.inFlight)).toEqual([0, 0]);
    expect(onError).not.toHaveBeenCalled();
  });

  it("rotates creds backup when creds.json is valid JSON", async () => {
    const authDir = createTempAuthDir("openclaw-wa-rotate-backup");
    const credsPath = path.join(authDir, "creds.json");
    const backupPath = path.join(authDir, "creds.json.bak");
    fsSync.writeFileSync(credsPath, "{}", "utf-8");
    const openMock = mockFsOpenForCredsWrites();

    try {
      await createWaSocket(false, false, { authDir });
      await emitCredsUpdate(authDir);

      expect(fsSync.readFileSync(backupPath, "utf-8")).toBe("{}");
      expect(openMock.tempHandles).toHaveLength(2);
    } finally {
      openMock.restore();
    }
  });

  it.runIf(process.platform !== "win32")(
    "does not rotate creds backup through a symlinked backup path",
    async () => {
      const authDir = createTempAuthDir("openclaw-wa-rotate-backup-symlink");
      const credsPath = path.join(authDir, "creds.json");
      const backupPath = path.join(authDir, "creds.json.bak");
      const targetPath = path.join(authDir, "backup-target.json");
      fsSync.writeFileSync(credsPath, "{}", "utf-8");
      fsSync.writeFileSync(targetPath, "keep", "utf-8");
      fsSync.symlinkSync(targetPath, backupPath);

      await createWaSocket(false, false, { authDir });
      await emitCredsUpdate(authDir);

      expect(fsSync.lstatSync(backupPath).isSymbolicLink()).toBe(true);
      expect(fsSync.readFileSync(targetPath, "utf-8")).toBe("keep");
    },
  );

  it("writes creds.json atomically via temp file and rename", async () => {
    const authDir = createTempAuthDir("openclaw-wa-creds-atomic-write");
    const credsPath = path.join(authDir, "creds.json");
    const openMock = mockFsOpenForCredsWrites();
    const renameSpy = vi.spyOn(fs, "rename");
    const rmSpy = vi.spyOn(fs, "rm");

    try {
      await writeCredsJsonAtomically(authDir, { me: { id: "123@s.whatsapp.net" } });

      const write = requireValue(openMock.writes[0], "WhatsApp credential write");
      const tempHandle = requireValue(openMock.tempHandles[0], "WhatsApp credential handle");
      expect(write.filePath).toContain(path.join(authDir, ".creds."));
      expect(typeof write.data).toBe("string");
      expect(tempHandle.mode).toBe(0o600);
      expect(tempHandle.flags).toBe("wx");
      expect(openMock.tempHandles).toHaveLength(1);
      expect(tempHandle.chmod).toHaveBeenCalledWith(0o600);
      expect(tempHandle.sync).toHaveBeenCalledTimes(1);
      expect(tempHandle.close).toHaveBeenCalledTimes(1);
      expect(renameSpy).toHaveBeenCalledExactlyOnceWith(tempHandle.filePath, credsPath);
      expect(rmSpy).not.toHaveBeenCalled();
      expect(openMock.dirHandles).toHaveLength(1);
      expect(openMock.dirHandles[0]?.sync).toHaveBeenCalledTimes(1);
      expect(openMock.dirHandles[0]?.close).toHaveBeenCalledTimes(1);
      expect(JSON.parse(fsSync.readFileSync(credsPath, "utf8"))).toEqual({
        me: { id: "123@s.whatsapp.net" },
      });
      expect(fsSync.statSync(credsPath).mode & 0o777).toBe(0o600);
      if (process.platform !== "win32") {
        const parentHandle = requireValue(
          openMock.handles.find(
            ({ filePath, flags }) => filePath === authDir && typeof flags === "number",
          ),
          "pinned WhatsApp credential directory",
        );
        expect(parentHandle.flags).toBe(
          fsSync.constants.O_RDONLY |
            fsSync.constants.O_DIRECTORY |
            fsSync.constants.O_NOFOLLOW |
            fsSync.constants.O_NONBLOCK,
        );
        expect(parentHandle.chmod).not.toHaveBeenCalled();
        expect(parentHandle.close).toHaveBeenCalledTimes(1);
        expect(fsSync.statSync(authDir).mode & 0o777).toBe(0o700);
      }
    } finally {
      openMock.restore();
      renameSpy.mockRestore();
      rmSpy.mockRestore();
    }
  });

  it("keeps the previous creds.json valid if the atomic rename fails", async () => {
    const authDir = createTempAuthDir("openclaw-wa-creds-atomic");
    const credsPath = path.join(authDir, "creds.json");
    const originalCreds = { me: { id: "old@s.whatsapp.net" } };
    const nextCreds = { me: { id: "new@s.whatsapp.net" } };
    fsSync.writeFileSync(credsPath, JSON.stringify(originalCreds), "utf-8");
    const rename = fs.rename.bind(fs);
    const renameSpy = vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
      if (
        typeof from === "string" &&
        typeof to === "string" &&
        from.startsWith(path.join(authDir, ".creds.")) &&
        to === credsPath
      ) {
        throw new Error("simulated atomic rename failure");
      }
      return rename(from, to);
    });

    useMultiFileAuthStateMock.mockResolvedValueOnce({
      state: {
        creds: nextCreds as never,
        keys: {} as never,
      },
      saveCreds: vi.fn(),
    });

    await createWaSocket(false, false, { authDir });
    await emitCredsUpdate(authDir);

    const raw = fsSync.readFileSync(credsPath, "utf-8");
    const tempEntries = fsSync
      .readdirSync(authDir)
      .filter((entry) => entry.startsWith(".creds.") && entry.endsWith(".tmp"));

    const primaryRenameCalls = renameSpy.mock.calls.filter(
      ([from, to]) =>
        typeof from === "string" &&
        typeof to === "string" &&
        from.startsWith(path.join(authDir, ".creds.")) &&
        to === credsPath,
    );
    expect(primaryRenameCalls).toHaveLength(1);
    const parsedCreds = JSON.parse(raw) as unknown;
    expect(parsedCreds).toEqual(originalCreds);
    expect(tempEntries).toHaveLength(0);

    renameSpy.mockRestore();
  });
});
