import { expect, it, vi } from "vitest";
import { callGateway } from "../../gateway/call.js";
import { GatewayTransportError } from "../../gateway/transport-error.js";
import { startReaddedAccounts } from "./start-readded-accounts.js";

vi.mock("../../gateway/call.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../gateway/call.js")>()),
  callGateway: vi.fn(),
  isImplicitLocalGatewayTarget: vi.fn(async () => true),
}));

it.each(["ECONNREFUSED", "ECONNRESET"])("handles %s during a saved account start", async (code) => {
  const request = vi
    .mocked(callGateway)
    .mockReset()
    .mockRejectedValueOnce(
      new GatewayTransportError({
        kind: "closed",
        message: code,
        connectionDetails: { url: "ws://127.0.0.1:18789", urlSource: "local", message: "local" },
        socketCode: code,
        requestDispatched: code === "ECONNRESET",
      }),
    );
  const account = { channel: "telegram", accountId: "work" };
  const method = "channels.start";
  const log = vi.fn();
  await startReaddedAccounts({}, [account], { log });
  expect(request).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ method, params: { ...account, afterRemoval: true } }),
  );
  const check = expect.stringContaining("channels status --channel telegram");
  expect(log.mock.calls).toEqual(code === "ECONNRESET" ? [[check]] : []);
});
