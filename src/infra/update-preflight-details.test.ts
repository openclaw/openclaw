import { expect, it } from "vitest";
import { UPDATE_CANDIDATE_STARTUP_FAILURES } from "./update-preflight-details.js";

const classify = (line: string) =>
  UPDATE_CANDIDATE_STARTUP_FAILURES.find(([pattern]) => pattern.test(line))?.[1];

it.each([
  "Error: listen EADDRINUSE: address already in use 127.0.0.1:18789",
  "GatewayLockError: another gateway instance is already listening on ws://127.0.0.1:18789",
  // Bun's http.Server reports EADDRINUSE with errno 0, so the Gateway names both causes.
  "GatewayLockError: gateway could not listen on ws://127.0.0.1:18789: the port is already in use, or 127.0.0.1 is not an address on this computer",
])("classifies a candidate bind failure as port in use: %s", (line) => {
  expect(classify(line)).toBe("port in use");
});
