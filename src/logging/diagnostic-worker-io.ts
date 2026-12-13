import fs from "node:fs/promises";
import type { DiagnosticMemoryUsage } from "../infra/diagnostic-process-types.js";
import { diagnosticWorkerScriptForLinuxThread } from "../infra/worker-diagnostic-script.js";

const PROC_TASKS = "/proc/self/task";

async function readWorkerIo(tid: string) {
  const task = `${PROC_TASKS}/${tid}`;
  try {
    const stat = await fs.readFile(`${task}/stat`, "utf8");
    const nameEnd = stat.lastIndexOf(")");
    const script = diagnosticWorkerScriptForLinuxThread(stat.slice(stat.indexOf("(") + 1, nameEnd));
    const startTime = stat.slice(nameEnd + 2).split(" ", 20)[19];
    if (!script || !startTime) {
      return undefined;
    }
    const io = await fs.readFile(`${task}/io`, "utf8");
    const sampledAt = performance.now();
    const counters = io.match(/^rchar: (\d+)\nwchar: (\d+)\nsyscr: (\d+)\nsyscw: (\d+)$/m);
    if (!counters) {
      return undefined;
    }
    return {
      tid,
      script,
      startTime,
      sampledAt,
      readBytes: Number(counters[1]),
      writtenBytes: Number(counters[2]),
      reads: Number(counters[3]),
      writes: Number(counters[4]),
    };
  } catch {
    return undefined;
  }
}

type WorkerIo = NonNullable<Awaited<ReturnType<typeof readWorkerIo>>>;

export function createWorkerIoSampler() {
  let previous = new Map<string, WorkerIo>();
  return async (): Promise<DiagnosticMemoryUsage["workerMatchedIo"]> => {
    const tids = await fs.readdir(PROC_TASKS).catch(() => []);
    const samples = await Promise.all(tids.map(readWorkerIo));
    const current = new Map<string, WorkerIo>();
    let hottest: DiagnosticMemoryUsage["workerMatchedIo"];
    for (const sample of samples) {
      if (!sample) {
        continue;
      }
      current.set(sample.tid, sample);
      const baseline = previous.get(sample.tid);
      if (
        !baseline ||
        baseline.script !== sample.script ||
        baseline.startTime !== sample.startTime ||
        baseline.sampledAt >= sample.sampledAt
      ) {
        continue;
      }
      const reads = sample.reads - baseline.reads;
      const writes = sample.writes - baseline.writes;
      const pairs = Math.min(reads, writes);
      if (
        pairs <= 0 ||
        pairs < 0.9 * Math.max(reads, writes) ||
        Math.abs((sample.readBytes - baseline.readBytes) / reads - 8) > 0.8 ||
        Math.abs((sample.writtenBytes - baseline.writtenBytes) / writes - 8) > 0.8
      ) {
        continue;
      }
      const pairsPerSecond = (pairs * 1000) / (sample.sampledAt - baseline.sampledAt);
      if (!hottest || pairsPerSecond > hottest.pairsPerSecond) {
        hottest = { script: sample.script, pairsPerSecond };
      }
    }
    previous = current;
    return hottest;
  };
}
