import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { Session } from "node:inspector/promises";
import path from "node:path";
import { coerceErrorMessage } from "./error-format.mts";
import { GatewayBenchWorkerProfiler } from "./gateway-bench-worker-profile.ts";

export function createStopCpuProfileObserver(directory: string) {
  const inspector = new Session();
  const workers = new GatewayBenchWorkerProfiler(inspector);
  const profilePath = path.join(directory, `${process.pid}.cpu`);
  const requestPath = path.join(directory, `${process.pid}.profile-request.json`);
  const replyPath = path.join(directory, `${process.pid}.profile-reply.json`);
  let active = false;
  let busy = false;
  let sequence = 0;
  let begin = 0;
  const now = () => Number(process.hrtime.bigint() / 1_000n);
  const writeProfile = (name: string, value: unknown) => {
    const profile: unknown = typeof value === "string" ? JSON.parse(value) : value;
    assert(profile && typeof profile === "object", "Missing CPU profile");
    const record = profile as Record<string, unknown>;
    assert(Array.isArray(record.nodes) && record.nodes.length > 0, "Empty CPU profile nodes");
    assert(Array.isArray(record.samples), "Missing CPU samples");
    const bytes = JSON.stringify(profile);
    writeFileSync(path.join(directory, name), bytes, { flag: "wx", mode: 0o600 });
    return {
      file: name,
      bytes: Buffer.byteLength(bytes),
      sha256: createHash("sha256").update(bytes).digest("hex"),
      nodes: record.nodes.length,
      samples: record.samples.length,
    };
  };
  const readWorkerRecords = (failures: unknown[], cleanup = false): unknown[] => {
    try {
      const manifest: unknown = JSON.parse(readFileSync(`${profilePath}.workers.json`, "utf8"));
      assert(
        manifest &&
          typeof manifest === "object" &&
          "workers" in manifest &&
          Array.isArray(manifest.workers),
        "Worker CPU manifest missing",
      );
      const recordings: unknown[] = manifest.workers;
      for (const row of recordings) {
        if (!row || typeof row !== "object") {
          failures.push(new Error("Worker CPU record missing"));
          continue;
        }
        if (cleanup && !("samplingStartedAt" in row)) {
          continue;
        }
        if (
          !("completed" in row) ||
          row.completed !== true ||
          ("error" in row && row.error !== undefined)
        ) {
          const id =
            "threadId" in row &&
            typeof row.threadId === "number" &&
            Number.isSafeInteger(row.threadId)
              ? `thread ${row.threadId}`
              : "inspectorWorkerId" in row && typeof row.inspectorWorkerId === "string"
                ? `inspector ${row.inspectorWorkerId}`
                : "identity unavailable";
          failures.push(
            new Error(
              `Worker CPU profile (${id}): ${"error" in row && typeof row.error === "string" ? row.error : "incomplete"}`,
            ),
          );
        }
      }
      return recordings;
    } catch (error) {
      failures.push(error);
      return [];
    }
  };
  const stop = async () => {
    assert(active, "CPU profile has not started");
    active = false;

    let main: ReturnType<typeof writeProfile> | undefined;
    let recordings: unknown[] = [];
    try {
      const results = await Promise.allSettled([
        inspector.post("Profiler.stop"),
        workers.stop("cpu"),
      ]);
      const failures = results.flatMap((result) =>
        result.status === "rejected" ? [result.reason] : [],
      );
      if (results[0].status === "fulfilled") {
        try {
          main = writeProfile(`${process.pid}.main.cpuprofile`, results[0].value.profile);
        } catch (error) {
          failures.push(error);
        }
      }
      if (results[1].status === "fulfilled") {
        recordings = readWorkerRecords(failures);
      }
      if (failures.length) {
        throw new AggregateError(failures, "CPU profile stop failed", { cause: failures[0] });
      }
      assert(main, "Main CPU profile missing");
    } finally {
      inspector.disconnect();
    }
    const workerProfiles = recordings.map((recording: unknown) => {
      assert(recording && typeof recording === "object", "Worker CPU record missing");
      const row = recording as Record<string, unknown>;
      assert(
        row.completed === true && row.error === undefined && Number.isSafeInteger(row.threadId),
        "Worker CPU profile incomplete",
      );
      assert(
        typeof row.profilePath === "string" && path.dirname(row.profilePath) === directory,
        "Worker CPU artifact escaped its owner",
      );
      const bytes = readFileSync(row.profilePath);
      const parsed: unknown = JSON.parse(bytes.toString("utf8"));
      assert(
        parsed &&
          typeof parsed === "object" &&
          "nodes" in parsed &&
          Array.isArray(parsed.nodes) &&
          parsed.nodes.length > 0 &&
          "samples" in parsed &&
          Array.isArray(parsed.samples),
        "Invalid worker CPU profile",
      );
      return {
        threadId: row.threadId,
        file: path.basename(row.profilePath),
        sha256: createHash("sha256").update(bytes).digest("hex"),
        bytes: bytes.length,
        nodes: parsed.nodes.length,
        samples: parsed.samples.length,
      };
    });
    assert(
      new Set(workerProfiles.map((worker) => worker.threadId)).size === workerProfiles.length,
      "Duplicate worker profile identity",
    );
    assert(workerProfiles.length > 0, "No worker CPU profiles were observed");
    const complete = true;
    const result = { pid: process.pid, begin, end: now(), main, workers: workerProfiles, complete };
    writeFileSync(path.join(directory, `${process.pid}.profiles.json`), JSON.stringify(result), {
      flag: "wx",
      mode: 0o600,
    });
    return result;
  };
  return {
    async poll() {
      if (busy || !existsSync(requestPath)) {
        return;
      }
      busy = true;
      try {
        const request: unknown = JSON.parse(readFileSync(requestPath, "utf8"));
        assert(request && typeof request === "object", "Invalid profile request");
        const value = request as Record<string, unknown>;
        assert(
          Number.isSafeInteger(value.sequence) && (value.sequence as number) > 0,
          "Invalid profile sequence",
        );
        if ((value.sequence as number) <= sequence) {
          return;
        }
        sequence = value.sequence as number;
        let reply: Record<string, unknown>;
        try {
          assert(sequence === 1 || sequence === 2, "Only one profile capture is permitted");
          if (value.action === "start" && sequence === 1) {
            assert(!active, "CPU profile already started");
            inspector.connect();
            try {
              await inspector.post("Profiler.enable");
              await inspector.post("Profiler.setSamplingInterval", { interval: 1000 });
              await inspector.post("Profiler.start");
              begin = now();
              active = true;
              await workers.start("cpu", profilePath, {}, "require-observed");
            } catch (error) {
              const cleanup = await Promise.allSettled([
                ...(active ? [inspector.post("Profiler.stop")] : []),
                workers.stop("cpu"),
              ]);
              active = false;
              inspector.disconnect();
              const failures = cleanup.flatMap((result) =>
                result.status === "rejected" ? [result.reason] : [],
              );
              if (
                cleanup.at(-1)?.status === "fulfilled" &&
                existsSync(`${profilePath}.workers.json`)
              ) {
                // Failed starts are in the original error; only started workers
                // could have produced an additional error while stopping.
                readWorkerRecords(failures, true);
              }
              if (failures.length) {
                throw new AggregateError(
                  [error, ...failures],
                  "CPU profile start and cleanup failed",
                  { cause: error },
                );
              }
              throw error;
            }
            reply = { ok: true, inspectorWorkers: true };
          } else {
            assert(value.action === "stop" && sequence === 2, "Invalid profile action");
            reply = { ok: true, capture: await stop() };
          }
        } catch (error) {
          reply = {
            ok: false,
            error:
              error instanceof AggregateError
                ? error.errors.map(coerceErrorMessage).join("; ")
                : coerceErrorMessage(error),
          };
        }
        const temporary = replyPath + ".tmp";
        writeFileSync(temporary, JSON.stringify({ ...reply, pid: process.pid, sequence }), {
          mode: 0o600,
        });
        renameSync(temporary, replyPath);
      } catch {
        process.stderr.write("Stop CPU profile request failed\n");
      } finally {
        busy = false;
      }
    },
  };
}
