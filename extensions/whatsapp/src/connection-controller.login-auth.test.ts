import { describe, expect, it, vi } from "vitest";
import {
  createLoginResultHarness,
  loggedOutError,
  loginAuthDir,
  mocks,
} from "./connection-controller.test-helpers.js";

describe("WhatsApp logged-out login recovery", () => {
  it.each(["cleared", "not-needed"] as const)(
    "restarts with a fresh QR after %s cleanup",
    async (preparation) => {
      const harness = createLoginResultHarness();
      mocks.prepareWebAuthForLogin.mockResolvedValueOnce(preparation);
      const waitForConnection = vi
        .fn()
        .mockRejectedValueOnce(loggedOutError())
        .mockResolvedValueOnce(undefined);
      const onQr = vi.fn();
      const onSocketReplaced = vi.fn();
      mocks.createWaSocket.mockImplementationOnce(async (_printQr, _verbose, opts) => {
        opts?.onQr?.("qr-after-logout");
        return harness.replacementSock as never;
      });

      const result = await harness.run({
        waitForConnection,
        socketOptions: { authDir: loginAuthDir, onQr },
        onSocketReplaced,
      });

      expect(result).toEqual({
        outcome: "connected",
        restarted: true,
        sock: harness.replacementSock,
      });
      expect(mocks.prepareWebAuthForLogin).toHaveBeenCalledWith(
        expect.objectContaining({
          authDir: loginAuthDir,
          mode: "clear-existing",
        }),
      );
      expect(harness.initialSock.end).toHaveBeenCalledOnce();
      expect(onQr).toHaveBeenCalledWith("qr-after-logout");
      expect(onSocketReplaced).toHaveBeenCalledWith(harness.replacementSock);
      expect(waitForConnection).toHaveBeenNthCalledWith(2, harness.replacementSock, {
        timeout: "none",
      });
    },
  );

  it.each([
    ["not-cleared", /existing auth could not be cleared/i],
    ["unstable", /saving the linked credentials has not settled/i],
  ] as const)("stops after %s cleanup", async (preparation, message) => {
    mocks.prepareWebAuthForLogin.mockResolvedValueOnce(preparation);
    const harness = createLoginResultHarness();
    const error = loggedOutError();
    const result = await harness.run({ waitForConnection: vi.fn().mockRejectedValueOnce(error) });
    expect(result).toMatchObject({
      outcome: "failed",
      message: expect.stringMatching(message),
      error: preparation === "unstable" ? { code: "whatsapp-auth-unstable" } : error,
    });
    expect(harness.initialSock.end).toHaveBeenCalledOnce();
    expect(mocks.createWaSocket).not.toHaveBeenCalled();
  });

  it("does not clear stale logged-out auth more than once", async () => {
    const harness = createLoginResultHarness();
    const error = loggedOutError();
    mocks.createWaSocket.mockResolvedValueOnce(harness.replacementSock as never);
    const result = await harness.run({ waitForConnection: vi.fn().mockRejectedValue(error) });
    expect(result).toMatchObject({ outcome: "logged-out", statusCode: 401, error });
    expect(mocks.prepareWebAuthForLogin).toHaveBeenCalledOnce();
    expect(mocks.createWaSocket).toHaveBeenCalledOnce();
  });
});
