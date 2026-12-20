import { setImmediate as nextTask } from "node:timers/promises";
import { useAutoCleanupTempDirTracker } from "openclaw/plugin-sdk/test-env";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createMockBaileys } from "../../../test/mocks/baileys.js";
import { createAsyncGate } from "../../test-support/async-gate.test-support.js";
import { resolveWhatsAppAuthDir } from "./accounts.js";
import { startWebLoginWithQr, waitForWebLogin } from "./login-qr.js";
import {
  connectWithSavedLink,
  createSocketQueue,
  disconnect,
  expectExpiredQr,
  expectLinkState,
  expectRetired,
  saveCredentials,
  holdNextCredentialRead,
  type LoginSocket,
} from "./login-qr.test-support.js";
import { renderQrPngDataUrl } from "./qr-image.js";

const makeSocket = vi.hoisted(() => vi.fn());
vi.mock(import("./qr-image.js"), { spy: true });
vi.mock(import("./session.runtime.js"), async (importOriginal) => ({
  ...(await importOriginal()),
  ...createMockBaileys().mod,
  makeWASocket: makeSocket,
}));

const { nextSocket, restartSocket } = createSocketQueue(makeSocket);
const dirs = useAutoCleanupTempDirTracker(afterEach);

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

type StartOptions = Parameters<typeof startWebLoginWithQr>[0];

async function confirmScan(socket: LoginSocket, waiting?: ReturnType<typeof waitForWebLogin>) {
  socket.ev.emit("creds.update", {});
  socket.ev.emit("connection.update", { connection: "open" });
  expect((await (waiting ?? waitForWebLogin({ accountId }))).connected).toBe(true);
  expect(socket.ws.close).toHaveBeenCalledOnce();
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

it("follows a recovery while the connected QR is checking its saved link", async () => {
  const initial = await startPendingLogin();
  await initial.saveLink();
  await connectWithSavedLink(initial.socket);

  const retry = await startPendingLogin();
  const read = holdNextCredentialRead();
  const waiting = waitForWebLogin({ accountId, timeoutMs: 2000 });
  await read.entered;
  retry.socket.ev.emit("connection.update", { connection: "open" });
  const result = await waiting;
  read.release();
  expect((await retry.first).connected).toBe(true);
  expect(result.connected).toBe(true);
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
  await expectLinkState(authDir, false);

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
  ["second", "scan", "pending"],
  ["second", "recovery", "pending"],
  ["first", "scan", "pending"],
  ["first", "recovery", "pending"],
  ["second", "recovery", "shown"],
  ["second", "scan", "disconnected"],
])("connects via %s %s with first QR %s", async (which, mode, phase) => {
  const first = await startPendingLogin();
  const second = await startPendingLogin();
  const [winner, other] = which === "first" ? [first, second] : [second, first];
  const waiting = waitForWebLogin({ accountId, timeoutMs: 5000 });
  await nextTask();
  if (phase !== "pending") {
    await first.saveLink();
  }
  if (phase === "disconnected") {
    disconnect(first.socket, 500);
    await nextTask();
    await expectExpiredQr(accountId, (await first.first).qrDataUrl);
  }
  await (mode === "scan" ? winner.saveLink() : saveCredentials(winner.socket, winner.authDir));
  winner.socket.ev.emit("connection.update", { connection: "open" });
  expect((await waiting).connected).toBe(true);
  expect(other.socket.ws.close).toHaveBeenCalledOnce();
  disconnect(other.socket, 401);
  expect(Boolean((await other.first).qrDataUrl)).toBe(phase !== "pending");
  await nextTask();
  await expectLinkState(winner.authDir, true);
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
  await confirmScan(socket, scan);
});

it.each([0, 1001])("follows a retry across QR expiry after %i ms", async (delay) => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const first = await startPendingLogin();
  first.socket.ev.emit("connection.update", { qr: "old" });
  const currentQrDataUrl = (await first.first).qrDataUrl;
  vi.setSystemTime(Date.now() + 179_000);
  const retry = await startPendingLogin({ force: true });
  vi.setSystemTime(Date.now() + delay);
  const waiting = waitForWebLogin({ accountId, timeoutMs: 3000 });
  await nextTask();
  vi.setSystemTime(Date.now() + (1001 - delay));
  await expectExpiredQr(accountId, currentQrDataUrl);
  await retry.saveLink();
  await confirmScan(retry.socket, waiting);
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

it("confirms a timely scan when the link check finishes after expiry", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const { socket, saveLink } = await startPendingLogin();
  vi.setSystemTime(Date.now() + 179_000);
  await saveLink();
  const waiting = waitForWebLogin({ accountId, timeoutMs: 3000 });
  await nextTask();
  await connectWithSavedLink(socket, () => vi.setSystemTime(Date.now() + 1001));
  expect((await waiting).connected).toBe(true);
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
  expect((await first).qrDataUrl).toBe("image:slow");
  vi.useRealTimers();
  await confirmScan(socket);
});
