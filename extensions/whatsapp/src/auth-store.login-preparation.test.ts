import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { useAutoCleanupTempDirTracker } from "openclaw/plugin-sdk/test-env";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  hasWebCredsSync,
  prepareWebAuthForLogin,
  readWebAuthState,
  webAuthExists,
} from "./auth-store.js";
import {
  enqueueCredsSave,
  waitForCredsSaveQueue,
  type CredsQueueWaitResult,
} from "./creds-persistence.js";
import {
  createCompletedPhoneCodeCreds,
  createPartialPhoneCodeCreds,
} from "./phone-code.test-helpers.js";

const hoisted = vi.hoisted(() => ({
  waitForCredsSaveQueueWithTimeout: vi.fn<() => Promise<CredsQueueWaitResult>>(),
  oauthDir: "",
}));

vi.mock("./creds-persistence.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./creds-persistence.js")>()),
  waitForCredsSaveQueueWithTimeout: hoisted.waitForCredsSaveQueueWithTimeout,
}));
vi.mock("./auth-store.runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./auth-store.runtime.js")>()),
  resolveOAuthDir: () => hoisted.oauthDir,
}));

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

const completed = createCompletedPhoneCodeCreds({ registered: true });

function writeCreds(authDir: string, creds: unknown) {
  fsSync.mkdirSync(authDir, { recursive: true });
  fsSync.writeFileSync(path.join(authDir, "creds.json"), JSON.stringify(creds));
}

function managedAuth(creds = createPartialPhoneCodeCreds()) {
  const authDir = path.join(hoisted.oauthDir, "whatsapp", "default");
  writeCreds(authDir, creds);
  return { authDir, isLegacyAuthDir: false, mode: "preserve-linked" as const };
}

describe("WhatsApp login auth preparation", () => {
  beforeEach(() => {
    hoisted.waitForCredsSaveQueueWithTimeout.mockReset().mockResolvedValue("drained");
    hoisted.oauthDir = tempDirs.make("openclaw-wa-login-auth-");
  });

  it.each([
    ["requestPairingCode", false],
    ["companion_finish", true],
  ] as const)(
    "clears unlinked %s credentials only with write authority",
    async (_stage, registered) => {
      const auth = managedAuth(createPartialPhoneCodeCreds({ registered }));
      const { authDir } = auth;
      expect(hasWebCredsSync(authDir)).toBe(true);
      await expect(webAuthExists(authDir)).resolves.toBe(false);
      await expect(readWebAuthState(authDir)).resolves.toBe("not-linked");

      const guardError = new Error("setup authority changed");
      await expect(
        prepareWebAuthForLogin({
          ...auth,
          beforeCredentialPersistence: async () => {
            throw guardError;
          },
        }),
      ).rejects.toBe(guardError);
      expect(hasWebCredsSync(authDir)).toBe(true);
      await expect(prepareWebAuthForLogin(auth)).resolves.toBe("cleared");
      expect(fsSync.existsSync(authDir)).toBe(false);
    },
  );

  it.each([
    ["preserve-linked", createPartialPhoneCodeCreds({ registered: true })],
    ["clear-existing", completed],
  ] as const)("keeps custom auth directories intact in %s mode", async (mode, creds) => {
    const authDir = tempDirs.make("openclaw-wa-external-");
    writeCreds(authDir, creds);
    await expect(prepareWebAuthForLogin({ authDir, isLegacyAuthDir: false, mode })).resolves.toBe(
      "not-cleared",
    );
    expect(hasWebCredsSync(authDir)).toBe(true);
  });

  it("clears linked credentials only when fresh auth is requested", async () => {
    const auth = managedAuth(completed);
    await expect(readWebAuthState(auth.authDir)).resolves.toBe("linked");
    await expect(prepareWebAuthForLogin(auth)).resolves.toBe("not-needed");
    const fresh = { ...auth, mode: "clear-existing" as const };
    await expect(prepareWebAuthForLogin(fresh)).resolves.toBe("cleared");
    expect(fsSync.existsSync(auth.authDir)).toBe(false);
    await expect(prepareWebAuthForLogin(fresh)).resolves.toBe("not-needed");
  });

  it("preserves completed credentials saved before cleanup reads", async () => {
    const auth = managedAuth();
    hoisted.waitForCredsSaveQueueWithTimeout.mockImplementationOnce(async () => {
      writeCreds(auth.authDir, completed);
      return "drained";
    });
    await expect(prepareWebAuthForLogin(auth)).resolves.toBe("not-needed");
    await expect(webAuthExists(auth.authDir)).resolves.toBe(true);
  });

  it("preserves completed credentials queued during stale cleanup", async () => {
    const auth = managedAuth();
    const originalRm = fs.rm;
    const rmSpy = vi.spyOn(fs, "rm").mockImplementation(async (target, options) => {
      if (path.resolve(String(target)) === path.resolve(auth.authDir)) {
        enqueueCredsSave(auth.authDir, () => writeCreds(auth.authDir, completed), vi.fn());
        await Promise.resolve();
      }
      return originalRm(target, options);
    });
    try {
      await expect(prepareWebAuthForLogin(auth)).resolves.toBe("cleared");
      await waitForCredsSaveQueue(auth.authDir);
      await expect(webAuthExists(auth.authDir)).resolves.toBe(true);
    } finally {
      rmSpy.mockRestore();
    }
  });

  it("keeps credentials when the save queue does not settle", async () => {
    const auth = managedAuth();
    hoisted.waitForCredsSaveQueueWithTimeout.mockResolvedValueOnce("timed_out");
    await expect(prepareWebAuthForLogin(auth)).resolves.toBe("unstable");
    expect(hasWebCredsSync(auth.authDir)).toBe(true);
  });
});
