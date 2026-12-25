import { expect, it, vi } from "vitest";
import { GatewayClientRequestError } from "../../../packages/gateway-client/src/request-error.js";
import { resolveConfigPath } from "../../config/paths.js";
import { callGateway } from "../../gateway/call.js";
import { GatewayTransportError } from "../../gateway/transport-error.js";
import { reportChannelRemoval } from "./report-removal.js";

vi.mock("../../gateway/call.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../gateway/call.js")>()),
  callGateway: vi.fn(),
  isImplicitLocalGatewayTarget: vi.fn(async () => true),
}));

const transportError = (socketCode: string) =>
  new GatewayTransportError({
    kind: "closed",
    message: socketCode,
    connectionDetails: { url: "ws://127.0.0.1:18789", urlSource: "local", message: "local" },
    socketCode,
    requestDispatched: true,
  });

it.each([
  { name: "no Gateway", error: transportError("ECONNREFUSED"), hints: 0 },
  { name: "a dropped connection", error: transportError("ECONNRESET"), hints: 1 },
  {
    name: "an older Gateway",
    error: new GatewayClientRequestError({ code: "INVALID_REQUEST", message: "unexpected" }),
    hints: 0,
  },
  {
    name: "a Gateway with another config",
    error: new GatewayClientRequestError({ code: "UNAVAILABLE", message: "other config" }),
    hints: 1,
  },
])("keeps the saved result with $name", async ({ error, hints }) => {
  const request = vi.mocked(callGateway).mockReset().mockRejectedValueOnce(error);
  const account = { channel: "telegram", accountId: "work" };
  const log = vi.fn();
  await reportChannelRemoval("channels.start", account, {}, { log });
  const params = { ...account, removalConfigPath: resolveConfigPath(process.env) };
  expect(request).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ method: "channels.start", params }),
  );
  const hint = expect.stringContaining("channels status --channel telegram");
  expect(log.mock.calls).toEqual(Array.from({ length: hints }, () => [hint]));
});
