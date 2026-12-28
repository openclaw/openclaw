import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import * as installRoots from "../infra/windows-install-roots.js";
import { openScheduledTaskDefinitionSession } from "./schtasks-definition-session.js";

vi.mock("node:child_process", async (original) => ({
  ...(await original<typeof import("node:child_process")>()),
  spawn: vi.fn(),
}));
const actual = await vi.importActual<typeof import("node:child_process")>("node:child_process");
const tempDirs = useAutoCleanupTempDirTracker(afterEach);

beforeEach(() => {
  vi.spyOn(installRoots, "getWindowsPowerShellExePath").mockReturnValue("powershell.exe");
  vi.mocked(spawn).mockReset();
});
afterEach(() => vi.restoreAllMocks());

function fixture(source: string, ...argv: string[]) {
  let child: ChildProcess;
  vi.mocked(spawn).mockImplementationOnce((_exe, args) => {
    const script = Buffer.from(String(args.at(-1)), "base64").toString("utf16le");
    expect(script.match(/\$service\.Connect\(\)/gu)).toHaveLength(1);
    if (script.includes("Read-SelectedTask")) {
      expect(script).toContain("$folder.GetTask($taskName)");
      expect(script).toContain("$cause.HResult -in @(-2147024894,-2147024893)");
      expect(script).not.toContain("$folder.GetTasks(");
    } else {
      expect(script).toContain("$folder.GetTasks(1)");
      expect(script).toContain("$folder.GetFolders(0)");
    }
    expect(script.indexOf("Write-Snapshot 'OPEN'")).toBeLessThan(
      script.indexOf("[Console]::In.ReadLine()"),
    );
    expect(script.indexOf("[Console]::In.ReadLine()")).toBeLessThan(
      script.indexOf("Write-Snapshot $ack"),
    );
    expect(script).not.toContain("$task.LastRunTime");
    const processHandle = actual.spawn(process.execPath, ["-e", source, ...argv], {
      stdio: "pipe",
    });
    child = processHandle;
    return processHandle;
  });
  return () => {
    expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
    expect(spawn).toHaveBeenCalledTimes(1);
  };
}

it.each(["missing", "appeared", "different", "duplicate"] as const)(
  "checks a %s named registration twice on one connection",
  async (result) => {
    const name = "Example\\Selected Task";
    const row = { taskPath: name, actions: [], state: null };
    const closing =
      result === "missing"
        ? []
        : result === "different"
          ? [{ ...row, taskPath: "Other" }]
          : result === "duplicate"
            ? [row, row]
            : [row];
    const settled = fixture(
      "process.stdout.write('OPEN []\\n'); process.stdin.once('data', chunk => " +
        "process.stdout.write(chunk.toString().trim() + ' ' + process.argv[1] + '\\n'));",
      JSON.stringify(closing),
    );
    const session = await openScheduledTaskDefinitionSession(performance.now() + 5_000, name);
    expect(session.tasks).toEqual([]);
    const current = session.readClosing();
    if (result === "different" || result === "duplicate") {
      await expect(current).rejects.toMatchObject({ cause: { kind: "invalid-response" } });
    } else {
      await expect(current).resolves.toEqual(closing);
    }
    settled();
  },
);

it("rechecks registrations through one acknowledged child after the local reads", async () => {
  const file = path.join(tempDirs.make("scheduler-session-"), "registrations.json");
  await fs.writeFile(file, JSON.stringify([{ taskPath: "\\opening", actions: [], state: null }]));
  const settled = fixture(
    [
      "const file = process.argv[1];",
      "const snapshot = tag => process.stdout.write(tag + ' ' + require('node:fs').readFileSync(file) + '\\r\\n');",
      "snapshot('OPEN');",
      "require('node:readline').createInterface({input:process.stdin}).once('line', ack => snapshot(ack));",
    ].join("\n"),
    file,
  );
  await using session = await openScheduledTaskDefinitionSession(performance.now() + 5_000);
  expect(session.tasks.map((row) => row.taskPath)).toEqual(["\\opening"]);
  await fs.writeFile(file, JSON.stringify([{ taskPath: "\\closing", actions: [], state: null }]));
  expect((await session.readClosing()).map((row) => row.taskPath)).toEqual(["\\closing"]);
  settled();
});

