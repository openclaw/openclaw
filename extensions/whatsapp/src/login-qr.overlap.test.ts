import { setImmediate as nextTask } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAsyncGate } from "../../test-support/async-gate.test-support.js";
import { startWebLoginWithQr, waitForWebLogin } from "./login-qr.js";
import { renderQrPngDataUrl } from "./qr-image.js";
import * as session from "./session.js";

vi.mock(import("./qr-image.js"), () => ({
  renderQrPngDataUrl: vi.fn(async (qr: string) => `image:${qr}`),
}));
vi.mock(import("./session.js"), async (importOriginal) => ({
  ...(await importOriginal()),
  createWaSocket: vi.fn(),
  logoutWeb: vi.fn(async () => false),
  readWebAuthExistsForDecision: vi.fn(),
  waitForWaConnection: vi.fn(),
}));

const unlinked = { outcome: "stable", exists: false } as const;
const auth = vi.mocked(session.readWebAuthExistsForDecision);
type Socket = { end(error: Error | undefined): void; ws: { isClosed: boolean } };
type OpenSocket = (...args: Parameters<typeof session.createWaSocket>) => Promise<Socket>;
const createSocket = vi.mocked<OpenSocket>(session.createWaSocket);
const waitForConnection = vi.mocked(session.waitForWaConnection);

function queueSocket(qr: string | undefined, beforeOpen?: () => Promise<void>) {
  const ws = { isClosed: false };
  const end = vi.fn(() => {
    ws.isClosed = true;
  });
  createSocket.mockImplementationOnce(async (_print, _verbose, options) => {
    await beforeOpen?.();
    if (qr) {
      options?.onQr?.(qr);
    }
    return { end, ws };
  });
  return end;
}

let accountId: string;
let connect: () => Promise<void>;
beforeEach(({ task }) => {
  accountId = task.id;
  const connected = Promise.withResolvers<void>();
  vi.resetAllMocks();
  auth.mockResolvedValue(unlinked);
  waitForConnection.mockReturnValue(connected.promise);
  connect = async () => {
    auth.mockResolvedValue({ outcome: "stable", exists: true });
    connected.resolve();
    await expect(waitForWebLogin({ accountId })).resolves.toMatchObject({ connected: true });
  };
});
afterEach(() => vi.useRealTimers());

async function holdFirstLogin() {
  const opening = createAsyncGate();
  const close = queueSocket("first", opening.wait);
  const first = startWebLoginWithQr({ accountId });
  await opening.entered;
  return async () => {
    opening.release();
    expect((await first).qrDataUrl).toBe("image:first");
    expect(close).not.toHaveBeenCalled();
    await connect();
    expect(close).toHaveBeenCalledOnce();
  };
}

describe.each([false, true])("force %s", (force) => {
  it.each(["opens", "fails"])("keeps the newer QR when the first %s late", async (finish) => {
    const opening = createAsyncGate();
    const closeOlder = queueSocket("older", async () => {
      await opening.wait();
      if (finish === "fails") {
        throw new Error("Socket failed");
      }
    });
    const closeNewer = queueSocket("newer");
    const older = startWebLoginWithQr({ accountId });
    await opening.entered;
    const newer = await startWebLoginWithQr({ accountId, force });
    expect(newer.qrDataUrl).toBe("image:newer");
    opening.release();
    const late = await older;
    const current = await waitForWebLogin({ accountId, currentQrDataUrl: "previous" });
    expect(current.qrDataUrl).toBe(newer.qrDataUrl);
    expect(late.qrDataUrl).toBeUndefined();
    expect(late.message).toContain(finish === "opens" ? "replaced" : "Socket failed");
    expect(closeOlder).toHaveBeenCalledTimes(finish === "opens" ? 1 : 0);
    expect(closeNewer).not.toHaveBeenCalled();
    await connect();
    expect(closeNewer).toHaveBeenCalledOnce();
  });
});

it("keeps the pending sign-in after unstable auth", async () => {
  const finishFirst = await holdFirstLogin();
  auth.mockResolvedValueOnce({ outcome: "unstable" });
  expect((await startWebLoginWithQr({ accountId })).code).toBe("whatsapp-auth-unstable");
  await finishFirst();
});

