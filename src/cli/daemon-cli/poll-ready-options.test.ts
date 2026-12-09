import { expect, it } from "vitest";
import { validPollReadyArgv } from "./poll-ready-options.js";

it.each([
  "--json",
  "--deep",
  "--no-probe",
  "--require-rpc",
  "--runtime-intent-only",
  "--url ws://example.invalid",
  "--ssh host",
  "--ssh-auto",
  "--ssh-identity key",
  "--timeout 0",
  "--timeout=bad",
  "--timeout",
  "--port=0",
  "--port 65536",
  "--port",
  "unexpected",
])("rejects readiness arguments: %s", (flags) => {
  expect(
    validPollReadyArgv(
      ["node", "openclaw", "gateway", "status", "--require-ready", ...flags.split(" ")],
      ["gateway", "status"],
    ),
  ).toBe(false);
});
