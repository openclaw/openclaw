import { success } from "openclaw/plugin-sdk/runtime-env";
import { describe, expect, it, vi } from "vitest";
import {
  createSocket,
  loginByPhone,
  prepare,
  queueSocket,
  runtime,
  wait,
} from "./login.test-helpers.js";
import { createCompletedPhoneCodeCreds } from "./phone-code.test-helpers.js";

async function startPairing() {
  const sock = queueSocket();
  const pending = loginByPhone("+1 (555) 123-4567");
  await vi.waitFor(() => expect(sock.ev.listenerCount("connection.update")).toBeGreaterThan(0));
  expect(sock.requestPairingCode).not.toHaveBeenCalled();
  return { sock, pending };
}

describe("web phone-code login", () => {
  it("requests a code only once WhatsApp offers pairing", async () => {
    const { sock, pending } = await startPairing();
    sock.ev.emit("connection.update", { qr: "ready" });
    await pending;

    expect(createSocket.mock.calls[0]?.[2]).toMatchObject({
      browser: ["Mac OS", "Chrome", expect.any(String)],
      qrTimeoutMs: 5 * 60_000,
    });
    expect(sock.requestPairingCode).toHaveBeenCalledWith("15551234567");
    expect(wait).toHaveBeenCalledWith(sock, { timeout: "none" });
    expect(runtime.log).toHaveBeenCalledWith(success("WhatsApp pairing code: 1234 5678"));
    expect(runtime.log).toHaveBeenCalledWith(
      success("✅ Linked with phone code! Credentials saved for future sends."),
    );
  });

  it("surfaces a write failure while waiting for pairing", async () => {
    const { pending } = await startPairing();
    const error = new Error("credential write failed");
    createSocket.mock.lastCall?.[2]?.onCredentialPersistenceError?.(error);
    await expect(pending).rejects.toBe(error);
    expect(wait).not.toHaveBeenCalled();
  });

  it("reports a disconnect before pairing", async () => {
    const { sock, pending } = await startPairing();
    const error = new Error("pairing socket closed");
    sock.ev.emit("connection.update", { connection: "close", lastDisconnect: { error } });
    await expect(pending).rejects.toMatchObject({ cause: error });
    expect(wait).not.toHaveBeenCalled();
  });

  it("times out when pairing is never offered", async () => {
    const { pending } = await startPairing();
    const rejection = expect(pending).rejects.toThrow(
      /Timed out waiting for WhatsApp to offer phone-code pairing/,
    );
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    await rejection;
    expect(wait).not.toHaveBeenCalled();
  });

  it.each([
    [
      "not-cleared",
      {
        message: expect.stringMatching(
          /Previous WhatsApp phone-code login.*openclaw channels logout --channel whatsapp --account work/,
        ),
      },
    ],
    ["unstable", { code: "whatsapp-auth-unstable" }],
  ] as const)("stops before opening a socket if cleanup is %s", async (status, error) => {
    prepare.mockResolvedValueOnce(status);
    await expect(loginByPhone()).rejects.toMatchObject(error);
    expect(createSocket).not.toHaveBeenCalled();
  });

  it.each([{ id: "15551234567@s.whatsapp.net" }, { lid: "12345@lid" }])(
    "reuses linked credentials for %j without another code",
    async (me) => {
      const sock = queueSocket({ creds: createCompletedPhoneCodeCreds({ me }) });
      await loginByPhone();
      expect(sock.requestPairingCode).not.toHaveBeenCalled();
      expect(wait).toHaveBeenCalledWith(sock, { timeout: "none" });
    },
  );

  it("rejects credentials linked to a different number and names the account to log out", async () => {
    const sock = queueSocket({ creds: createCompletedPhoneCodeCreds() });
    await expect(loginByPhone("+16661234567")).rejects.toThrow(
      "Existing WhatsApp credentials are linked to +15551234567",
    );
    expect(sock.requestPairingCode).not.toHaveBeenCalled();
    expect(wait).not.toHaveBeenCalled();
    expect(runtime.error).toHaveBeenCalledWith(
      expect.stringMatching(
        /not \+16661234567.*openclaw channels logout --channel whatsapp --account work/,
      ),
    );
  });
});
