import assert from "node:assert/strict";
import { writeFile } from "node:fs";
import { stripVTControlCharacters } from "node:util";

function failureDetail(text) {
  const plain = stripVTControlCharacters(text)
    .replace(/\b[a-z][\w+.-]*:\/\/\S+/giu, "[redacted]")
    .trim();
  if (!plain) {
    return "";
  }
  const lines = plain
    .split(/[\r\n]+/u)
    .map((line) =>
      /private key|(?:authorization|bearer|cookie|password|secret|token|api[-_]?key|_auth)["']?[\s:=]/iu.test(
        line,
      )
        ? "[redacted]"
        : line,
    );
  return lines.join("\n").slice(-2048);
}

const supervise = `
read -r self name state parent group session rest </proc/self/stat || exit 125
[ "$self" = "$$" ] && [ "$group" = "$$" ] && [ "$session" = "$$" ] || exit 125
trap 'trap "" TERM; kill -TERM 0; /bin/sleep 0.5; kill -KILL 0' TERM
"$@" </dev/null &
command=$!
exec 1>&- 2>&-
wait "$command"
status=$?
read -r release || :
exit "$status"
`;

/** Keep host and container probes interruptible when a collector stops reading. */
export function createMeasurementOutput() {
  const stop = new AbortController();
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
    process.on(signal, () => stop.abort(new Error(`Received ${signal}`)));
  }

  async function writeSample(line) {
    stop.signal.throwIfAborted();
    await new Promise((resolve) => {
      const done = () => resolve();
      stop.signal.addEventListener("abort", done, { once: true });
      writeFile(1, line, (error) => {
        stop.signal.removeEventListener("abort", done);
        if (error) {
          stop.abort(error);
        }
        done();
      });
    });
    stop.signal.throwIfAborted();
  }
  return { stop, writeSample };
}

export function createPodmanMeasurement(
  engine = ["podman", "--remote=false"],
  interruptGrace = 1000,
) {
  assert(
    Number.isSafeInteger(interruptGrace) &&
      interruptGrace > 0 &&
      5 * interruptGrace + 1000 <= 2147483647,
    "Invalid --interrupt-grace-ms",
  );
  const { stop, writeSample } = createMeasurementOutput();

  const captured = new Set();
  const containerId = /^[a-f0-9]{64}$/;
  async function drain(child, verb) {
    const cleanup = verb === "rm";
    let printed = "";
    async function readCreatedId() {
      for await (const chunk of child.stdout) {
        printed += Buffer.from(chunk).toString("latin1");
      }
      return printed;
    }
    const deadline = Promise.withResolvers();
    const timers = [];
    function interrupt() {
      const grace = cleanup ? 5 * interruptGrace : interruptGrace;
      timers.push(
        setTimeout(() => {
          try {
            child.kill("SIGTERM");
          } catch (error) {
            deadline.reject(error);
          }
        }, grace),
        setTimeout(
          () => deadline.reject(new Error("Podman did not drain after interruption")),
          grace + 1000,
        ),
      );
    }
    if (stop.signal.aborted) {
      interrupt();
    } else {
      stop.signal.addEventListener("abort", interrupt, { once: true });
    }
    try {
      const stdoutText = verb === "create" ? readCreatedId() : child.stdout.text();
      const output = Promise.all([stdoutText, child.stderr.text()]).finally(() =>
        child.stdin.end(),
      );
      const [status, [stdout, stderr]] = await Promise.race([
        Promise.all([child.exited, output]),
        deadline.promise,
      ]);
      if (verb === "create" && status === 0) {
        assert.match(stdout.trim(), containerId);
      }
      return [status, stdout, stderr];
    } finally {
      stop.signal.removeEventListener("abort", interrupt);
      for (const timer of timers) {
        clearTimeout(timer);
      }
      const id = printed.trim();
      if (containerId.test(id)) {
        assert(!captured.has(id), "Reused container ID");
        captured.add(id);
      }
    }
  }

  let maxRssKiB = 0;
  async function run(argv, cpu, prefix = engine) {
    const cleanup = argv[0] === "rm";
    if (!cleanup) {
      stop.signal.throwIfAborted();
    }
    const child = Bun.spawn(["/bin/sh", "-c", supervise, "sandbox-measure", ...prefix, ...argv], {
      detached: true,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    const [status, stdout, stderr] = await drain(child, argv[0]);
    if (status !== 0) {
      if (!cleanup) {
        stop.signal.throwIfAborted();
      }
      const details = [failureDetail(stderr)];
      if (argv[0] === "exec" && argv[2] === "pnpm") {
        details.push(failureDetail(stdout));
      }
      throw new Error(`${argv[0]} failed (${status}): ${details.filter(Boolean).join("\n")}`);
    }
    const usage = child.resourceUsage();
    maxRssKiB = Math.max(maxRssKiB, usage.maxRSS / 1024);
    if (cpu) {
      cpu.user += Number(usage.cpuTime.user);
      cpu.system += Number(usage.cpuTime.system);
    }
    return stdout;
  }

  async function removeCaptured() {
    const errors = [];
    for (const id of captured) {
      captured.delete(id);
      try {
        await run(["rm", "-f", "--time", "0", id]);
      } catch (error) {
        errors.push(`${id}: ${error.message}`);
      }
    }
    if (errors.length) {
      throw new Error("Container cleanup failed for " + errors.join(", "));
    }
  }

  return {
    stop,
    writeSample,
    captured,
    removeCaptured,
    run,
    host: (...argv) => run(argv, undefined, []),
    get maxRssKiB() {
      return maxRssKiB;
    },
  };
}
export function measurementFailed(name, error, status = 1) {
  const message = error instanceof Error ? error.message : String(error);
  const exit = () => process.exit(status);
  setTimeout(exit, 500);
  writeFile(2, `[${name}] ${message}\n[${name}] FAILED (exit ${status})\n`, exit);
}
