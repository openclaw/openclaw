import { setImmediate as nextTurn } from "node:timers/promises";
import { success } from "openclaw/plugin-sdk/runtime-env";
import { describe, expect, it, vi } from "vitest";
import {
  createSocket,
  loginByPhone,
  loginWeb,
  queueSocket,
  readAuth,
  restore,
  runtime,
  wait,
} from "./login.test-helpers.js";
import { normalizeWhatsAppPairingPhoneNumber } from "./phone-code.js";

describe("web login", () => {
  it("closes the socket 500 ms after login", async () => {
    const { ws } = queueSocket();
    await loginWeb(false);
    await vi.advanceTimersByTimeAsync(499);
    expect(ws.close).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(ws.close).toHaveBeenCalledOnce();
  });

  it("reports recovery from backup", async () => {
    queueSocket();
    restore.mockResolvedValueOnce(true);
    await loginWeb(false, undefined, runtime);
    expect(runtime.log).toHaveBeenCalledWith(
      success("✅ Recovered from creds.json.bak; web session ready."),
    );
  });

  it.each(["qr", "phone-code"])(
    "aborts a pending %s login on credential write failure",
    async (mode) => {
      queueSocket({ code: mode === "qr" ? undefined : "12345678" });
      const error = new Error("credential write failed");
      wait.mockReturnValueOnce(new Promise<void>(() => {}));
      const pending = mode === "qr" ? loginWeb(false) : loginByPhone();
      await vi.waitFor(() => expect(wait).toHaveBeenCalledOnce());
      createSocket.mock.lastCall?.[2]?.onCredentialPersistenceError?.(error);
      await expect(pending).rejects.toBe(error);
    },
  );

  it.each(["qr", "phone-code"])(
    "waits for chained %s key writes before checking saved credentials",
    async (mode) => {
      queueSocket({ code: mode === "qr" ? undefined : "12345678" });
      const read = Promise.withResolvers<void>();
      const write = Promise.withResolvers<void>();
      wait.mockImplementationOnce(async () => {
        const track = createSocket.mock.lastCall?.[2]?.onCredentialPersistenceTask;
        track?.(read.promise);
        void read.promise.then(() => track?.(write.promise));
      });
      const pending = mode === "qr" ? loginWeb(false) : loginByPhone();
      await vi.waitFor(() => expect(wait).toHaveBeenCalledOnce());
      await nextTurn();
      expect(readAuth).not.toHaveBeenCalled();
      read.resolve();
      await nextTurn();
      expect(readAuth).not.toHaveBeenCalled();
      write.resolve();
      await pending;
      expect(readAuth).toHaveBeenCalledOnce();
    },
  );

  it("rejects a failed post-open key write even when old credentials exist", async () => {
    queueSocket({ code: "12345678" });
    const write = Promise.withResolvers<void>();
    wait.mockImplementationOnce(async () => {
      createSocket.mock.lastCall?.[2]?.onCredentialPersistenceTask?.(write.promise);
    });
    const pending = loginByPhone();
    await vi.waitFor(() => expect(wait).toHaveBeenCalledOnce());
    const error = new Error("post-open key write failed");
    createSocket.mock.lastCall?.[2]?.onCredentialPersistenceError?.(error);
    write.reject(error);
    await expect(pending).rejects.toBe(error);
    expect(runtime.log).not.toHaveBeenCalledWith(
      success("✅ Linked with phone code! Credentials saved for future sends."),
    );
  });

  it.each([
    ["+1 (213) 373-4253", "12133734253"],
    ["12133734253", "12133734253"],
    ["+39 06 6982", "39066982"],
  ])("normalizes phone-code login number %s for Baileys", (input, expected) => {
    expect(normalizeWhatsAppPairingPhoneNumber(input)).toBe(expected);
  });

  it.each([
    "abc123456",
    "+1 213 c373 4253",
    "+1 213 373 4253 ext 89",
    "+44 (0) 20 7946 0958",
    "+44 0 20 7946 0958",
    "+1 23",
    "+1234567890123456",
  ])("rejects non-canonical phone-code login number %s", (input) => {
    expect(() => normalizeWhatsAppPairingPhoneNumber(input)).toThrow(
      "requires an international phone number",
    );
  });
});
