import { expect, it } from "vitest";
import { buildNodeShellCommand, resolveNodePrepareCommand } from "./node-shell.js";

it.each([
  ["win32", ["cmd.exe", "/d", "/s", "/c"]],
  ["windows", ["cmd.exe", "/d", "/s", "/c"]],
  [" Windows 11 ", ["cmd.exe", "/d", "/s", "/c"]],
  ["darwin", ["/bin/sh", "-c"]],
  ["macOS", ["/bin/sh", "-c"]],
  ["macOS 26.5.2", ["/bin/sh", "-c"]],
  ["linux", ["/bin/sh", "-lc"]],
  [undefined, ["/bin/sh", "-lc"]],
  [null, ["/bin/sh", "-lc"]],
  ["   ", ["/bin/sh", "-lc"]],
] as const)("builds the node shell for platform %j", (platform, shell) => {
  expect(buildNodeShellCommand("echo hi", platform)).toEqual([...shell, "echo hi"]);
  expect(buildNodeShellCommand("/bin/tool", platform)).toEqual([...shell, "/bin/tool"]);
});

it.each([
  "",
  " ",
  "tool",
  "./tool",
  "/bin/tool arg",
  " /bin/tool",
  "/bin/tool ",
  "'/bin/tool'",
  "/bin/*",
  "/bin/$tool",
  "/bin/$(tool)",
  "/bin/a;/bin/b",
  "/bin/a|b",
  "/bin/a\nb",
])("keeps shell syntax for %j", (command) => {
  const argv = buildNodeShellCommand(command, "linux");
  expect(resolveNodePrepareCommand(argv, command, true)).toEqual(["/bin/sh", "-lc", command]);
});

it.each([
  ["/bin/bash", "-lc", "/bin/tool"],
  ["/bin/sh", "-lc", "/bin/tool", "arg"],
  ["/bin/sh", "-c", "/bin/other"],
])("keeps non-transport argv for %s", (...argv) => {
  expect(resolveNodePrepareCommand(argv, "/bin/tool", true)).toEqual(argv);
});
