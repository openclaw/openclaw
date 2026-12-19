import { describe, expect, it, vi } from "vitest";
import {
  createLoginPersistence,
  createLoginResultHarness,
  loginAuthDir,
  mocks,
} from "./connection-controller.test-helpers.js";

describe("WhatsApp login credential persistence", () => {
  it("rejects a replacement socket write failure during the final auth check", async () => {
    const harness = createLoginResultHarness();
    const persistence = createLoginPersistence();
    const guardError = new Error("credential write denied");
    mocks.createWaSocket.mockImplementationOnce(async (_printQr, _verbose, options) => {
      mocks.readWebAuthExistsForDecision.mockImplementationOnce(async () => {
        options?.onCredentialPersistenceError?.(guardError);
        return { outcome: "stable", exists: true };
      });
      return harness.replacementSock as never;
    });

    const result = await harness.run({
      waitForConnection: vi
        .fn()
        .mockRejectedValueOnce({ output: { statusCode: 515 } })
        .mockResolvedValueOnce(undefined),
      socketOptions: {
        authDir: loginAuthDir,
        onCredentialPersistenceError: persistence.onCredentialPersistenceError,
      },
      persistence,
    });

    expect(result).toMatchObject({ outcome: "failed", error: guardError });
  });

  it.each([{ outcome: "unstable" }, { outcome: "stable", exists: false }] as const)(
    "returns a retryable failure when persisted auth is $outcome with no confirmed link",
    async (auth) => {
      mocks.readWebAuthExistsForDecision.mockResolvedValue(auth);
      const harness = createLoginResultHarness();
      expect(await harness.run()).toMatchObject({
        outcome: "failed",
        message: expect.stringMatching(/retry/i),
        error: { code: "whatsapp-auth-unstable" },
      });
    },
  );
});
