import { beforeEach, expect, it, vi } from "vitest";
import { withConsoleLogsRoutedToStderrForJson } from "../cli/json-output-mode.js";
import { withEnvAsync } from "../test-utils/env.js";
import { withMockedWindowsPlatform } from "../test-utils/vitest-spies.js";
import { requireValidConfig, requireValidConfigForWrite } from "./config-validation.js";
import * as fixture from "./test-runtime-config-helpers.js";

const reads = vi.hoisted(() => ({
  readConfigFileSnapshot: vi.fn(),
  readConfigFileSnapshotForWrite: vi.fn(),
}));

// mock-isolation: Validate synthetic config snapshots without reading operator config files.
vi.mock("../config/config.js", () => reads);

const writeSnapshot = {
  snapshot: fixture.baseConfigSnapshot,
  writeOptions: {
    expectedConfigPath: fixture.baseConfigSnapshot.path,
    envSnapshotForRestore: { CONFIG_READ_TOKEN: "at-read" },
  },
};
const runtime = fixture.createTestRuntime();
beforeEach(() => vi.clearAllMocks());

it("retains native write ownership after an await in JSON mode", async () => {
  reads.readConfigFileSnapshotForWrite.mockResolvedValue(writeSnapshot);
  const result = await withConsoleLogsRoutedToStderrForJson(
    ["node", "openclaw", "agents", "add", "--json"],
    () => requireValidConfigForWrite(runtime),
    { restoreChanges: true },
  );
  await Promise.resolve();
  expect(result).toBe(writeSnapshot);
  expect(result?.writeOptions.envSnapshotForRestore).toEqual({ CONFIG_READ_TOKEN: "at-read" });
  expect(runtime.error).not.toHaveBeenCalled();
  expect(runtime.exit).not.toHaveBeenCalled();
});

it("forwards config read options", async () => {
  const options = { skipPluginValidation: true, observe: false };
  reads.readConfigFileSnapshot.mockResolvedValue(fixture.baseConfigSnapshot);
  expect(await requireValidConfig(runtime, options)).toBe(fixture.baseConfigSnapshot.config);
  expect(reads.readConfigFileSnapshot).toHaveBeenCalledWith(options);
});

it.each([
  [true, "Fix: openclaw doctor --fix"],
  [
    false,
    "Fix: This is a plugin packaging issue, not a local config problem.\nUpdate or reinstall the plugin after the publisher ships compiled JavaScript, or disable/uninstall the plugin until then.",
  ],
] as const)("rejects invalid config (write: %s)", async (write, hint) => {
  const issues = write
    ? { issues: [{ path: "mode", message: "Invalid" }] }
    : fixture.createPluginPackagingConfigIssues();
  const snapshot = { ...fixture.baseConfigSnapshot, sourceConfig: {}, valid: false, ...issues };
  const read = write ? reads.readConfigFileSnapshotForWrite : reads.readConfigFileSnapshot;
  read.mockResolvedValue(write ? { ...writeSnapshot, snapshot } : snapshot);
  expect(await (write ? requireValidConfigForWrite : requireValidConfig)(runtime)).toBeNull();
  expect(runtime.exit).toHaveBeenCalledWith(1);
  expect(runtime.error).toHaveBeenCalledWith(expect.stringContaining(issues.issues[0]!.message));
  const advice = runtime.error.mock.calls.filter(
    ([line]) => typeof line === "string" && line.startsWith("Fix:"),
  );
  expect(advice).toEqual([[hint]]);
});

it.each([
  [{ OPENCLAW_PROFILE: undefined, OPENCLAW_CONTAINER_HINT: undefined }, "openclaw"],
  [{ OPENCLAW_PROFILE: "work", OPENCLAW_CONTAINER_HINT: undefined }, "openclaw --profile work"],
  [
    { OPENCLAW_PROFILE: "default", OPENCLAW_CONTAINER_HINT: undefined },
    "openclaw --profile default",
  ],
  [{ OPENCLAW_PROFILE: "dev", OPENCLAW_CONTAINER_HINT: undefined }, "openclaw --profile dev"],
  [{ OPENCLAW_PROFILE: undefined, OPENCLAW_CONTAINER_HINT: "demo" }, "openclaw --container demo"],
])("keeps the active CLI context in text repair hints (%j)", async (env, cli) => {
  const snapshot = {
    ...fixture.baseConfigSnapshot,
    sourceConfig: {},
    valid: false,
    issues: [{ path: "gateway.mode", message: "Invalid input" }],
  };
  reads.readConfigFileSnapshot.mockResolvedValue(snapshot);
  await withEnvAsync(env, () => requireValidConfig(runtime));
  expect(runtime.error.mock.calls.map(([line]) => line)).toEqual(
    expect.arrayContaining([`Fix: ${cli} doctor --fix`, `Inspect: ${cli} config validate`]),
  );
});

it("keeps default in Windows recovery commands for a case-insensitive file profile", async () => {
  reads.readConfigFileSnapshot.mockResolvedValue({
    ...fixture.baseConfigSnapshot,
    sourceConfig: { env: { vars: { openclaw_profile: "work" } } },
    valid: false,
    issues: [{ path: "gateway.mode", message: "Invalid input" }],
  });
  await withEnvAsync({ OPENCLAW_PROFILE: undefined, OPENCLAW_CONTAINER_HINT: undefined }, () =>
    withMockedWindowsPlatform(() => requireValidConfig(runtime)),
  );
  expect(runtime.error).toHaveBeenCalledWith("Fix: openclaw --profile default doctor --fix");
  expect(runtime.error).toHaveBeenCalledWith("Inspect: openclaw --profile default config validate");
});
