import { spawnSync, type StdioOptions } from "node:child_process";
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";

const coordinator = new URL("../../scripts/perf/session-row-churn-pair.mjs", import.meta.url).href;
function fixture() {
  const sandbox = mkdtempSync(join(tmpdir(), "session-row-churn-pair-"));
  onTestFinished(() => rmSync(sandbox, { recursive: true, force: true }));
  const root = join(sandbox, "task", "run");
  for (const side of ["base", "fix"]) {
    const state = join(root, side, "state");
    mkdirSync(state, { recursive: true });
    writeFileSync(join(state, "team-shape-summary.json"), "{}");
    writeFileSync(join(state, "openclaw.json"), '{"gateway":{"port":62000}}');
  }
  const command = [
    "--input-type=module",
    "--eval",
    `import {runSessionRowChurnPair as run} from ${JSON.stringify(coordinator)}; await run(process.argv[1],process.argv.slice(2))`,
    sandbox,
    "--root",
    root,
    "--checkout",
    sandbox,
    "--pair",
    "1",
    "--base-entry",
    "base",
    "--fix-entry",
    "fix",
  ];
  return { sandbox, root, command };
}

describe.skipIf(process.platform !== "linux")("session row churn pair custody", () => {
  it("uses the parent's sparse descriptor and keeps it out of the guard", () => {
    const { sandbox, root, command } = fixture();
    const lock = join(sandbox, ".quiet-b.lock");
    const log = join(sandbox, "guard-result");
    writeFileSync(
      join(sandbox, "slot-b-guard.sh"),
      [
        "#!/bin/sh",
        "for f in /proc/$$/fd/*; do",
        '  if [ "$f" -ef "$PAIR_TEST_LOCK" ]; then echo leak > "$PAIR_TEST_LOG"; exit 91; fi',
        "done",
        'echo "$1" > "$PAIR_TEST_LOG"',
        "exit 11",
      ].join("\n") + "\n",
      { mode: 0o700 },
    );
    const fd = openSync(lock, "a");
    try {
      const acquired = spawnSync("flock", ["-nx", "3"], {
        stdio: ["ignore", "ignore", "ignore", fd],
      });
      expect(acquired.status).toBe(0);
      // Leaving holes before 83 exercises libuv's sparse inherited-descriptor case.
      const stdio: Exclude<StdioOptions, string> = Array(84).fill("ignore");
      stdio[1] = "pipe";
      stdio[2] = "pipe";
      stdio[83] = fd;
      const run = spawnSync(process.execPath, [...command, "--lock-fd", "83"], {
        stdio,
        env: { ...process.env, PAIR_TEST_LOCK: lock, PAIR_TEST_LOG: log },
        timeout: 5000,
        encoding: "utf8",
      });
      expect(run.error).toBeUndefined();
      expect(run.status).toBe(1);
      expect(run.stderr).toContain("Team guard wait failed");
      expect(readFileSync(log, "utf8")).toBe("wait\n");
      expect(existsSync(join(root, "pair.json"))).toBe(false);
      expect(spawnSync("flock", ["-nx", lock, "true"]).status).toBe(1);
    } finally {
      closeSync(fd);
    }
    expect(spawnSync("flock", ["-nx", lock, "true"]).status).toBe(0);
  });
  it("rejects an incomplete fix fixture before opening the slot lock", () => {
    const { sandbox, root, command } = fixture();
    writeFileSync(join(root, "fix", "state", "openclaw.json"), '{"gateway":{}}');
    const run = spawnSync(process.execPath, command, { encoding: "utf8", timeout: 5000 });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("fix fixture is missing gateway.port");
    expect(existsSync(join(sandbox, ".quiet-b.lock"))).toBe(false);
    expect(existsSync(join(root, "pair.json"))).toBe(false);
  });
  it("leaves the group number of a reaped guard alone", () => {
    const { sandbox, root, command } = fixture();
    const executable = (name: string, body: string) =>
      writeFileSync(join(sandbox, name), "#!/bin/sh\n" + body + "\n", { mode: 0o700 });
    const guardId = join(sandbox, "guard-id");
    const signals = join(sandbox, "signals");
    executable("slot-b-guard.sh", 'if [ "$1" = watch ]; then echo "$$" > "$PAIR_TEST_GUARD"; fi');
    executable("mpstat", "exit 0");
    executable("systemd-run", "sleep 0.3; exit 17");
    executable("systemctl", "echo LoadState=not-found; exit 4");
    const preload = join(sandbox, "recycled-group.mjs");
    // Simulate the kernel reporting a new group at the old ID; never signal that group.
    writeFileSync(
      preload,
      `
      import { existsSync, readFileSync, appendFileSync } from "node:fs";
      const original = process.kill.bind(process);
      process.kill = (pid, signal) => {
        const path = process.env.PAIR_TEST_GUARD;
        if (existsSync(path) && pid === -Number(readFileSync(path,"utf8"))) {
          appendFileSync(process.env.PAIR_TEST_SIGNALS, String(signal) + "\\n");
          return true;
        }
        return original(pid, signal);
      };
    `,
    );
    const run = spawnSync(process.execPath, ["--import", preload, ...command], {
      env: {
        ...process.env,
        PATH: sandbox + ":" + process.env.PATH,
        PAIR_TEST_GUARD: guardId,
        PAIR_TEST_SIGNALS: signals,
      },
      timeout: 5000,
      encoding: "utf8",
    });
    expect(run.error).toBeUndefined();
    expect(run.status).toBe(1);
    expect(existsSync(guardId)).toBe(true);
    expect(JSON.parse(readFileSync(join(root, "pair.json"), "utf8")).valid).toBe(false);
    expect(existsSync(signals)).toBe(false);
  });
  it.each([false, true])(
    "records a terminal hangup with failed scope inspection = %s",
    (inspectionFails) => {
      const { sandbox, root, command } = fixture();
      const guardId = join(sandbox, "guard-id");
      writeFileSync(
        join(sandbox, "slot-b-guard.sh"),
        [
          "#!/bin/sh",
          'if [ "$1" = watch ]; then',
          '  echo "$$" > "$PAIR_TEST_GUARD"',
          '  while [ ! -f "$PAIR_TEST_GUARD.base" ] || [ ! -f "$PAIR_TEST_GUARD.fix" ]; do sleep .02; done',
          '  kill -HUP "$2"',
          "  exec sleep 30",
          "fi",
        ].join("\n") + "\n",
        { mode: 0o700 },
      );
      const commands = {
        renice: "exit 0",
        mpstat: "exec sleep 30",
        "systemd-run": [
          'for arg in "$@"; do',
          '  case "$arg" in --unit=*-base.scope) touch "$PAIR_TEST_GUARD.base";; --unit=*-fix.scope) touch "$PAIR_TEST_GUARD.fix";; esac',
          "done",
          "exec sleep 30",
        ].join("\n"),
        systemctl: inspectionFails ? "exit 1" : "echo LoadState=not-found; exit 4",
      };
      for (const [name, body] of Object.entries(commands)) {
        writeFileSync(join(sandbox, name), "#!/bin/sh\n" + body + "\n", { mode: 0o700 });
      }
      const run = spawnSync(process.execPath, command, {
        env: { ...process.env, PATH: sandbox + ":" + process.env.PATH, PAIR_TEST_GUARD: guardId },
        timeout: 5000,
        encoding: "utf8",
      });
      expect(run.error).toBeUndefined();
      expect(run.status).toBe(1);
      const meta = JSON.parse(readFileSync(join(root, "pair.json"), "utf8"));
      expect(meta.valid).toBe(false);
      expect(meta.error).toContain("pair interrupted by signal 1");
      if (inspectionFails) {
        for (const side of ["base", "fix"]) {
          expect(meta.error).toContain(`-${side}.scope: Could not inspect systemd scope`);
        }
        expect(meta.error).toContain("Keep slot b out of use until cleanup is verified.");
      } else {
        expect(meta.error).toBe("pair interrupted by signal 1");
      }
      expect(existsSync(join("/proc", readFileSync(guardId, "utf8").trim()))).toBe(false);
    },
  );
});
