import { describe, expect, it, vi } from "vitest";
import {
  createLoginPersistence,
  createLoginResultHarness,
  createSocketWithTransportEmitter,
  loginAuthDir,
  mocks,
} from "./connection-controller.test-helpers.js";

describe("WhatsApp login socket restarts", () => {
  it("preserves socket options and guards through 408 recovery then post-pairing 515 restart", async () => {
    const harness = createLoginResultHarness();
    const afterTimeoutSock = createSocketWithTransportEmitter();
    const afterPairingRestartSock = createSocketWithTransportEmitter();
    const onQr = vi.fn();
    const onSocketReplaced = vi.fn();
    const persistence = createLoginPersistence();
    const socketOptions = {
      authDir: loginAuthDir,
      onQr,
      beforeCredentialPersistence: vi.fn(async () => {}),
      onCredentialPersistenceError: persistence.onCredentialPersistenceError,
      onCredentialPersistenceTask: persistence.onCredentialPersistenceTask,
      connectTimeoutMs: 10_000,
      defaultQueryTimeoutMs: 20_000,
      keepAliveIntervalMs: 30_000,
    };
    const waitForConnection = vi
      .fn()
      .mockRejectedValueOnce({ output: { statusCode: 408 } })
      .mockRejectedValueOnce({ output: { statusCode: 515 } })
      .mockResolvedValueOnce(undefined);
    const createSocket = mocks.createWaSocket
      .mockImplementationOnce(async (_printQr, _verbose, opts) => {
        opts?.onQr?.("replacement-qr");
        return afterTimeoutSock as never;
      })
      .mockResolvedValueOnce(afterPairingRestartSock as never);

    const result = await harness.run({
      verbose: true,
      waitForConnection,
      socketOptions,
      onSocketReplaced,
      persistence,
    });

    expect(result).toEqual({
      outcome: "connected",
      restarted: true,
      sock: afterPairingRestartSock,
    });
    expect(createSocket).toHaveBeenCalledTimes(2);
    expect(createSocket).toHaveBeenNthCalledWith(1, false, true, socketOptions);
    expect(createSocket).toHaveBeenNthCalledWith(2, false, true, socketOptions);
    expect(onQr).toHaveBeenCalledWith("replacement-qr");
    expect(onSocketReplaced.mock.calls).toEqual([[afterTimeoutSock], [afterPairingRestartSock]]);
    expect(mocks.prepareWebAuthForLogin).not.toHaveBeenCalled();
    for (const [index, sock] of [
      harness.initialSock,
      afterTimeoutSock,
      afterPairingRestartSock,
    ].entries()) {
      expect(waitForConnection).toHaveBeenNthCalledWith(index + 1, sock, { timeout: "none" });
    }
    expect(harness.initialSock.end).toHaveBeenCalledOnce();
    expect(afterTimeoutSock.end).toHaveBeenCalledOnce();
  });

  it("does not keep recreating sockets when login status 408 persists", async () => {
    const harness = createLoginResultHarness();
    const timeoutError = { output: { statusCode: 408 } };
    const waitForConnection = vi
      .fn()
      .mockRejectedValueOnce(timeoutError)
      .mockRejectedValueOnce(timeoutError);
    const createSocket = mocks.createWaSocket.mockResolvedValueOnce(
      harness.replacementSock as never,
    );

    const result = await harness.run({ waitForConnection });

    expect(result).toMatchObject({
      outcome: "failed",
      statusCode: 408,
      error: timeoutError,
    });
    expect(createSocket).toHaveBeenCalledOnce();
    expect(waitForConnection).toHaveBeenCalledTimes(2);
  });
});
