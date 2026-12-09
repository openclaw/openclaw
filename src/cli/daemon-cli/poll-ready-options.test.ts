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

it.each([
  ["daemon --json status --require-ready", false],
  ["gateway --deep status --require-ready", false],
  ["gateway --port 19084 status --require-ready --port 0", false],
  ["gateway --port bad status --require-ready --port 19085", false],
  ["gateway status --require-ready --timeout=bad --timeout 500", false],
  ["daemon status --require-ready --timeout 500 --timeout=0", false],
  [
    "--profile work gateway --port 19084 status --require-ready --port=19085 --timeout 250 --timeout=500",
    true,
  ],
] as const)("validates parent and repeated options: %s", (command, valid) => {
  const args = command.split(" ");
  expect(
    validPollReadyArgv(
      ["node", "openclaw", ...args],
      [args.includes("daemon") ? "daemon" : "gateway", "status"],
    ),
  ).toBe(valid);
});
