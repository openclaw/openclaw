import { EventEmitter } from "node:events";
import { setImmediate as nextTask } from "node:timers/promises";
import { useAutoCleanupTempDirTracker } from "openclaw/plugin-sdk/test-env";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createMockBaileys } from "../../../test/mocks/baileys.js";
import { createAsyncGate } from "../../test-support/async-gate.test-support.js";
import { resolveWhatsAppAuthDir } from "./accounts.js";
import * as credsFiles from "./creds-files.js";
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

let accountId: string;
beforeEach(({ task }) => {
  accountId = task.id;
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

function nextSocket(beforeOpen?: () => void) {
  const ws = {
    isClosed: false,
    close: vi.fn(() => {
      ws.isClosed = true;
    }),
  };
  const socket = { ev: new EventEmitter(), ws };
  const opened = Promise.withResolvers<typeof socket>();
  makeSocket.mockImplementationOnce(() => {
    beforeOpen?.();
    setImmediate(() => opened.resolve(socket));
    return socket;
  });
  return opened.promise;
}

type StartOptions = Parameters<typeof startWebLoginWithQr>[0];
type LoginSocket = Awaited<ReturnType<typeof nextSocket>>;

function disconnect(socket: LoginSocket, statusCode: 401 | 408 | 515) {
  const error = Object.assign(new Error("Disconnected"), { output: { statusCode } });
  socket.ev.emit("connection.update", { connection: "close", lastDisconnect: { error } });
}

function restartSocket(socket: LoginSocket, statusCode: 401 | 515) {
  const opening = nextSocket();
  disconnect(socket, statusCode);
  return opening;
}

async function confirmScan(socket: LoginSocket) {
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

async function startPendingLogin(opts?: StartOptions) {
  const { authDir } = resolveWhatsAppAuthDir({ cfg: {}, accountId });
  const opening = nextSocket();
  const first = startWebLoginWithQr({ ...opts, accountId });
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
  const { socket, authDir, saveLink } = await startPendingLogin();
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
  const { socket, authDir, saveLink } = await startPendingLogin();
  const { socket: second, first: retry } = await startPendingLogin();
  await saveLink();

  const recovery = await restartSocket(second, 401);
  await expectRetired(socket, authDir);
  recovery.ev.emit("connection.update", { connection: "close" });
  expect((await retry).qrDataUrl).toBeUndefined();
  expect((await waitForWebLogin({ accountId })).code).toBe("qr-expired");
});

it.each(["pending", "published"])("retires a newer socket on %s logout", async (phase) => {
  const { socket, authDir, first } = await startPendingLogin();
  await saveCredentials(socket, authDir);
  const { socket: newer, first: retry } = await startPendingLogin();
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
  await confirmScan(recovery);
});

it("lets a retry still reading auth reuse the fresh QR after logout", async () => {
  const { socket, saveLink, first } = await startPendingLogin();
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
  await confirmScan(recovery);
});

it("expires a wait on logout while the previous connection is still reading credentials", async () => {
  const { socket, saveLink } = await startPendingLogin();
  await saveLink();
  const read = holdNextCredentialRead();
  const waiting = waitForWebLogin({ accountId, timeoutMs: 1000 });
  await nextTask();
  socket.ev.emit("connection.update", { connection: "open" });
  await read.entered;
  const { socket: fresh, first: retry } = await startPendingLogin({ force: true });
  expect(socket.ws.close).toHaveBeenCalledOnce();
  const result = await waiting;
  read.release();
  expect(result.code).toBe("qr-expired");
  fresh.ev.emit("connection.update", { qr: "fresh" });
  expect((await retry).qrDataUrl).toBeTruthy();
  await confirmScan(fresh);
});

it("discards a disconnected retry QR after clearing the previous link", async () => {
  const { socket, authDir, saveLink } = await startPendingLogin();
  await saveLink();
  const beforeCredentialPersistence = vi.fn(async () => {});
  const retry = await startPendingLogin({ force: true, beforeCredentialPersistence });
  expect(socket.ws.close).toHaveBeenCalledOnce();
  expect(await readWebAuthExistsForDecision(authDir)).toEqual(unlinked);

  const checking = createAsyncGate();
  beforeCredentialPersistence.mockImplementationOnce(checking.wait);
  retry.socket.ev.emit("connection.update", { qr: "retry" });
  await checking.entered;
  makeSocket.mockImplementationOnce(() => {
    checking.release();
    throw new Error("Recovery socket failed");
  });
  disconnect(retry.socket, 408);

  const result = await retry.first;
  expect(result.qrDataUrl).toBeUndefined();
  expect(result.message).toContain("Recovery socket failed");
  expect(retry.socket.ws.close).toHaveBeenCalledOnce();
  expect((await waitForWebLogin({ accountId })).code).toBe("qr-expired");
});

it.each([
  ["second", "scan"],
  ["second", "recovery"],
  ["first", "scan"],
  ["first", "recovery"],
  ["second", "qr-then-recovery"],
])("connects an early wait on the %s socket via %s", async (which, mode) => {
  const first = await startPendingLogin();
  const second = await startPendingLogin();
  const [winner, other] = which === "first" ? [first, second] : [second, first];
  const waiting = waitForWebLogin({ accountId, timeoutMs: 5000 });
  await nextTask();
  if (mode === "qr-then-recovery") {
    await first.saveLink();
  }
  await (mode === "scan" ? winner.saveLink() : saveCredentials(winner.socket, winner.authDir));
  winner.socket.ev.emit("connection.update", { connection: "open" });
  expect((await waiting).connected).toBe(true);
  expect(other.socket.ws.close).toHaveBeenCalledOnce();
  disconnect(other.socket, 401);
  expect(Boolean((await other.first).qrDataUrl)).toBe(mode === "qr-then-recovery");
  await nextTask();
  expect(await readWebAuthExistsForDecision(winner.authDir)).toEqual(linked);
});

it.each(["auth", "socket"])("keeps early waits attached during %s startup", async (phase) => {
  const checking = phase === "auth" ? holdNextCredentialRead() : undefined;
  const opening = nextSocket();
  const first = startWebLoginWithQr({ accountId });
  await (checking?.entered ?? opening);
  expect(makeSocket).toHaveBeenCalledTimes(phase === "auth" ? 0 : 1);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const early = waitForWebLogin({ accountId, timeoutMs: 1000 });
  await nextTask();
  await vi.advanceTimersByTimeAsync(1000);
  expect((await early).code).toBe("wait-timeout");
  vi.useRealTimers();

  const refresh = waitForWebLogin({ accountId, currentQrDataUrl: "previous" });
  const scan = waitForWebLogin({ accountId });
  await nextTask();
  checking?.release();
  const socket = await opening;
  socket.ev.emit("connection.update", { qr: "first" });
  const shown = (await first).qrDataUrl;
  expect(shown).toBeTruthy();
  expect((await refresh).qrDataUrl).toBe(shown);
  socket.ev.emit("creds.update", {});
  socket.ev.emit("connection.update", { connection: "open" });
  expect((await scan).connected).toBe(true);
  expect(socket.ws.close).toHaveBeenCalledOnce();
});

it("allows three minutes to scan after socket setup", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const opening = nextSocket(() => vi.setSystemTime(Date.now() + 9000));
  const first = startWebLoginWithQr({ accountId });
  const socket = await opening;
  socket.ev.emit("connection.update", { qr: "first" });
  expect((await first).qrDataUrl).toBeTruthy();
  vi.setSystemTime(Date.now() + 175_000);
  await confirmScan(socket);
});

it("accepts a QR received before the timeout even if rendering finishes later", async () => {
  const render = Promise.withResolvers<string>();
  vi.mocked(renderQrPngDataUrl).mockReturnValueOnce(render.promise);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const { socket, first } = await startPendingLogin({ timeoutMs: 5000 });
  socket.ev.emit("connection.update", { qr: "slow" });
  expect(renderQrPngDataUrl).toHaveBeenCalledWith("slow");
  await vi.advanceTimersByTimeAsync(5000);
  render.resolve("image:slow");
  const result = await first;
  vi.useRealTimers();

  expect(result.qrDataUrl).toBe("image:slow");
  await confirmScan(socket);
});
