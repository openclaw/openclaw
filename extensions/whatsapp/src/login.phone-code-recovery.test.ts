import { success } from "openclaw/plugin-sdk/runtime-env";
import { assert, describe, expect, it } from "vitest";
import {
  createSocket,
  loginByPhone,
  prepare,
  queueSocket,
  runtime,
  wait,
} from "./login.test-helpers.js";

describe("web phone-code login recovery", () => {
  it.each([
    [408, "preserve-linked"],
    [401, "clear-existing"],
  ] as const)("prepares auth and requests a fresh code after %i", async (statusCode, mode) => {
    const first = queueSocket({ code: "11112222" });
    const replacement = queueSocket({ code: "33334444" });
    wait.mockRejectedValueOnce({ output: { statusCode } });

    await loginByPhone();

    expect(first.requestPairingCode).toHaveBeenCalledWith("15551234567");
    expect(replacement.requestPairingCode).toHaveBeenCalledWith("15551234567");
    expect(prepare).toHaveBeenNthCalledWith(2, expect.objectContaining({ mode }));
    const replacementOrder = createSocket.mock.invocationCallOrder[1];
    assert.isDefined(replacementOrder);
    expect(prepare.mock.invocationCallOrder[1]).toBeLessThan(replacementOrder);
    expect(runtime.log).toHaveBeenCalledWith(success("WhatsApp pairing code: 1111 2222"));
    expect(runtime.log).toHaveBeenCalledWith(success("WhatsApp pairing code: 3333 4444"));
    expect(wait).toHaveBeenCalledTimes(2);
  });

  it("stops a timeout retry if auth cleanup is unstable", async () => {
    queueSocket({ code: "11112222" });
    prepare.mockResolvedValueOnce("not-needed").mockResolvedValueOnce("unstable");
    wait.mockRejectedValueOnce({ output: { statusCode: 408 } });
    await expect(loginByPhone()).rejects.toMatchObject({ code: "whatsapp-auth-unstable" });
    expect(createSocket).toHaveBeenCalledOnce();
  });

  it("continues the same pairing on a 515 restart without requesting a new code", async () => {
    const first = queueSocket({ code: "11112222" });
    const replacement = queueSocket();
    wait.mockRejectedValueOnce({ output: { statusCode: 515 } });
    await loginByPhone();
    expect(first.requestPairingCode).toHaveBeenCalledOnce();
    expect(replacement.requestPairingCode).not.toHaveBeenCalled();
    expect(prepare).toHaveBeenCalledOnce();
    expect(createSocket.mock.lastCall?.[2]?.browser).toEqual([
      "Mac OS",
      "Chrome",
      expect.any(String),
    ]);
    expect(wait).toHaveBeenNthCalledWith(2, replacement, { timeout: "none" });
  });

  it("reports an account-scoped relink command after repeated logouts", async () => {
    queueSocket({ code: "11112222" });
    queueSocket({ code: "33334444" });
    wait.mockRejectedValue({ output: { statusCode: 401 } });
    await expect(loginByPhone()).rejects.toThrow("Session logged out; cache cleared");
    expect(runtime.error).toHaveBeenCalledWith(
      expect.stringContaining("openclaw channels login --channel whatsapp --account work"),
    );
  });

  it("rejects a write failure during the 515 handoff", async () => {
    const error = new Error("completed credential write failed");
    queueSocket({ code: "11112222" });
    queueSocket({ persistenceError: error });
    wait.mockRejectedValueOnce({ output: { statusCode: 515 } });
    await expect(loginByPhone()).rejects.toBe(error);
    expect(createSocket).toHaveBeenCalledTimes(2);
    expect(runtime.log).not.toHaveBeenCalledWith(
      success("✅ Linked after restart; web session ready."),
    );
  });
});
