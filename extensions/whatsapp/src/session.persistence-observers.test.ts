import fs from "node:fs/promises";
import { useAutoCleanupTempDirTracker } from "openclaw/plugin-sdk/test-env";
import { afterEach, describe, expect, it, vi } from "vitest";
import { session, emitCredsUpdate, readLastSocketOptions } from "./session-test-helpers.js";
import { baileys, getLastSocket } from "./test-helpers.js";

const useMultiFileAuthStateMock = vi.mocked(baileys.useMultiFileAuthState);
const tempDirs = useAutoCleanupTempDirTracker(afterEach);

describe("web session persistence observers", () => {
  it.each(["ordinary", "guarded", "error-observed", "task-observed"] as const)(
    "handles credential save failures on a %s socket",
    async (mode) => {
      const authDir = tempDirs.make("openclaw-wa-observed-creds-");
      const persistenceError = new Error("simulated credential save failure");
      const onCredentialPersistenceError = vi.fn();
      const renameSpy = vi.spyOn(fs, "rename").mockRejectedValue(persistenceError);

      try {
        await session.createWaSocket(false, false, {
          authDir,
          ...(mode === "guarded" ? { beforeCredentialPersistence: async () => {} } : {}),
          ...(mode === "error-observed" ? { onCredentialPersistenceError } : {}),
          ...(mode === "task-observed" ? { onCredentialPersistenceTask: vi.fn() } : {}),
        });
        await emitCredsUpdate(authDir);

        expect(renameSpy).toHaveBeenCalled();
        if (mode === "error-observed") {
          expect(onCredentialPersistenceError).toHaveBeenCalledWith(persistenceError);
        }
        expect(getLastSocket().ws.close).toHaveBeenCalledTimes(mode === "ordinary" ? 0 : 1);
      } finally {
        renameSpy.mockRestore();
      }
    },
  );

  it("observes signal persistence without a persistence authority hook", async () => {
    const authDir = tempDirs.make("openclaw-wa-observed-keys-");
    const persistenceError = new Error("simulated signal key failure");
    const onCredentialPersistenceError = vi.fn();
    const onCredentialPersistenceTask = vi.fn();
    useMultiFileAuthStateMock.mockResolvedValueOnce({
      state: {
        creds: {} as never,
        keys: {
          get: vi.fn(async () => ({})),
          set: vi.fn(async () => {
            throw persistenceError;
          }),
        },
      } as never,
      saveCreds: vi.fn(),
    });

    await session.createWaSocket(false, false, {
      authDir,
      onCredentialPersistenceError,
      onCredentialPersistenceTask,
    });
    const socketOptions = readLastSocketOptions();

    await expect(socketOptions.auth.keys.set({ "pre-key": { test: null } })).rejects.toBe(
      persistenceError,
    );
    expect(onCredentialPersistenceError).toHaveBeenCalledWith(persistenceError);
    expect(onCredentialPersistenceTask).toHaveBeenCalledTimes(1);
    expect(socketOptions.makeSignalRepository).toBeTypeOf("function");
    expect(getLastSocket().ws.close).toHaveBeenCalledTimes(1);
  });
});
