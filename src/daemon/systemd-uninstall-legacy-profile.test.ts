import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { nativeExit } from "./systemd-exec.test-support.js";
import {
  captureOutput,
  expectFiles,
  legacyGatewayUnit,
  writeUnit,
} from "./systemd-files.test-support.js";
import { uninstallSystemdService } from "./systemd-install.js";
import { resolveSystemdUnitPath } from "./systemd-service-files.js";

const execFileMock = vi.hoisted(() => vi.fn<typeof import("./exec-file.js").execFileUtf8>());
// mock-isolation: No calls to the host's service manager.
vi.mock("./exec-file.js", async () => {
  const { createSystemdExecFixture } = await import("./systemd-exec.test-support.js");
  return { execFileUtf8: createSystemdExecFixture(execFileMock, { useScenarioResponse: false }) };
});

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

it("disables and removes only the installed legacy profile unit", async () => {
  const env = {
    HOME: tempDirs.make("openclaw-systemd-uninstall-"),
    OPENCLAW_PROFILE: "work",
    DBUS_SESSION_BUS_ADDRESS: "unix:path=/fixture/bus",
  };
  const directory = path.dirname(resolveSystemdUnitPath(env));
  await fs.mkdir(directory, { recursive: true });
  const name = "openclaw-work.service";
  const installed = path.join(directory, name);
  const unrelated = path.join(directory, "openclaw-other.service");
  const content = legacyGatewayUnit("2026.6.35", "ExecStart=/usr/bin/openclaw gateway run");
  await writeUnit(installed, content);
  await writeUnit(unrelated, content);
  execFileMock.mockImplementation(async (command, args) => {
    if (command === "busctl") {
      expect(args).toContain(name);
      return nativeExit("", `Call failed: Unit ${name} not found.`, 1);
    }
    return nativeExit();
  });

  await uninstallSystemdService({ env, stdout: captureOutput().stdout });

  expect(execFileMock.mock.calls.map(([, args]) => args)).toEqual([
    ["--user", "status"],
    expect.arrayContaining(["LoadUnit", name]),
    ["--user", "disable", "--now", name],
    ["--user", "daemon-reload"],
    ["--user", "reset-failed", name],
  ]);
  await expectFiles({ [installed]: null, [unrelated]: content });
});
