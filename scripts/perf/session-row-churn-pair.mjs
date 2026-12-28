#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  closeSync,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { constants as osConstants, devNull } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { terminateManagedChild } from "../lib/managed-child-process.mts";

export async function runSessionRowChurnPair(sandbox, argv) {
  const { values: args } = parseArgs({
    args: argv,
    options: {
      checkout: { type: "string" },
      root: { type: "string" },
      pair: { type: "string" },
      slot: { type: "string", default: "b" },
      "lock-fd": { type: "string" },
      "base-entry": { type: "string" },
      "fix-entry": { type: "string" },
      retention: { type: "boolean", default: false },
      help: { type: "boolean", short: "h" },
    },
  });
  if (args.help) {
    console.log(
      "Usage: session-row-churn-pair.mjs --checkout DIR --root RUN --pair N --base-entry FILE --fix-entry FILE [--slot a|b] [--lock-fd FD] [--retention]",
    );
    return;
  }
  assert(process.platform === "linux", "The pair coordinator needs a Linux campaign host");
  const sides = ["base", "fix"];
  const root = realpathSync(args.root);
  const checkout = realpathSync(args.checkout);
  const pair = Number(args.pair);
  const { slot, retention } = args;
  assert(
    root.startsWith(sandbox + "/") && dirname(root) !== sandbox,
    "Use a dedicated task sandbox run directory",
  );
  assert(
    /^\+?\d+$/u.test(args.pair ?? "") && Number.isSafeInteger(pair) && pair >= 1,
    "Expected a positive --pair",
  );
  assert(slot === "a" || slot === "b", "Expected --slot a or b");
  const read = (file) => JSON.parse(readFileSync(file, "utf8"));
  const entries = Object.fromEntries(
    sides.map((side) => [
      side,
      existsSync(args[`${side}-entry`])
        ? realpathSync(args[`${side}-entry`])
        : resolve(args[`${side}-entry`]),
    ]),
  );
  const ports = {};
  for (const side of sides) {
    const dir = join(root, side);
    assert(
      statSync(join(dir, "state/team-shape-summary.json")).isFile(),
      `Missing ${side} fixture`,
    );
    assert(!existsSync(join(dir, "output")), `Use a fresh ${side} output directory`);
    const port = read(join(dir, "state/openclaw.json"))?.gateway?.port;
    assert(port != null, `${side} fixture is missing gateway.port`);
    ports[side] = port;
  }
  const guard = join(sandbox, "slot-b-guard.sh");
  const lockPath = join(sandbox, slot === "a" ? ".quiet.lock" : ".quiet-b.lock");
  const supplied = args["lock-fd"];
  assert(supplied === undefined || /^\d+$/u.test(supplied), "Invalid --lock-fd");
  const lockFd = supplied === undefined ? openSync(lockPath, "a") : Number(supplied);
  try {
    const held = fstatSync(lockFd, { bigint: true });
    const expected = statSync(lockPath, { bigint: true });
    assert(
      held.dev === expected.dev && held.ino === expected.ino,
      "Inherited descriptor must name the selected slot lock",
    );
    const discard = openSync(devNull, "r+");
    const interrupt = new AbortController();
    const signals = ["SIGHUP", "SIGINT", "SIGTERM"];
    const onSignal = (name) =>
      interrupt.abort(new Error(`pair interrupted by signal ${osConstants.signals[name]}`));
    // Detached workers survive a terminal hangup. Keep custody while draining them.
    for (const signal of signals) {
      process.on(signal, onSignal);
    }

    function stdio(log, passLock = false) {
      const streams = ["inherit", log, log];
      if (supplied !== undefined) {
        // Linux can preserve an inherited high fd across exec. Replace that slot in every child.
        while (streams.length <= lockFd) {
          streams.push("ignore");
        }
        if (lockFd > 2 || streams[lockFd] === "inherit") {
          streams[lockFd] = discard;
        }
      }
      if (passLock) {
        streams[3] = lockFd;
      }
      return streams;
    }

    async function launch(command, commandArgs, { file, cwd, passLock } = {}) {
      const log = file ? openSync(file, "w") : "inherit";
      try {
        const child = spawn(command, commandArgs, {
          cwd,
          detached: true,
          stdio: stdio(log, passLock),
        });
        await once(child, "spawn");
        return child;
      } finally {
        if (typeof log === "number") {
          closeSync(log);
        }
      }
    }

    const running = (child) => child.exitCode === null && child.signalCode === null;
    // The live detached leader owns its group ID. Once reaped, that number can be reused.
    // Measured descendants that outlive their launcher belong to the identified scope below.
    async function stopChild(child, grace = 2000) {
      if (!running(child)) {
        return;
      }
      terminateManagedChild(child, "SIGTERM", { processGroupFallback: "never" });
      const deadline = performance.now() + grace;
      while (running(child) && performance.now() < deadline) {
        await delay(50);
      }
      if (running(child)) {
        terminateManagedChild(child, "SIGKILL", { processGroupFallback: "never" });
        const reapDeadline = performance.now() + 2000;
        while (running(child) && performance.now() < reapDeadline) {
          await delay(50);
        }
        assert(!running(child), "Pair child did not exit after SIGKILL");
      }
    }

    async function until(ready, timeout, message) {
      const deadline = performance.now() + timeout;
      for (;;) {
        interrupt.signal.throwIfAborted();
        if (ready()) {
          return;
        }
        assert(performance.now() < deadline, message);
        await delay(100);
      }
    }

    async function admit() {
      for (;;) {
        interrupt.signal.throwIfAborted();
        const locker = await launch(
          "flock",
          ["--exclusive", "--timeout", "2", "--conflict-exit-code", "75", "3"],
          { passLock: true },
        );
        try {
          await until(() => !running(locker), Infinity);
          if (locker.exitCode === 0) {
            break;
          }
          assert(locker.exitCode === 75, `flock failed: ${locker.exitCode ?? locker.signalCode}`);
        } finally {
          if (running(locker)) {
            await stopChild(locker);
          }
        }
      }
      const waiting = await launch(guard, ["wait"]);
      try {
        await until(() => !running(waiting), Infinity);
        assert.equal(waiting.exitCode, 0, "Team guard wait failed");
      } finally {
        if (running(waiting)) {
          await stopChild(waiting);
        }
      }
    }

    const start = slot === "a" ? 96 : 64;
    const bank = Array.from({ length: 32 }, (_, i) => start + i);
    const order = pair % 2 ? sides : sides.toReversed();
    const cpus = Object.fromEntries(
      sides.map((side) => [side, bank.filter((_, i) => i % 2 === order.indexOf(side)).join(",")]),
    );
    const prefix = join(root, "start");
    // PID-based names are visible to the operator. Only this scope generation is ours to stop.
    const description = `Session row churn pair ${randomUUID()}`;
    const unit = (side) => `session-row-churn-${process.pid}-${side}.scope`;
    const load = () => readFileSync("/proc/loadavg", "utf8").trim();

    async function launchSide(side) {
      const dir = join(root, side);
      for (const name of ["home", "tmp"]) {
        mkdirSync(join(dir, name), { recursive: true });
      }
      const measure = [
        "systemd-run",
        "--scope",
        "--quiet",
        `--unit=${unit(side)}`,
        `--description=${description}`,
        "-p",
        `AllowedCPUs=${cpus[side]}`,
        "-p",
        "CPUWeight=10",
        "-p",
        "IOWeight=10",
        "-p",
        "MemoryMax=24G",
        "nice",
        "-n",
        "10",
        "ionice",
        "-c3",
        "env",
        `HOME=${join(dir, "home")}`,
        `OPENCLAW_HOME=${join(dir, "home")}`,
        `TMPDIR=${join(dir, "tmp")}`,
        "node",
        "--enable-source-maps",
        "--import",
        "./scripts/tsx.mjs",
        "scripts/perf/reconnect-read-wave-measure.ts",
        "--root",
        join(dir, "state"),
        "--output",
        join(dir, "output"),
        "--entry",
        entries[side],
        "--clients",
        "65",
        "--port",
        String(ports[side]),
        "--sync",
        prefix,
        "--side",
        side,
      ];
      if (retention) {
        measure.push("--retention");
      }
      // Preparation can run at nice 19. Reset before starting the scope so nice +10 is absolute 10.
      return await launch(
        "/bin/sh",
        ["-c", 'renice 0 -p "$$" >/dev/null && exec "$@"', "pair", ...measure],
        {
          cwd: checkout,
          file: join(dir, "measure.log"),
        },
      );
    }

    async function stopSide(side, child) {
      const scope = unit(side);
      const options = { stdio: stdio("ignore"), timeout: 5000, killSignal: "SIGKILL" };
      const capture = stdio("ignore");
      capture[1] = "pipe";
      const ownsScope = () => {
        const result = spawnSync(
          "systemctl",
          ["show", "--property=LoadState,Description,ActiveState", scope],
          {
            ...options,
            stdio: capture,
            encoding: "utf8",
          },
        );
        const fields = result.stdout?.trim().split("\n") ?? [];
        if (fields.includes("LoadState=not-found")) {
          return false;
        }
        assert(!result.error && result.status === 0, "Could not inspect systemd scope");
        return (
          fields.includes(`Description=${description}`) &&
          !fields.includes("ActiveState=inactive") &&
          !fields.includes("ActiveState=failed")
        );
      };
      const killScope = (signal) => {
        if (ownsScope()) {
          spawnSync("systemctl", ["kill", `--signal=${signal}`, scope], options);
        }
      };
      try {
        killScope("SIGTERM");
      } finally {
        try {
          await stopChild(child, 20_000);
        } finally {
          killScope("SIGKILL");
        }
      }
      const deadline = performance.now() + 5000;
      while (ownsScope()) {
        assert(performance.now() < deadline, "Scope did not drain");
        await delay(50);
      }
    }

    async function runPair() {
      const meta = { pair, slot, startEpochMs: Date.now(), cpus, retention, ports, sync: [] };
      const children = new Map();
      const monitors = [];
      let failure;
      try {
        monitors.push(
          await launch(guard, ["watch", String(process.pid)], { file: join(root, "guard.log") }),
        );
        try {
          monitors.push(
            await launch("mpstat", ["-P", bank.join(","), "1"], {
              file: join(root, "outside-load.log"),
            }),
          );
        } catch (error) {
          if (error.code !== "ENOENT") {
            throw error;
          }
          meta.outsideLoad = "mpstat unavailable; /proc/loadavg at start/end only";
        }
        meta.loadStart = load();
        for (const side of order) {
          interrupt.signal.throwIfAborted();
          children.set(side, await launchSide(side));
        }
        for (let wave = 0; wave < (retention ? 5 : 1); wave++) {
          const files = sides.map((side) => `${prefix}.wave-${wave}.${side}.ready`);
          await until(
            () => {
              if (files.every((f) => statSync(f, { throwIfNoEntry: false })?.isFile())) {
                return true;
              }
              for (const [side, child] of children) {
                assert(running(child), `${side} exited before wave ${wave} ready`);
              }
              return false;
            },
            180_000,
            "pair startup/wave synchronization timed out",
          );
          const startEpochMs = Date.now() + 2500;
          const go = `${prefix}.wave-${wave}.go`;
          writeFileSync(go + ".tmp", String(startEpochMs));
          renameSync(go + ".tmp", go);
          meta.sync.push({ wave, startEpochMs, ready: files.map(read) });
        }
        for (const [side, child] of children) {
          await until(() => !running(child), 240_000, `${side} measurement timed out`);
          assert(
            child.exitCode === 0,
            `${side} exited ${child.exitCode ?? child.signalCode}; keep entire failed pair as setup evidence`,
          );
        }
      } catch (error) {
        failure = error;
      } finally {
        const cleanup = [
          ...Array.from(children, ([side, child]) => ({
            owner: unit(side),
            completion: stopSide(side, child),
          })),
          ...monitors.map((child) => ({
            owner: basename(child.spawnfile),
            completion: stopChild(child),
          })),
        ];
        const stopped = await Promise.allSettled(cleanup.map(({ completion }) => completion));
        const unverified = stopped.flatMap((result, i) =>
          result.status === "rejected" ? [`${cleanup[i].owner}: ${result.reason.message}`] : [],
        );
        failure ??= interrupt.signal.reason;
        // A signal and a failed teardown can coincide. The operator needs every unresolved owner.
        if (unverified.length) {
          failure = new Error(
            [
              ...new Set([failure?.message, interrupt.signal.reason?.message].filter(Boolean)),
              `Keep slot ${slot} out of use until cleanup is verified.`,
              ...unverified,
            ].join("\n"),
          );
        }
        meta.valid = !failure;
        if (failure) {
          meta.error = failure.message;
        }
        meta.endEpochMs = Date.now();
        meta.loadEnd = load();
        writeFileSync(join(root, "pair.json"), JSON.stringify(meta, null, 2) + "\n");
      }
      if (failure) {
        throw failure;
      }
    }

    try {
      await admit();
      await runPair();
    } finally {
      for (const signal of signals) {
        process.off(signal, onSignal);
      }
      closeSync(discard);
    }
  } finally {
    if (supplied === undefined) {
      closeSync(lockFd);
    }
  }
}

if (import.meta.main) {
  runSessionRowChurnPair("/srv/perf-sandbox", process.argv.slice(2)).catch(
    /** @param {unknown} error */ (error) => {
      console.error(error instanceof Error ? error.message : String(error));
      console.error("[session-row-churn-pair] FAILED (exit 1)");
      process.exitCode = 1;
    },
  );
}