describe.each([false, true])("pending recovery %s", (pending) => {
  it.each(["forced", "401", "refused", "controller"])("checks prior link on %s", async (mode) => {
    const cleared = mode !== "refused";
    const close = queueSocket(pending ? undefined : "first");
    const gate = createAsyncGate();
    const linked = { outcome: "stable", exists: true } as const;
    auth.mockResolvedValue(linked);
    const delayedRead = () => gate.wait().then(() => linked);
    if (mode === "controller") {
      auth.mockResolvedValueOnce(linked).mockImplementationOnce(delayedRead);
    }
    waitForConnection.mockResolvedValueOnce();
    const check = pending ? vi.fn(gate.wait).mockResolvedValueOnce() : undefined;
    const first = startWebLoginWithQr({ accountId, beforeCredentialPersistence: check });
    if (!pending) {
      expect((await first).qrDataUrl).toBe("image:first");
      await nextTask();
      if (mode !== "controller") {
        auth.mockImplementationOnce(delayedRead);
      }
    }
    const waiting = pending ? first : waitForWebLogin({ accountId });
    await gate.entered;
    if (mode === "401") {
      queueSocket(undefined);
      waitForConnection.mockRejectedValueOnce({ output: { statusCode: 401 } });
    }
    vi.mocked(session.logoutWeb).mockImplementationOnce(async () => {
      auth.mockResolvedValue({ outcome: "stable", exists: !cleared });
      return cleared;
    });
    createSocket.mockImplementationOnce(async () => {
      gate.release();
      await waiting;
      throw new Error("Retry socket failed");
    });
    const retry = await startWebLoginWithQr({ accountId, force: mode !== "401" });
    expect(retry.message).toContain(cleared ? "Retry socket failed" : "could not be cleared");
    gate.release();
    const link = await waiting;
    expect(link.connected ?? false).toBe(!cleared);
    if (cleared && pending) {
      expect(link.message).toMatch(/saved WhatsApp link.*Start a new login and scan the QR code/);
    } else if (cleared) {
      expect(link.code).toBe("qr-expired");
    }
    expect(close).toHaveBeenCalledOnce();
  });
});

it.each([false, true])("keeps the first login when a retry fails (force %s)", async (force) => {
  const finishFirst = await holdFirstLogin();
  auth.mockResolvedValueOnce({ outcome: "stable", exists: force });
  createSocket.mockRejectedValueOnce(new Error("Retry socket failed"));
  const retry = await startWebLoginWithQr({ accountId, force });
  expect(retry.message).toContain(force ? "auth could not be cleared" : "Retry socket failed");
  await finishFirst();
});

it.each(["before", "after", "408"])("keeps the QR on retry disconnect (%s)", async (phase) => {
  const finishFirst = await holdFirstLogin();
  const closeRetry = queueSocket(phase === "before" ? undefined : "retry");
  if (phase === "408") {
    waitForConnection.mockRejectedValueOnce({ output: { statusCode: 408 } });
    createSocket.mockImplementationOnce(async () => {
      await nextTask();
      throw new Error("Retry disconnected");
    });
  } else {
    waitForConnection.mockRejectedValueOnce(new Error("Retry disconnected"));
  }
  const retry = await startWebLoginWithQr({ accountId, beforeCredentialPersistence: nextTask });
  expect(retry.message).toContain("Retry disconnected");
  expect(closeRetry).toHaveBeenCalledOnce();
  await finishFirst();
});

it.each(["during", "after"])("keeps the QR on cancellation %s socket startup", async (phase) => {
  const finishFirst = await holdFirstLogin();
  const controller = new AbortController();
  const cancel = async () => controller.abort(new Error("Retry cancelled"));
  const closeRetry = queueSocket("retry", phase === "during" ? cancel : undefined);
  if (phase === "after") {
    waitForConnection.mockImplementationOnce(cancel);
  }
  const beforeCredentialPersistence = async () => controller.signal.throwIfAborted();
  const retry = await startWebLoginWithQr({ accountId, beforeCredentialPersistence });
  expect(retry.message).toContain("Retry cancelled");
  expect(closeRetry).toHaveBeenCalledOnce();
  await finishFirst();
});

it.each(["during", "after"])("keeps the QR on timeout %s socket startup", async (phase) => {
  const finishFirst = await holdFirstLogin();
  const expire = async () => {
    await vi.advanceTimersByTimeAsync(5000);
  };
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const closeRetry = queueSocket(undefined, phase === "during" ? expire : undefined);
  if (phase === "after") {
    waitForConnection.mockImplementationOnce(expire);
  }
  const retry = await startWebLoginWithQr({ accountId, timeoutMs: 5000 });
  expect(retry.message).toContain("Timed out waiting for WhatsApp QR");
  expect(closeRetry).toHaveBeenCalledOnce();
  await finishFirst();
});

