import { expect, it, vi } from "vitest";
import { createAsyncGate } from "../../test-support/async-gate.test-support.js";
import { startWebLoginWithQr, waitForWebLogin } from "./login-qr.js";
import { renderQrPngDataUrl } from "./qr-image.js";
import { createWaSocket, readWebAuthExistsForDecision, waitForWaConnection } from "./session.js";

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

const auth = vi.mocked(readWebAuthExistsForDecision);
const createSocket = vi.mocked(createWaSocket, { partial: true });

function queueSocket(qr: string | undefined, beforeOpen?: () => Promise<void>) {
  const end = vi.fn();
  createSocket.mockImplementationOnce(async (_print, _verbose, options) => {
    await beforeOpen?.();
    if (qr) {
      options?.onQr?.(qr);
    }
    return { end };
  });
  return end;
}

function pendingConnection() {
  const connected = Promise.withResolvers<void>();
  createSocket.mockReset();
  vi.mocked(renderQrPngDataUrl).mockReset();
  auth.mockReset().mockResolvedValue({ outcome: "stable", exists: false });
  vi.mocked(waitForWaConnection).mockReset().mockReturnValue(connected.promise);
  return async (accountId: string) => {
    auth.mockResolvedValue({ outcome: "stable", exists: true });
    connected.resolve();
    await expect(waitForWebLogin({ accountId })).resolves.toMatchObject({ connected: true });
  };
}

it.each([
  { finish: "opens", force: false },
  { finish: "fails", force: false },
  { finish: "opens", force: true },
  { finish: "fails", force: true },
])(
  "keeps the newer QR when the older socket $finish late (force: $force)",
  async ({ finish, force }) => {
    const accountId = `overlap-${finish}-${force}`;
    const opening = createAsyncGate();
    const connect = pendingConnection();
    const closeOlder = queueSocket("older", async () => {
      await opening.wait();
      if (finish === "fails") {
        throw new Error("Provider initialization failed");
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
    expect(late.message).toContain(
      finish === "opens" ? "replaced" : "Provider initialization failed",
    );
    expect(closeOlder).toHaveBeenCalledTimes(finish === "opens" ? 1 : 0);
    expect(closeNewer).not.toHaveBeenCalled();

    await connect(accountId);
    expect(closeNewer).toHaveBeenCalledOnce();
  },
);

it.each([
  {
    failure: "unstable auth",
    authState: { outcome: "unstable" },
    force: false,
    expected: { code: "whatsapp-auth-unstable" },
  },
  {
    failure: "failed forced relink",
    authState: { outcome: "stable", exists: true },
    force: true,
    expected: { message: expect.stringContaining("existing auth could not be cleared") },
  },
] as const)("keeps the pending sign-in after $failure", async ({ authState, force, expected }) => {
  const accountId = `overlap-rejected-${force}`;
  const opening = createAsyncGate();
  const connect = pendingConnection();
  const close = queueSocket("first", opening.wait);
  const first = startWebLoginWithQr({ accountId });
  await opening.entered;

  auth.mockResolvedValueOnce(authState);
  const second = await startWebLoginWithQr({ accountId, force });
  opening.release();

  expect(second).toMatchObject(expected);
  expect((await first).qrDataUrl).toBe("image:first");
  expect(close).not.toHaveBeenCalled();
  await connect(accountId);
  expect(close).toHaveBeenCalledOnce();
});

it("keeps the newer QR when a forced start finishes checking auth late", async () => {
  const accountId = "overlap-auth";
  const checking = createAsyncGate();
  const connect = pendingConnection();
  auth.mockImplementationOnce(async () => {
    await checking.wait();
    return { outcome: "stable", exists: false };
  });
  const older = startWebLoginWithQr({ accountId, force: true });
  await checking.entered;
  const closeNewer = queueSocket("newer");
  const newer = await startWebLoginWithQr({ accountId });
  expect(newer.qrDataUrl).toBe("image:newer");
  queueSocket("older");
  checking.release();

  expect((await older).qrDataUrl).toBeUndefined();
  expect(closeNewer).not.toHaveBeenCalled();
  await connect(accountId);
});

it("keeps overlapping logins for different accounts independent", async () => {
  const opening = createAsyncGate();
  const secondConnection = Promise.withResolvers<void>();
  const connectFirst = pendingConnection();
  vi.mocked(waitForWaConnection).mockReturnValueOnce(secondConnection.promise);
  const closeFirst = queueSocket("first", opening.wait);
  const closeSecond = queueSocket("second");

  const first = startWebLoginWithQr({ accountId: "first" });
  await opening.entered;
  const second = await startWebLoginWithQr({ accountId: "second", force: true });
  expect(second.qrDataUrl).toBe("image:second");
  opening.release();
  expect((await first).qrDataUrl).toBe("image:first");
  expect(closeFirst).not.toHaveBeenCalled();
  await connectFirst("first");
  expect(closeFirst).toHaveBeenCalledOnce();
  expect(closeSecond).not.toHaveBeenCalled();
  secondConnection.resolve();
  await expect(waitForWebLogin({ accountId: "second" })).resolves.toMatchObject({
    connected: true,
  });
  expect(closeSecond).toHaveBeenCalledOnce();
});

it("closes a retry socket that opens after its login was displaced", async () => {
  const accountId = "overlap-retry";
  const retrying = createAsyncGate();
  const connect = pendingConnection();
  queueSocket(undefined);
  vi.mocked(waitForWaConnection).mockRejectedValueOnce({ output: { statusCode: 408 } });
  const closeRetry = queueSocket("retry", retrying.wait);
  const older = startWebLoginWithQr({ accountId });
  await retrying.entered;
  const closeNewer = queueSocket("newer");
  const newer = await startWebLoginWithQr({ accountId });
  expect(newer.qrDataUrl).toBe("image:newer");
  vi.mocked(waitForWaConnection).mockRejectedValueOnce(new Error("Retry ended"));
  retrying.release();

  expect((await older).qrDataUrl).toBeUndefined();
  expect(closeRetry).toHaveBeenCalledOnce();
  expect(closeNewer).not.toHaveBeenCalled();
  await connect(accountId);
});

it.each(["succeeds", "fails"])(
  "discards the displaced QR when rendering %s late",
  async (finish) => {
    const accountId = `overlap-render-${finish}`;
    const rendering = createAsyncGate();
    const connect = pendingConnection();
    const closeOlder = queueSocket("older");
    const closeNewer = queueSocket("newer");
    vi.mocked(renderQrPngDataUrl).mockImplementationOnce(async (qr) => {
      await rendering.wait();
      if (finish === "fails") {
        throw new Error("Render failed");
      }
      return `image:${qr}`;
    });

    const older = startWebLoginWithQr({ accountId });
    await rendering.entered;
    const newer = await startWebLoginWithQr({ accountId, force: true });
    expect(newer.qrDataUrl).toBe("image:newer");
    expect(closeOlder).toHaveBeenCalledOnce();
    rendering.release();

    expect((await older).qrDataUrl).toBeUndefined();
    expect(closeNewer).not.toHaveBeenCalled();
    await connect(accountId);
  },
);
