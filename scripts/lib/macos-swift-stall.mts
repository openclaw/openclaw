import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";

const idleLimitMs = 5 * 60_000;
const snapshotLeadMs = 2 * 60_000;
const nativeSampleTimeoutMs = 30_000;

async function diagnostic(bin: string, args: string[], timeoutMs = 15_000): Promise<string> {
  return new Promise((resolve) => {
    execFile(
      bin,
      args,
      {
        env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", DEVELOPER_DIR: process.env.DEVELOPER_DIR },
        timeout: timeoutMs,
        maxBuffer: 16 * 1024 * 1024,
      },
      (error, stdout, stderr) =>
        resolve([stdout, stderr, error?.message].filter(Boolean).join("\n")),
    );
  });
}

async function snapshot(file: string, heading: string, jobDeadlineMs: number): Promise<void> {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, heading, { flag: "wx", mode: 0o600 });
  const ps = await diagnostic("/bin/ps", ["-axww", "-o", "pid=,ppid=,state=,%cpu=,comm="]);
  const rows = ps.split("\n").flatMap((line) => {
    const match = /^\s*(\d+)\s+(\d+)\s+\S+\s+\S+\s+(.+)$/u.exec(line);
    return match?.[3]
      ? [{ pid: Number(match[1]), parent: Number(match[2]), name: path.basename(match[3]), line }]
      : [];
  });
  // Exit tests can launch another swiftpm-testing-helper. Sample the outer helper in this launch.
  const descendants = [process.pid];
  let helper: number | undefined;
  for (const parent of descendants) {
    for (const row of rows.filter((entry) => entry.parent === parent)) {
      descendants.push(row.pid);
      if (row.name === "swiftpm-testing-helper") {
        helper ??= row.pid;
      }
    }
  }
  fs.appendFileSync(file, "\nPID PPID STATE %CPU COMMAND (launcher tree and WebKit services)\n");
  for (const row of rows) {
    if (descendants.includes(row.pid) || row.name.startsWith("com.apple.WebKit.")) {
      fs.appendFileSync(file, row.line + "\n");
    }
  }
  if (helper === undefined) {
    fs.appendFileSync(file, "No live swiftpm-testing-helper in the launcher tree.\n");
    return;
  }
  const pid = String(helper);
  fs.appendFileSync(file, `\nNative thread stacks (PID ${pid})\n`);
  if (jobDeadlineMs - Date.now() < nativeSampleTimeoutMs) {
    fs.appendFileSync(
      file,
      await diagnostic("/usr/bin/sudo", [
        "-n",
        "/usr/sbin/spindump",
        pid,
        "1",
        "10",
        "-onlyTarget",
        "-noIPC",
        "-noSymbolicate",
        "-noBinary",
        "-noFile",
      ]),
    );
  }
  fs.appendFileSync(
    file,
    await diagnostic(
      "/usr/bin/sample",
      [pid, "2", "10", "-file", "/dev/stdout"],
      nativeSampleTimeoutMs,
    ),
  );
  fs.appendFileSync(file, `\nSwift concurrency tasks (PID ${pid})\n`);
  // The SwiftPM helper requires a task port to inspect its suspended Swift tasks.
  fs.appendFileSync(
    file,
    await diagnostic("/usr/bin/sudo", ["-n", "/usr/bin/swift-inspect", "dump-concurrency", pid]),
  );
}

type StreamRecord = {
  kind: string;
  payload: {
    kind: string;
    id?: string;
    testID?: string;
    instant?: { since1970: number };
    messages?: { text: string }[];
  };
};

export function watchSwiftTestStall(stream: string, runnerTemp: string): () => Promise<void> {
  const jobDeadlineMs = Number(process.env.MACOS_SWIFT_JOB_DEADLINE || Infinity) * 1000;
  const functions = new Set<string>();
  const outstanding = new Map<string, number>();
  let offset = 0;
  let idleSince = performance.now();
  let lastFinished: string | undefined;
  let capture: Promise<void> | undefined;

  function take(reason: string) {
    clearInterval(timer);
    const ids = Array.from(outstanding, ([id, cases]) =>
      cases ? `${id} (active cases: ${cases})` : id,
    );
    const file = path.join(
      runnerTemp,
      "openclaw-native-test-logs",
      `stall-${path.basename(path.dirname(stream))}.log`,
    );
    capture = snapshot(
      file,
      [
        new Date().toISOString() + " " + reason,
        "Last completed test or case: " + (lastFinished ?? "(none)"),
        "Outstanding Swift test IDs:",
        ...ids,
        "",
      ].join("\n"),
      jobDeadlineMs,
    ).catch((error: unknown) => console.error("[macos-native] Stall snapshot failed", error));
  }

  function observe({ kind, payload }: StreamRecord) {
    if (kind === "test" && payload.kind === "function" && payload.id) {
      functions.add(payload.id);
    }
    if (kind !== "event") {
      return;
    }
    const id = payload.testID;
    if (
      payload.kind === "issueRecorded" &&
      payload.messages?.some((message) =>
        /^Time limit was exceeded: 600(?:\.0+)? seconds$/u.test(message.text),
      )
    ) {
      take(`600-second deadline: ${id ?? "(unknown test)"}`);
    } else if (id && functions.has(id)) {
      if (payload.kind === "testStarted") {
        if (outstanding.size === 0) {
          idleSince = performance.now();
        }
        outstanding.set(id, 0);
      } else if (payload.kind === "testCaseStarted") {
        outstanding.set(id, (outstanding.get(id) ?? 0) + 1);
      } else if (
        payload.kind === "testCaseEnded" ||
        payload.kind === "testCaseCancelled" ||
        payload.kind === "testEnded"
      ) {
        // Nonparameterized functions have no separate testCaseEnded event.
        lastFinished = payload.instant
          ? `${new Date(payload.instant.since1970 * 1000).toISOString()} ${id}`
          : id;
        idleSince = performance.now();
        if (payload.kind === "testEnded") {
          outstanding.delete(id);
        } else {
          outstanding.set(id, (outstanding.get(id) ?? 1) - 1);
        }
      } else if (payload.kind === "testSkipped" || payload.kind === "testCancelled") {
        outstanding.delete(id);
      }
    }
  }

  function inspect() {
    if (capture) {
      return;
    }
    try {
      const size = fs.statSync(stream, { throwIfNoEntry: false })?.size ?? 0;
      if (size > offset) {
        const buffer = Buffer.allocUnsafe(size - offset);
        const fd = fs.openSync(stream, "r");
        let count: number;
        try {
          count = fs.readSync(fd, buffer, 0, buffer.length, offset);
        } finally {
          fs.closeSync(fd);
        }
        // A writer can still be appending a UTF-8 record. Consume only complete lines.
        const end = buffer.subarray(0, count).lastIndexOf(10) + 1;
        offset += end;
        for (const line of buffer.toString("utf8", 0, end).trimEnd().split("\n")) {
          if (line) {
            observe(JSON.parse(line) as StreamRecord);
            if (capture) {
              return;
            }
          }
        }
      }
      if (outstanding.size) {
        if (performance.now() - idleSince >= idleLimitMs) {
          take("No Swift test or case completed for five minutes");
        } else if (Date.now() >= jobDeadlineMs - snapshotLeadMs) {
          take("Within two minutes of the macOS Swift job timeout");
        }
      }
    } catch (error) {
      clearInterval(timer);
      console.error("[macos-native] Could not observe Swift test events", error);
    }
  }

  const timer = setInterval(inspect, 1000).unref();
  return async () => {
    clearInterval(timer);
    inspect();
    await capture;
  };
}
