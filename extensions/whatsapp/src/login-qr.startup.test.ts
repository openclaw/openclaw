import { EventEmitter } from "node:events";
import { setImmediate as nextTask } from "node:timers/promises";
import { useAutoCleanupTempDirTracker } from "openclaw/plugin-sdk/test-env";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createMockBaileys } from "../../../test/mocks/baileys.js";
import { createAsyncGate } from "../../test-support/async-gate.test-support.js";
import { resolveWhatsAppAuthDir } from "./accounts.js";
import * as credsFiles from "./creds-files.js";
import { enqueueCredsSave } from "./creds-persistence.js";
import { startWebLoginWithQr, waitForWebLogin } from "./login-qr.js";
import { renderQrPngDataUrl } from "./qr-image.js";
import { readWebAuthExistsForDecision, waitForCredsSaveQueue } from "./session.js";

const makeSocket = vi.hoisted(() => vi.fn());
vi.mock(import("./qr-image.js"), { spy: true });
vi.mock(import("./session.runtime.js"), async (importOriginal) => ({
  ...(await importOriginal()),
  ...createMockBaileys().mod,
  makeWASocket: makeSocket,
}));

const dirs = useAutoCleanupTempDirTracker(afterEach);
const linked = { outcome: "stable", exists: true };
const unlinked = { outcome: "stable", exists: false };

