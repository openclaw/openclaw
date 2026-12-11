import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import path from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { setLoggerOverride } from "openclaw/plugin-sdk/runtime-env";
import { useAutoCleanupTempDirTracker } from "openclaw/plugin-sdk/test-env";
import { afterEach, describe, expect, it, vi } from "vitest";
import { session, renderQrTerminal, readLastSocketOptions } from "./session-test-helpers.js";
import { DEFAULT_WHATSAPP_SOCKET_TIMING } from "./socket-timing.js";
import { baileys, getLastSocket } from "./test-helpers.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

describe("web session socket construction", () => {
  it("creates WA socket with QR handler", async () => {
    await session.createWaSocket(true, false, {
      authDir: tempDirs.make("openclaw-wa-creds-test-"),
    });
    const passed = readLastSocketOptions();
    expect(passed.printQRInTerminal).toBe(false);
    expect(passed.fireInitQueries).toBe(true);
    expect(passed.keepAliveIntervalMs).toBe(DEFAULT_WHATSAPP_SOCKET_TIMING.keepAliveIntervalMs);
    expect(passed.connectTimeoutMs).toBe(DEFAULT_WHATSAPP_SOCKET_TIMING.connectTimeoutMs);
    expect(passed.defaultQueryTimeoutMs).toBe(DEFAULT_WHATSAPP_SOCKET_TIMING.defaultQueryTimeoutMs);
    expect(passed.browser).toEqual(["openclaw", "cli", expect.any(String)]);
    const passedLogger = passed.logger;
    expect(passedLogger?.level).toBe("silent");
    if (typeof passedLogger?.trace !== "function") {
      throw new Error("expected WhatsApp socket logger trace no-op");
    }
    passedLogger.trace("ignored");
  });

  it("advertises WhatsApp's live version over a stale Baileys pin, else logs the fallback", async () => {
    const logPath = path.join(tempDirs.make("openclaw-wa-version-log-"), "session.log");
    setLoggerOverride({ level: "warn", file: logPath });
    vi.mocked(baileys.fetchLatestBaileysVersion).mockResolvedValue({
      version: [2, 3000, 1043857760],
      isLatest: true,
    });
    vi.mocked(baileys.fetchLatestWaWebVersion)
      .mockResolvedValueOnce({ version: [2, 3000, 1056616254], isLatest: true })
      .mockResolvedValueOnce({ version: [2, 3000, 1], isLatest: false, error: new Error("503") });

    await session.createWaSocket(false, false, { authDir: tempDirs.make("openclaw-wa-live-") });
    await session.createWaSocket(false, false, {
      authDir: tempDirs.make("openclaw-wa-fallback-"),
    });

    const versions = vi.mocked(baileys.makeWASocket).mock.calls.map(([options]) => options.version);
    expect(versions).toEqual([
      [2, 3000, 1056616254],
      [2, 3000, 1043857760],
    ]);
    await vi.waitFor(async () =>
      expect(await fs.readFile(logPath, "utf8")).toContain("2.3000.1043857760"),
    );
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

    await session.createWaSocket(false, false, { getMessage: async () => undefined });
    await session.createWaSocket(false, false);

    expect(gatewaySock.messageRetryManager.getRecentMessage("123@g.us", "peer")).toBeUndefined();
    expect(plainSock.messageRetryManager.getRecentMessage("123@g.us", "peer")).toBe(received);
  });

  it("creates standalone directory sockets without inbound message consumers", async () => {
    const authDir = tempDirs.make("openclaw-wa-directory-socket-");
    const ws = new EventEmitter() as EventEmitter & { close: ReturnType<typeof vi.fn> };
    ws.close = vi.fn();
    ws.on("CB:message", vi.fn());
    ws.on("CB:call", vi.fn());
    ws.on("CB:receipt", vi.fn());
    ws.on("CB:notification", vi.fn());
    ws.on("CB:ack,class:message", vi.fn());
    ws.on("CB:presence", vi.fn());
    ws.on("CB:chatstate", vi.fn());
    ws.on("CB:ib,,dirty", vi.fn());
    ws.on("CB:ib,,offline_preview", vi.fn());
    ws.on("CB:ib,,offline", vi.fn());
    ws.on("CB:ib,,edge_routing", vi.fn());
    const sock = {
      ev: new EventEmitter(),
      ws,
      groupFetchAllParticipating: vi.fn().mockResolvedValue({}),
    };
    vi.mocked(baileys.makeWASocket).mockReturnValueOnce(sock as never);

    await session.createWaDirectorySocket(authDir);

    expect(readLastSocketOptions().fireInitQueries).toBe(false);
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
      expect(ws.listenerCount(event), event).toBe(0);
    }
  });

  it("prints compact terminal QR output when requested", async () => {
    const authDir = tempDirs.make("openclaw-wa-terminal-qr-");
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);

    try {
      await session.createWaSocket(true, false, { authDir });
      getLastSocket().ev.emit("connection.update", { qr: "qr-data" });
      await nextTurn();

      expect(logSpy).toHaveBeenCalledWith(
        "Open the WhatsApp app, go to Linked Devices, then scan this QR:",
      );
      expect(renderQrTerminal).toHaveBeenCalledWith("qr-data", { small: true });
      expect(stdoutSpy).toHaveBeenCalledWith("ASCII-QR\n");
    } finally {
      logSpy.mockRestore();
      stdoutSpy.mockRestore();
    }
  });
});
