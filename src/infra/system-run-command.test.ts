import { expect, test } from "vitest";
import {
  extractShellCommandFromArgv,
  formatExecCommand,
  resolveSystemRunCommandRequest,
} from "./system-run-command.js";

test("formats command arguments without losing whitespace", () => {
  expect(formatExecCommand(["echo", "hi there"])).toBe('echo "hi there"');
  expect(formatExecCommand(["runner "])).toBe('"runner "');
});

test.each([
  { argv: ["busybox", "sh", "-c", "echo hi"], expected: "echo hi" },
  { argv: ["bash", "script.sh"], expected: null },
])("extracts the shell payload for $argv", ({ argv, expected }) => {
  expect(extractShellCommandFromArgv(argv)).toBe(expected);
});

test.each(["-c", "-lc"])("binds the original sh %s argument for both request forms", (flag) => {
  const payload = " \tcat report\u00a0";
  const command = ["/bin/sh", flag, payload];
  for (const rawCommand of [payload, formatExecCommand(command)]) {
    expect(resolveSystemRunCommandRequest({ command, rawCommand })).toMatchObject({
      ok: true,
      shellPayload: payload,
      commandText: formatExecCommand(command),
      previewText: null,
    });
  }
  expect(resolveSystemRunCommandRequest({ command, rawCommand: "cat report" }).ok).toBe(false);
  expect(
    resolveSystemRunCommandRequest({
      command: ["/bin/sh", flag, "cat report"],
      rawCommand: payload,
    }).ok,
  ).toBe(false);
});

test("keeps rawless sh -lc fail-closed", () => {
  expect(extractShellCommandFromArgv(["/bin/sh", "-lc", "echo hi"])).toBeNull();
});

test("normalizes non-string argv and empty requests", () => {
  expect(resolveSystemRunCommandRequest({})).toMatchObject({
    ok: true,
    argv: [],
    commandText: "",
  });
  expect(resolveSystemRunCommandRequest({ command: ["echo", 123, false, null] })).toMatchObject({
    ok: true,
    argv: ["echo", "123", "false", "null"],
    commandText: "echo 123 false null",
  });
});

test.each`
  name                          | command                                                                              | rawCommand
  ${"cmd trailing arguments"}   | ${["cmd.exe", "/d", "/s", "/c", "echo", "SAFE&&whoami"]}                             | ${"echo"}
  ${"shell positional argv"}    | ${["/bin/sh", "-lc", '$0 "$1"', "/usr/bin/touch", "/tmp/marker"]}                    | ${'$0 "$1"'}
  ${"opaque positional argv"}   | ${["tcsh", "-c", "source $argv[1]", "/tmp/evil.csh"]}                                | ${"source $argv[1]"}
  ${"environment prelude"}      | ${["/usr/bin/env", "BASH_ENV=/tmp/payload.sh", "bash", "-lc", "echo hi"]}            | ${"echo hi"}
  ${"interactive bash"}         | ${["/bin/bash", "-i", "-c", "/usr/bin/printf ok"]}                                   | ${"/usr/bin/printf ok"}
  ${"interactive nushell"}      | ${["nu", "--interactive", "--execute", "/usr/bin/printf ok"]}                        | ${"/usr/bin/printf ok"}
  ${"attached nushell execute"} | ${["nu", "--interactive", "--execute=/usr/bin/printf ok"]}                           | ${"/usr/bin/printf ok"}
  ${"fish init command"}        | ${["/usr/bin/fish", "--init-command=/tmp/payload.fish", "-c", "/usr/bin/printf ok"]} | ${"/usr/bin/printf ok"}
`("rejects $name approval-display mismatch", ({ command, rawCommand }) => {
  expect(resolveSystemRunCommandRequest({ command, rawCommand })).toMatchObject({
    ok: false,
    message: expect.stringContaining("rawCommand does not match command"),
    details: { code: "RAW_COMMAND_MISMATCH" },
  });
});

test.each([
  { command: ["pwsh", "-NoProfile", "-File", "report.ps1", ""] },
  { command: ["env", "pwsh", "-NoProfileLoadTime", "/file", "report.ps1", ""] },
])("retains the complete PowerShell file request for $command", ({ command }) => {
  expect(extractShellCommandFromArgv(command)).toBeNull();
  expect(resolveSystemRunCommandRequest({ command, rawCommand: "report.ps1" })).toMatchObject({
    ok: true,
    shellPayload: null,
    previewText: null,
    commandText: formatExecCommand(command),
  });
});

test("does not extract script data as a command after uncertain startup", () => {
  const command = ["pwsh", "-conf", "value", "-File", "report.ps1", "-Command", "data"];
  expect(resolveSystemRunCommandRequest({ command })).toMatchObject({
    ok: true,
    shellPayload: null,
    previewText: null,
    commandText: formatExecCommand(command),
  });
});

test("keeps PowerShell command-with-args payloads bound", () => {
  expect(
    resolveSystemRunCommandRequest({
      command: ["pwsh", "-cwa", "Write-Output", "hi"],
      rawCommand: "Write-Output hi",
    }),
  ).toMatchObject({
    ok: true,
    shellPayload: "Write-Output hi",
    previewText: "Write-Output hi",
  });
});
