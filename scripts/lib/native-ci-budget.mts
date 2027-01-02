import { execFileSync } from "node:child_process";
import { performance } from "node:perf_hooks";

export class NativeCiBudget {
  readonly workEnd: number;
  readonly cleanupEnd: number;
  readonly started: string;

  constructor(started: string) {
    this.started = started;
    const start = Number(started);
    if (!Number.isFinite(start) || start <= 0 || !/^[+\d.eE-]+$/u.test(started.trim())) {
      throw new Error("Missing native job monotonic start");
    }
    const before = performance.now();
    const uptime = Number(
      execFileSync(
        "ruby",
        ["--disable=gems", "-e", "puts Process.clock_gettime(Process::CLOCK_UPTIME_RAW)"],
        {
          encoding: "utf8",
          env: { PATH: process.env.PATH },
          timeout: 5_000,
          maxBuffer: 1024,
        },
      ),
    );
    const elapsed = uptime - start;
    if (!Number.isFinite(elapsed) || elapsed < 0 || elapsed >= 27 * 60) {
      throw new Error("Invalid or exhausted native job clock");
    }
    this.workEnd = before + (27 * 60 - elapsed) * 1000;
    this.cleanupEnd = this.workEnd + 3 * 60_000;
  }

  timeout(ceiling: number, cleanup = false): number {
    const remaining = (cleanup ? this.cleanupEnd : this.workEnd) - performance.now();
    if (remaining < 1) {
      throw new Error(`Native ${cleanup ? "cleanup" : "work"} budget exhausted`);
    }
    return Math.floor(Math.min(ceiling, remaining));
  }
}
