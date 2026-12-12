import { useAutoCleanupTempDirTracker } from "openclaw/plugin-sdk/test-env";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createLoginResultHarness,
  mocks,
  writeCredsJsonAtomically,
} from "./connection-controller.test-helpers.js";
import { runInCredsSaveQueue } from "./creds-persistence.js";
import { createCompletedPhoneCodeCreds } from "./phone-code.test-helpers.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

describe("WhatsApp connection auth durability", () => {
  it("waits for queued creds persistence so linked auth survives an auth-dir reuse", async () => {
    const actualAuthStore =
      await vi.importActual<typeof import("./auth-store.js")>("./auth-store.js");
    const authDir = tempDirs.make("wa-auth-durability-");
    const harness = createLoginResultHarness();
    const reading = Promise.withResolvers<void>();
    mocks.readWebAuthExistsForDecision.mockImplementation((dir) => {
      reading.resolve();
      return actualAuthStore.readWebAuthExistsForDecision(dir);
    });
    const save = runInCredsSaveQueue(authDir, async () => {
      await reading.promise;
      await writeCredsJsonAtomically(authDir, createCompletedPhoneCodeCreds({ registered: true }));
    });
    const [result] = await Promise.all([harness.run({ socketOptions: { authDir } }), save]);

    expect(result).toEqual({ outcome: "connected", restarted: false, sock: expect.anything() });
    await expect(actualAuthStore.webAuthExists(authDir)).resolves.toBe(true);
  });
});
