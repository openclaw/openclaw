import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { note } from "../../packages/terminal-core/src/note.js";
import * as hostSource from "../gateway/desktop/host-source.js";
import * as rfbProbe from "../gateway/desktop/rfb-probe.js";
import * as execRunner from "../process/exec-runner.js";
import { createCommandResult } from "../test-utils/npm-spec-install-test-helpers.js";
import {
  checkHostDesktopRepairPending,
  collectHostDesktopHealthFindings,
  noteHostDesktopHealth,
} from "./doctor-host-desktop.js";

vi.mock("../../packages/terminal-core/src/note.js", () => ({ note: vi.fn() }));
const hostConfig = { desktop: { host: { enabled: true } } };
const manualPath = "System Settings → General → Sharing → Screen Sharing";
const repairCommand =
  "sudo launchctl enable system/com.apple.screensharing && sudo launchctl kickstart -k system/com.apple.screensharing";
const unavailable: hostSource.HostDesktopInspection = {
  status: { enabled: true, state: "unavailable", port: 5900 },
  detail: "Screen Sharing unavailable",
  unavailableReason: "not-listening",
};
beforeEach(() => {
  vi.spyOn(hostSource, "inspectHostDesktop").mockResolvedValue(unavailable);
  vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
});
afterEach(() => {
  vi.mocked(note).mockReset();
  vi.restoreAllMocks();
});

async function repair(approved: boolean, code = 0) {
  const runCommand = vi
    .spyOn(execRunner, "runCommandWithTimeout")
    .mockResolvedValue(createCommandResult({ code }));
  const confirmRuntimeRepair = vi.fn(async () => approved);
  await noteHostDesktopHealth(hostConfig, {
    prompter: { shouldRepair: true, confirmRuntimeRepair },
  });
  return { runCommand, confirmRuntimeRepair };
}

it("reports managed configured and failed states distinctly", async () => {
  const config = { desktop: { host: { enabled: true, managed: true } } };
  vi.mocked(hostSource.inspectHostDesktop)
    .mockReset()
    .mockResolvedValueOnce({
      status: { enabled: true, state: "managed", managedState: "unknown", port: 5900 },
      detail: "managed (configured)",
    })
    .mockResolvedValueOnce({
      status: { enabled: true, state: "managed", managedState: "failed", port: 46_001 },
      detail: "managed (failed: startxfce4 not installed)",
    });
  vi.spyOn(process, "platform", "get").mockReturnValue("linux");
  await noteHostDesktopHealth(config);
  expect(note).toHaveBeenCalledWith("managed (configured)", "Host desktop");
  await expect(collectHostDesktopHealthFindings(config)).resolves.toMatchObject([
    { severity: "warning", message: "managed (failed: startxfce4 not installed)" },
  ]);
});

it("leaves native sharing unprobed without offering to enable Screen Sharing", async () => {
  vi.mocked(hostSource.inspectHostDesktop).mockRestore();
  vi.spyOn(rfbProbe, "probeRfbServer").mockResolvedValue({
    kind: "unreachable",
    connectionRefused: true,
  });
  const config = { desktop: { host: { enabled: true, native: true } } };
  const confirmRuntimeRepair = vi.fn(async () => false);
  await noteHostDesktopHealth(config, { prompter: { shouldRepair: true, confirmRuntimeRepair } });
  expect(confirmRuntimeRepair).not.toHaveBeenCalled();
  await expect(collectHostDesktopHealthFindings(config)).resolves.toMatchObject([
    { severity: "info", message: expect.stringContaining("native") },
  ]);
});

it("runs the exact Screen Sharing repair only after interactive confirmation", async () => {
  vi.mocked(hostSource.inspectHostDesktop)
    .mockReset()
    .mockResolvedValueOnce(unavailable)
    .mockResolvedValueOnce({
      status: { enabled: true, state: "attached", port: 5900, security: "ARD" },
      detail: "attached (127.0.0.1:5900, security: ARD)",
    });
  const { runCommand, confirmRuntimeRepair } = await repair(true);
  expect(confirmRuntimeRepair).toHaveBeenCalledWith({
    message:
      "Enable macOS Screen Sharing now using sudo launchctl? This system service may accept connections from other network interfaces according to macOS Sharing settings.",
    initialValue: false,
    requiresInteractiveConfirmation: true,
  });
  expect(runCommand.mock.calls.map(([argv]) => argv)).toEqual([
    ["sudo", "launchctl", "enable", "system/com.apple.screensharing"],
    ["sudo", "launchctl", "kickstart", "-k", "system/com.apple.screensharing"],
  ]);
  expect(note).toHaveBeenCalledWith("attached (127.0.0.1:5900, security: ARD)", "Host desktop");
});

it.each([
  { approved: false, code: 0, commands: 0 },
  { approved: true, code: 1, commands: 1 },
])(
  "reports manual repair after approval=$approved, exit=$code",
  async ({ approved, code, commands }) => {
    const { runCommand } = await repair(approved, code);
    expect(runCommand).toHaveBeenCalledTimes(commands);
    if (!approved) {
      expect(note).toHaveBeenCalledWith(
        `Enable Screen Sharing manually in ${manualPath}.`,
        "Host desktop repair",
      );
    } else {
      for (const text of [repairCommand, manualPath]) {
        expect(note).toHaveBeenCalledWith(expect.stringContaining(text), "Host desktop repair");
      }
    }
  },
);

it("reports pending work only when an interactive repair would enable Screen Sharing", async () => {
  const runCommand = vi.spyOn(execRunner, "runCommandWithTimeout");
  const prompter = (shouldRepair: boolean, canPrompt: boolean) => ({
    shouldRepair,
    repairMode: {
      shouldRepair,
      shouldForce: false,
      nonInteractive: !canPrompt,
      canPrompt,
      updateInProgress: false,
    },
  });
  await expect(checkHostDesktopRepairPending(hostConfig, prompter(true, true))).resolves.toBe(
    "work",
  );
  await expect(checkHostDesktopRepairPending(hostConfig, prompter(true, false))).resolves.toBe(
    "none",
  );
  await expect(checkHostDesktopRepairPending(hostConfig, prompter(false, true))).resolves.toBe(
    "none",
  );
  vi.mocked(hostSource.inspectHostDesktop).mockResolvedValue({
    status: { enabled: true, state: "attached", port: 5900, security: "ARD" },
    detail: "attached (127.0.0.1:5900, security: ARD)",
  });
  await expect(checkHostDesktopRepairPending(hostConfig, prompter(true, true))).resolves.toBe(
    "none",
  );
  vi.spyOn(process, "platform", "get").mockReturnValue("linux");
  await expect(checkHostDesktopRepairPending(hostConfig, prompter(true, true))).resolves.toBe(
    "none",
  );
  expect(runCommand).not.toHaveBeenCalled();
});