beforeEach(() => {
  vi.stubEnv("OPENCLAW_OAUTH_DIR", dirs.make("whatsapp-login-"));
  makeSocket.mockReset();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

function holdNextCredentialRead() {
  const read = createAsyncGate();
  const readFile = credsFiles.readWebCredsJsonRaw;
  vi.spyOn(credsFiles, "readWebCredsJsonRaw").mockImplementationOnce(async (path) => {
    const contents = await readFile(path);
    await read.wait();
    return contents;
  });
  return read;
}

function nextSocket() {
  const ws = {
    isClosed: false,
    close: vi.fn(() => {
      ws.isClosed = true;
    }),
  };
  const socket = { ev: new EventEmitter(), ws };
  const opened = Promise.withResolvers<typeof socket>();
  makeSocket.mockImplementationOnce(() => {
    setImmediate(() => opened.resolve(socket));
    return socket;
  });
  return opened.promise;
}

type LoginSocket = Awaited<ReturnType<typeof nextSocket>>;

function restartSocket(socket: LoginSocket, statusCode: 401 | 515) {
  const opening = nextSocket();
  const error = Object.assign(new Error("Disconnected"), { output: { statusCode } });
  socket.ev.emit("connection.update", { connection: "close", lastDisconnect: { error } });
  return opening;
}

async function confirmScan(accountId: string, socket: LoginSocket) {
  socket.ev.emit("creds.update", {});
  socket.ev.emit("connection.update", { connection: "open" });
  expect((await waitForWebLogin({ accountId })).connected).toBe(true);
  expect(socket.ws.close).toHaveBeenCalledOnce();
}

async function saveCredentials(socket: LoginSocket, authDir: string) {
  socket.ev.emit("creds.update", {});
  await waitForCredsSaveQueue(authDir);
  expect(await readWebAuthExistsForDecision(authDir)).toEqual(linked);
}

async function startPendingLogin(accountId: string) {
  const { authDir } = resolveWhatsAppAuthDir({ cfg: {}, accountId });
  const opening = nextSocket();
  const first = startWebLoginWithQr({ accountId });
  const socket = await opening;
  async function saveLink() {
    socket.ev.emit("connection.update", { qr: "first" });
    expect((await first).qrDataUrl).toBeTruthy();
    await saveCredentials(socket, authDir);
  }
  return { socket, authDir, first, saveLink };
}

async function expectRetired(socket: LoginSocket, authDir: string) {
  expect(socket.ws.close).toHaveBeenCalledOnce();
  expect(await readWebAuthExistsForDecision(authDir)).toEqual(unlinked);
  socket.ev.emit("creds.update", {});
  await waitForCredsSaveQueue(authDir);
  expect(await readWebAuthExistsForDecision(authDir)).toEqual(unlinked);
}

it("prevents a pairing restart from restoring credentials after a forced relink", async () => {
  const accountId = "relink";
  const { socket, authDir, saveLink } = await startPendingLogin(accountId);
  await saveLink();
  const old = await restartSocket(socket, 515);

  makeSocket.mockImplementationOnce(() => {
    throw new Error("Relink failed");
  });
  const retry = await startWebLoginWithQr({ accountId, force: true });
  expect(retry.message).toContain("Relink failed");
  await expectRetired(old, authDir);
  expect((await waitForWebLogin({ accountId })).code).toBe("qr-expired");
});

it("retires the earlier socket when automatic logout clears its saved link", async () => {
  const accountId = "automatic-logout";
  const { socket, authDir, saveLink } = await startPendingLogin(accountId);
  const retryOpening = nextSocket();
  const retry = startWebLoginWithQr({ accountId });
  const second = await retryOpening;
  await saveLink();

  const recovery = await restartSocket(second, 401);
  await expectRetired(socket, authDir);
  recovery.ev.emit("connection.update", { connection: "close" });
  expect((await retry).qrDataUrl).toBeUndefined();
  expect((await waitForWebLogin({ accountId })).code).toBe("qr-expired");
});

it.each(["pending", "published"])(
  "retires a newer socket when the %s login logs out",
  async (phase) => {
    const accountId = `logout-${phase}`;
    const { socket, authDir, first } = await startPendingLogin(accountId);
    await saveCredentials(socket, authDir);
    const opening = nextSocket();
    const retry = startWebLoginWithQr({ accountId });
    const newer = await opening;
    if (phase === "published") {
      socket.ev.emit("connection.update", { qr: "first" });
      expect((await first).qrDataUrl).toBeTruthy();
    }

    const recovery = await restartSocket(socket, 401);
    await expectRetired(newer, authDir);
    expect((await retry).qrDataUrl).toBeUndefined();
    recovery.ev.emit("connection.update", { qr: "fresh" });
    const login =
      phase === "pending"
        ? await first
        : await waitForWebLogin({ accountId, currentQrDataUrl: (await first).qrDataUrl });
    expect(login.qrDataUrl).toBeTruthy();
    await confirmScan(accountId, recovery);
  },
);

it("lets a retry still reading auth reuse the fresh QR after logout", async () => {
  const accountId = "logout-before-socket";
  const { socket, saveLink, first } = await startPendingLogin(accountId);
  await saveLink();
  const read = holdNextCredentialRead();
  const retry = startWebLoginWithQr({ accountId });
  await read.entered;

  const recovery = await restartSocket(socket, 401);
  recovery.ev.emit("connection.update", { qr: "fresh" });
  const currentQrDataUrl = (await first).qrDataUrl;
  const fresh = await waitForWebLogin({ accountId, currentQrDataUrl });
  expect(fresh.qrDataUrl).toBeTruthy();
  expect(fresh.qrDataUrl).not.toBe(currentQrDataUrl);
  read.release();
  expect((await retry).qrDataUrl).toBe(fresh.qrDataUrl);
  await confirmScan(accountId, recovery);
});

it("expires a wait on logout while the previous connection is still reading credentials", async () => {
  const accountId = "logout-during-wait";
  const { socket, saveLink } = await startPendingLogin(accountId);
  await saveLink();
  const read = holdNextCredentialRead();
  const waiting = waitForWebLogin({ accountId, timeoutMs: 1000 });
  await nextTask();
  socket.ev.emit("connection.update", { connection: "open" });
  await read.entered;
  const opening = nextSocket();
  const retry = startWebLoginWithQr({ accountId, force: true });
  const fresh = await opening;
  expect(socket.ws.close).toHaveBeenCalledOnce();
  const result = await waiting;
  read.release();
  expect(result.code).toBe("qr-expired");
  fresh.ev.emit("connection.update", { qr: "fresh" });
  expect((await retry).qrDataUrl).toBeTruthy();
  await confirmScan(accountId, fresh);
});

it("discards a disconnected retry QR after clearing the previous link", async () => {
  const accountId = "relink-disconnect";
  const { socket, authDir, saveLink } = await startPendingLogin(accountId);
  await saveLink();
  const opening = nextSocket();
  const beforeCredentialPersistence = vi.fn(async () => {});
  const retry = startWebLoginWithQr({ accountId, force: true, beforeCredentialPersistence });
  const replacement = await opening;
  expect(socket.ws.close).toHaveBeenCalledOnce();
  expect(await readWebAuthExistsForDecision(authDir)).toEqual(unlinked);

  const checking = createAsyncGate();
  beforeCredentialPersistence.mockImplementationOnce(checking.wait);
  replacement.ev.emit("connection.update", { qr: "retry" });
  await checking.entered;
  const error = Object.assign(new Error("Timed out"), { output: { statusCode: 408 } });
  const reconnecting = Promise.withResolvers<void>();
  makeSocket.mockImplementationOnce(() => {
    reconnecting.resolve();
    throw new Error("Recovery socket failed");
  });
  replacement.ev.emit("connection.update", { connection: "close", lastDisconnect: { error } });
  await reconnecting.promise;
  checking.release();

  const result = await retry;
  expect(result.qrDataUrl).toBeUndefined();
  expect(result.message).toContain("Recovery socket failed");
  expect(replacement.ws.close).toHaveBeenCalledOnce();
  expect((await waitForWebLogin({ accountId })).code).toBe("qr-expired");
});

it.each(["auth", "socket"])("keeps early waits attached during %s startup", async (phase) => {
  const accountId = `early-${phase}`;
  const checking = createAsyncGate();
  if (phase === "auth") {
    const { authDir } = resolveWhatsAppAuthDir({ cfg: {}, accountId });
    enqueueCredsSave(authDir, checking.wait, (error) => {
      throw error;
    });
    await checking.entered;
  }
  const opening = nextSocket();
  const first = startWebLoginWithQr({ accountId });
  if (phase === "auth") {
    await nextTask();
    expect(makeSocket).not.toHaveBeenCalled();
  } else {
    await opening;
  }
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const early = waitForWebLogin({ accountId, timeoutMs: 1000 });
  await nextTask();
  await vi.advanceTimersByTimeAsync(1000);
  const timeout = await early;
  vi.useRealTimers();

  const refresh = waitForWebLogin({ accountId, currentQrDataUrl: "previous" });
  const scan = waitForWebLogin({ accountId });
  await nextTask();
  checking.release();
  const socket = await opening;
  socket.ev.emit("connection.update", { qr: "first" });
  const shown = await first;
  const refreshed = await refresh;
  socket.ev.emit("creds.update", {});
  socket.ev.emit("connection.update", { connection: "open" });
  const scanned = await scan;
  expect(timeout.code).toBe("wait-timeout");
  expect(shown.qrDataUrl).toBeTruthy();
  expect(refreshed.qrDataUrl).toBe(shown.qrDataUrl);
  expect(scanned.connected).toBe(true);
  expect(socket.ws.close).toHaveBeenCalledOnce();
});

it("accepts a QR received before the timeout even if rendering finishes later", async () => {
  const accountId = "slow-render";
  const render = Promise.withResolvers<string>();
  vi.mocked(renderQrPngDataUrl).mockReturnValueOnce(render.promise);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const opening = nextSocket();
  const first = startWebLoginWithQr({ accountId, timeoutMs: 5000 });
  const socket = await opening;
  socket.ev.emit("connection.update", { qr: "slow" });
  expect(renderQrPngDataUrl).toHaveBeenCalledWith("slow");
  await vi.advanceTimersByTimeAsync(5000);
  render.resolve("image:slow");
  const result = await first;
  vi.useRealTimers();

  expect(result.qrDataUrl).toBe("image:slow");
  await confirmScan(accountId, socket);
});
