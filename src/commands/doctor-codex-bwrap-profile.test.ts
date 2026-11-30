import { spawnSync, type SpawnOptions } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { withNoteOutput } from "../../packages/terminal-core/src/note-output.js";
import { createCliTtyMock } from "../cli/test-runtime-capture.js";
import { createNonExitingRuntime } from "../runtime.js";
import { withTempDir } from "../test-utils/temp-dir.js";
import { withMockedPlatform } from "../test-utils/vitest-spies.js";
import { createDoctorPrompter, type DoctorOptions } from "./doctor-prompter.js";
import { noteCodexBwrapNamespaceWarnings } from "./doctor-sandbox.js";

// Keep the real Doctor diagnosis + consent path, but never prompt or elevate on the test host.
const { confirm, note, probe, spawn } = vi.hoisted(() => ({
  confirm: vi.fn(),
  note: vi.fn(),
  probe: vi.fn(),
  spawn: vi.fn<(program: string, args: string[], options: SpawnOptions) => EventEmitter>(),
}));
vi.mock("@clack/prompts", async (original) => ({
  ...(await original<typeof import("@clack/prompts")>()),
  confirm,
}));
vi.mock("../../packages/terminal-core/src/note.js", async (original) => ({
  ...(await original<typeof import("../../packages/terminal-core/src/note.js")>()),
  note,
}));
vi.mock("../process/spawn-utils.js", async (original) => ({
  ...(await original<typeof import("../process/spawn-utils.js")>()),
  spawnProcess: spawn,
}));
vi.mock("../flows/bundled-health-checks.js", () => ({
  resolveCodexHealthApi: () => ({
    status: "available",
    api: { probeLocalCodexWorkspaceWriteSandbox: probe },
  }),
}));

const guide = fs.readFileSync(
  new URL("../../docs/plugins/codex-harness-reference/approval-and-sandbox.md", import.meta.url),
  "utf8",
);
const manual = guide.split("```sh\n")[1]!.split("\n```")[0]!;
const tty = createCliTtyMock();
const writeOutput = vi.fn<typeof process.stderr.write>().mockReturnValue(true);
const run = (options: DoctorOptions = {}) => {
  const prompter = createDoctorPrompter({ runtime: createNonExitingRuntime(), options });
  return withNoteOutput(
    () => process.stderr,
    () => withMockedPlatform("linux", () => noteCodexBwrapNamespaceWarnings({}, {}, prompter)),
  );
};
const expectNote = (text: string) =>
  expect(note).toHaveBeenCalledWith(expect.stringContaining(text), "Sandbox");
let exitCode: number;
beforeEach(() => {
  vi.clearAllMocks();
  tty.set(true);
  vi.stubEnv("OPENCLAW_UPDATE_IN_PROGRESS", undefined);
  vi.stubEnv("OPENCLAW_SUPPRESS_NOTES", undefined);
  vi.spyOn(process.stderr, "write").mockImplementation(writeOutput);
  exitCode = 0;
  confirm.mockResolvedValue(true);
  probe.mockReset().mockResolvedValueOnce({
    status: "denied",
    command: "codex sandbox",
    denial: "bwrap: setting up uid map: Permission denied",
  });
  vi.spyOn(fs.promises, "readFile").mockImplementation(async (file) => {
    if (file === "/etc/os-release") {
      return 'ID=ubuntu\nVERSION_ID="24.04"';
    }
    if (file === "/proc/sys/kernel/apparmor_restrict_unprivileged_userns") {
      return "1";
    }
    throw new Error("Unexpected host file");
  });
  spawn.mockImplementation(() => {
    const child = new EventEmitter();
    queueMicrotask(() => child.emit("exit", exitCode, null));
    return child;
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  tty.restore();
});
it.each([
  ["declined", {}],
  ["--yes", { yes: true }],
  ["--fix/--repair", { repair: true }],
  ["--non-interactive", { nonInteractive: true }],
  ["--force", { force: true }],
  ["update", {}],
  ["no terminal", {}],
] as const)("leaves the host unchanged: %s", async (mode, options) => {
  confirm.mockResolvedValue(mode !== "declined");
  vi.stubEnv("OPENCLAW_UPDATE_IN_PROGRESS", mode === "update" ? "1" : undefined);
  tty.set(mode !== "no terminal");
  await run(options);
  expectNote("Ubuntu 24.04 restricts unprivileged user namespaces");
  expect(confirm).toHaveBeenCalledTimes(mode === "declined" ? 1 : 0);
  expect(spawn).not.toHaveBeenCalled();
  expect(writeOutput).toHaveBeenCalledWith(`\n${manual}\n\n`);
  expect(probe).toHaveBeenCalledOnce();
});

it.skipIf(process.platform !== "linux")(
  "refuses disabled user namespaces before touching the host",
  async () => {
    await withTempDir("bwrap-doctor-", async (dir) => {
      const knob = `${dir}/clone`;
      await fs.promises.writeFile(knob, "0\n");
      const script = manual.split("\n").slice(2, -1).join("\n");
      const result = spawnSync(
        "/bin/sh",
        [
          "-eu",
          "-c",
          script.replace("/proc/sys/kernel/unprivileged_userns_clone", '"$1"'),
          "repair",
          knob,
        ],
        {
          encoding: "utf8",
          env: { PATH: "/dev/null" },
        },
      );
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("kernel.unprivileged_userns_clone=0");
    });
  },
);

it("loads the packaged profile only on explicit consent and verifies Codex again", async () => {
  probe.mockResolvedValueOnce({ status: "ok", command: "codex sandbox" });
  await run();
  expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ initialValue: false }));
  expect(spawn).toHaveBeenCalledOnce();
  const [program, args, options] = spawn.mock.calls[0]!;
  expect(program).toBe("/usr/bin/sudo");
  expect(options).toMatchObject({
    cwd: "/",
    stdio: "inherit",
    env: { PATH: "/usr/sbin:/usr/bin" },
  });
  const script = manual.split("\n").slice(2, -1).join("\n");
  // Changing the docs and implementation together must not reintroduce a collection install or replace.
  expect(script).toContain("apt-get download apparmor-profiles");
  expect(script).not.toMatch(/apt-get[^\n]*install[^\n]*apparmor-profiles/);
  expect(script).toContain("apparmor_parser --add --binary policy.bin");
  expect(script).not.toMatch(/apparmor_parser[^\n]* (?:-r|--replace)\b/);
  expect(args).toEqual([
    "--",
    "/usr/bin/env",
    "-i",
    "PATH=/usr/sbin:/usr/bin",
    "HOME=/root",
    "LC_ALL=C",
    "/bin/sh",
    "-eu",
    "-c",
    script,
  ]);
  expect(probe).toHaveBeenCalledTimes(2);
  expectNote("Codex's workspace-write sandbox check now passes");
});

it.each(["sudo failed", "probe skipped"] as const)("does not report repair: %s", async (mode) => {
  exitCode = mode === "sudo failed" ? 1 : 0;
  probe.mockResolvedValueOnce({ status: "skipped", reason: "No local runtime" });
  await run();
  expectNote(mode === "sudo failed" ? "exit code 1" : "No local runtime");
  expect(note).not.toHaveBeenCalledWith(expect.stringContaining("check now passes"), "Sandbox");
});