it("closes an expired QR even when the retry socket fails", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const close = queueSocket("old");
  expect((await startWebLoginWithQr({ accountId })).qrDataUrl).toBe("image:old");
  vi.setSystemTime(Date.now() + 3 * 60_000 + 1);
  createSocket.mockRejectedValueOnce(new Error("Retry failed"));
  expect((await startWebLoginWithQr({ accountId })).message).toContain("Retry failed");
  expect(close).toHaveBeenCalledOnce();
});

it.each(["pending", "active", "waiting"])("follows a forced retry from %s", async (phase) => {
  const opening = createAsyncGate();
  const checking = createAsyncGate();
  const closeFirst = queueSocket("first", phase === "pending" ? opening.wait : undefined);
  const closeRetry = queueSocket("retry", checking.wait);
  const first = startWebLoginWithQr({ accountId });
  await (phase === "pending" ? opening.entered : first);
  const waiting = phase === "waiting" ? waitForWebLogin({ accountId }) : undefined;
  await nextTask();
  const retry = startWebLoginWithQr({ accountId, force: true });
  await checking.entered;
  const early = waiting ?? waitForWebLogin({ accountId });
  await nextTask();
  opening.release();
  expect((await first).qrDataUrl).toBe("image:first");
  expect((await startWebLoginWithQr({ accountId })).qrDataUrl).toBe("image:first");
  expect(closeFirst).not.toHaveBeenCalled();
  checking.release();
  expect((await retry).qrDataUrl).toBe("image:retry");
  expect(closeFirst).toHaveBeenCalledOnce();
  expect(closeRetry).not.toHaveBeenCalled();
  await Promise.all([expect(early).resolves.toMatchObject({ connected: true }), connect()]);
  expect(closeRetry).toHaveBeenCalledOnce();
});

async function replaceDuring(gate: ReturnType<typeof createAsyncGate>) {
  const older = startWebLoginWithQr({ accountId, force: true });
  await gate.entered;
  const closeNewer = queueSocket("newer");
  expect((await startWebLoginWithQr({ accountId })).qrDataUrl).toBe("image:newer");
  gate.release();
  expect((await older).qrDataUrl).toBeUndefined();
  expect(closeNewer).not.toHaveBeenCalled();
  await connect();
}

it("keeps the newer QR when a forced start finishes checking auth late", async () => {
  const checking = createAsyncGate();
  auth.mockImplementationOnce(() => checking.wait().then(() => unlinked));
  await replaceDuring(checking);
  expect(createSocket).toHaveBeenCalledOnce();
});

it("keeps overlapping logins for different accounts independent", async () => {
  const finishFirst = await holdFirstLogin();
  const secondConnection = Promise.withResolvers<void>();
  waitForConnection.mockReturnValueOnce(secondConnection.promise);
  const closeSecond = queueSocket("second");
  expect((await startWebLoginWithQr({ accountId: "second" })).qrDataUrl).toBe("image:second");
  await finishFirst();
  expect(closeSecond).not.toHaveBeenCalled();
  secondConnection.resolve();
  expect((await waitForWebLogin({ accountId: "second" })).connected).toBe(true);
  expect(closeSecond).toHaveBeenCalledOnce();
});

it("closes a retry socket that opens after its login was displaced", async () => {
  const retrying = createAsyncGate();
  queueSocket(undefined);
  waitForConnection.mockRejectedValueOnce({ output: { statusCode: 408 } });
  const closeRetry = queueSocket("retry", retrying.wait);
  await replaceDuring(retrying);
  await vi.waitFor(() => expect(closeRetry).toHaveBeenCalledOnce());
});

it.each(["succeeds", "fails"])("discards a QR if its late render %s", async (finish) => {
  const rendering = createAsyncGate();
  const closeOlder = queueSocket("older");
  vi.mocked(renderQrPngDataUrl).mockImplementationOnce(async (qr) => {
    await rendering.wait();
    if (finish === "fails") {
      throw new Error("Render failed");
    }
    return `image:${qr}`;
  });
  await replaceDuring(rendering);
  expect(closeOlder).toHaveBeenCalledOnce();
});
