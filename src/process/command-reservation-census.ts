import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { extractErrorCode } from "@openclaw/normalization-core/error-coercion";
import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import { isPidDefinitelyDead } from "../shared/pid-alive.js";

const BORN_AFTER_RESERVATION_MS = 15_000;
const CLOCK_SLACK_MS = 2_000;
const LINUX_CLOCK_TICKS_PER_SECOND = 100;

type ProcessBirth = { pid: number; ppid?: number; bornAtMs?: number; zombie: boolean };

function readLinuxProcessBirths(): ProcessBirth[] {
  const bootSeconds = Number(/^btime (\d+)$/m.exec(readFileSync("/proc/stat", "utf8"))?.[1]);
  if (!Number.isFinite(bootSeconds)) {
    throw new Error("Linux boot time is unavailable");
  }
  const uid = process.getuid?.();
  const births: ProcessBirth[] = [];
  for (const name of readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) {
      continue;
    }
    try {
      const uids = /^Uid:\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)/m.exec(
        readFileSync(`/proc/${name}/status`, "utf8"),
      );
      if (uids?.slice(1).some((id) => Number(id) === uid) !== true) {
        continue;
      }
      const stat = readFileSync(`/proc/${name}/stat`, "utf8");
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      births.push({
        pid: Number(name),
        ppid: Number(fields[1]),
        bornAtMs: bootSeconds * 1_000 + (Number(fields[19]) * 1_000) / LINUX_CLOCK_TICKS_PER_SECOND,
        zombie: fields[0] === "Z",
      });
    } catch (error) {
      if (!["ENOENT", "ESRCH"].includes(extractErrorCode(error) ?? "")) {
        throw error;
      }
    }
  }
  return births;
}

function parseDarwinProcessBirths(stdout: string): ProcessBirth[] {
  const uid = process.getuid?.();
  return stdout.split("\n").flatMap((line) => {
    const row = /^\s*(\d+)\s+(\d+)\s+(-?\d+)\s+(\S+)\s+(.+?)\s*$/.exec(line);
    if (!row) {
      if (line.trim()) {
        throw new Error("Darwin process census is unreadable");
      }
      return [];
    }
    if (Number(row[3]) >>> 0 !== uid) {
      return [];
    }
    const bornAtMs = Date.parse(`${row[5]} UTC`);
    return [
      {
        pid: Number(row[1]),
        ppid: Number(row[2]),
        bornAtMs: Number.isNaN(bornAtMs) ? undefined : bornAtMs,
        zombie: row[4]!.startsWith("Z"),
      },
    ];
  });
}

function readDarwinProcessBirths(): ProcessBirth[] {
  const census = spawnSync("/bin/ps", ["-A", "-o", "pid=,ppid=,uid=,stat=,lstart="], {
    encoding: "utf8",
    env: { ...process.env, LC_ALL: "C", TZ: "UTC" },
    timeout: resolveTimeoutMs("process.command-reservation-census.darwin-process-births", 5_000),
    maxBuffer: 16 * 1024 * 1024,
  });
  if (census.error || census.status !== 0) {
    throw new Error("Darwin process census is unavailable");
  }
  return parseDarwinProcessBirths(census.stdout).filter(({ pid }) => pid !== census.pid);
}

export function findCommandReservationCandidates(reservedAtMs: number): number[] {
  const births =
    process.platform === "linux"
      ? readLinuxProcessBirths()
      : process.platform === "darwin"
        ? readDarwinProcessBirths()
        : undefined;
  if (!births) {
    throw new Error(`Command reservation census is unavailable on ${process.platform}.`);
  }
  const byPid = new Map(births.map((birth) => [birth.pid, birth]));
  const ancestry = (pid: number) => {
    const chain = new Set<number>();
    for (let next: number | undefined = pid; next && !chain.has(next);) {
      chain.add(next);
      next = byPid.get(next)?.ppid;
    }
    return chain;
  };
  const inspector = ancestry(process.pid);
  return births
    .filter(
      ({ pid, bornAtMs, zombie }) =>
        !(zombie && isPidDefinitelyDead(pid)) &&
        !inspector.has(pid) &&
        (process.pid === 1 || !ancestry(pid).has(process.pid)) &&
        (bornAtMs === undefined ||
          (bornAtMs >= reservedAtMs - CLOCK_SLACK_MS &&
            bornAtMs <= reservedAtMs + BORN_AFTER_RESERVATION_MS)),
    )
    .map(({ pid }) => pid);
}