it.each(["prior acknowledgement", "fixed tag"])(
  "rejects a separately buffered %s before requesting the current close",
  async (frame) => {
    const root = tempDirs.make("scheduler-replay-");
    const ackFile = path.join(root, "acknowledgement");
    if (frame === "fixed tag") {
      await fs.writeFile(ackFile, "CLOSE");
    } else {
      const first = fixture(
        [
          "process.stdout.write('OPEN []\\n');",
          "require('node:readline').createInterface({ input: process.stdin }).once('line', ack => {",
          "  require('node:fs').writeFileSync(process.argv[1], ack);",
          "  process.stdout.write(ack + ' []\\n');",
          "});",
        ].join("\n"),
        ackFile,
      );
      await using previous = await openScheduledTaskDefinitionSession(performance.now() + 5_000);
      expect(await previous.readClosing()).toEqual([]);
      first();
      vi.mocked(spawn).mockClear();
    }

    const replayed = path.join(root, "replayed");
    const trigger = path.join(root, "trigger");
    const second = fixture(
      [
        "const fs = require('node:fs');",
        "const [trigger, ack, replayed] = process.argv.slice(1);",
        "const timer = setInterval(() => {",
        "  if (!fs.existsSync(trigger)) return;",
        "  clearInterval(timer);",
        "  process.stdout.write(fs.readFileSync(ack, 'utf8') + ' []\\n', () => fs.writeFileSync(replayed, 'sent'));",
        "}, 10);",
        "process.stdin.resume();",
        "process.stdout.write('OPEN []\\n');",
      ].join("\n"),
      trigger,
      ackFile,
      replayed,
    );
    await using current = await openScheduledTaskDefinitionSession(performance.now() + 5_000);
    await fs.writeFile(trigger, "");
    await vi.waitFor(async () => expect(await fs.readFile(replayed, "utf8")).toBe("sent"));
    await expect(current.readClosing()).rejects.toMatchObject({
      cause: { kind: "invalid-response" },
    });
    second();
  },
);

it.each([
  ["opening EOF", "process.stdout.write('OPEN []')", "invalid-response"],
  ["early second frame", "process.stdout.write('OPEN []\\nCLOSE []\\n')", "invalid-response"],
  [
    "invalid UTF-8",
    "process.stdout.write(Buffer.from([79,80,69,78,32,255,10]))",
    "invalid-response",
  ],
  ["oversize frame", "process.stdout.write(Buffer.alloc(1024 * 1024 + 1, 65))", "spawn"],
  ["native denial", "process.stdout.write('ERROR -2147024891\\n'); process.exitCode=2", "native"],
] as const)("rejects %s and settles the opening child", async (name, source, kind) => {
  const settled = fixture(source);
  await expect(openScheduledTaskDefinitionSession(performance.now() + 5_000)).rejects.toMatchObject(
    {
      cause: name === "native denial" ? { kind, exitCode: 2, hresult: -2147024891 } : { kind },
    },
  );
  settled();
});

it.each([
  ["wrong acknowledgement", "process.stdout.write('CLOSE other []\\n')", "invalid-response"],
  ["partial closing output", "process.stdout.write(ack + ' []')", "invalid-response"],
  ["trailing partial", "process.stdout.write(ack + ' []\\ntrailing')", "invalid-response"],
  ["invalid row", "process.stdout.write(ack + ' [null]\\n')", "invalid-response"],
  ["nonzero exit", "process.stdout.write(ack + ' []\\n'); process.exitCode=1", "native"],
  ["stalled after ack", "setInterval(() => {}, 100)", "timeout"],
  [
    "frame without process settlement",
    "process.stdout.write(ack + ' []\\n');setInterval(() => {}, 100)",
    "timeout",
  ],
] as const)("rejects %s and settles the closing child", async (_name, reply, kind) => {
  const settled = fixture(
    "process.stdout.write('OPEN []\\n');require('node:readline').createInterface({input:process.stdin}).once('line',ack=>{" +
      reply +
      "});",
  );
  {
    await using session = await openScheduledTaskDefinitionSession(
      performance.now() + (kind === "timeout" ? 1_500 : 5_000),
    );
    await expect(session.readClosing()).rejects.toMatchObject({ cause: { kind } });
  }
  settled();
});

it("disposes an awaiting child on a launcher owner exception without requesting a closing snapshot", async () => {
  const settled = fixture(
    "process.stdout.write('OPEN []\\n'); process.stdin.resume(); setInterval(() => {},100);",
  );
  const inspect = async () => {
    await using session = await openScheduledTaskDefinitionSession(performance.now() + 5_000);
    expect(session.tasks).toEqual([]);
    throw new Error("launcher owner stopped");
  };
  await expect(inspect()).rejects.toThrow("launcher owner stopped");
  settled();
});
