import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "acorn";

const phases = new Set([
  "createConsistentStateSnapshotPlan",
  "createBackupSqliteSnapshotPlan",
  "writeArchiveStreamToFile",
  "gzipInParallel",
  "listBackupArchiveEntries",
  "extractDatabaseArtifacts",
  "prepareDatabaseArtifacts",
  "verifyPostgresSnapshots",
  "verifySqliteSnapshots",
  "verifyMatchedPostgresBackup",
  "assertSqliteIntegrity",
]);

async function measureSnapshot(sourcePath, mode) {
  if (!sourcePath || process.platform !== "linux" || !["warm", "cold", "pressure"].includes(mode)) {
    throw new Error("Use snapshot <synthetic-SQLite-file> <warm|cold|pressure> on Linux.");
  }
  const { installDatabaseProcessRole } =
    await import("../../src/infra/database-engine/admission-scope.ts");
  installDatabaseProcessRole("cli-oneshot");
  const { createVerifiedSqliteSnapshot } = await import("../../src/infra/sqlite-snapshot.ts");
  const { listDirectoryTreeStrictSync } = await import("../../src/infra/directory-walk.ts");
  const { evictLinuxFilePageCache } = await import("../lib/linux-page-cache.ts");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "backup-snapshot-"));
  const load = os.loadavg();
  const ioStart = readIo("/proc/self/io");
  const started = performance.now();
  const cpuStart = process.cpuUsage();
  const measurements = [];
  const helpers = [];
  const readers = [];
  let stop;
  let start;
  try {
    const receipt = await createVerifiedSqliteSnapshot({
      sourcePath,
      targetPath: path.join(dir, "output.sqlite"),
      sourceIndex: {
        table: "transcript_event_identities",
        name: "idx_agent_transcript_event_identity_sequence",
        columns: ["session_id", "seq"],
      },
      validate(db) {
        readers.push({
          cacheKiB: -Number(db.prepare("PRAGMA cache_size").get()?.cache_size),
          mmapBytes: db.prepare("PRAGMA mmap_size").get()?.mmap_size,
        });
      },
      onStage(stage, phase, bytes) {
        if (stage !== "source-integrity" && stage !== "published-integrity") {
          return;
        }
        if (phase === "start") {
          if (mode !== "warm") {
            const files = listDirectoryTreeStrictSync(dir)
              .filter(
                ({ dirent, relativePath }) =>
                  dirent.isFile() &&
                  (stage === "published-integrity") ===
                    path.dirname(relativePath).startsWith(".sqlite-publish-"),
              )
              .map(({ relativePath }) => path.join(dir, relativePath))
              .filter((file) => fs.statSync(file).size === bytes);
            if (files.length !== 1) {
              throw new Error("Expected one private staged SQLite image.");
            }
            evictLinuxFilePageCache(files[0]);
            if (mode === "pressure") {
              const child = spawn(
                "python3",
                [
                  "-c",
                  `
import os, select, sys
requests = 0
with open(sys.argv[1], "rb") as db:
    while not select.select([sys.stdin], [], [], 0.2)[0]:
        os.posix_fadvise(db.fileno(), 0, 0, os.POSIX_FADV_DONTNEED)
        requests += 1
if not requests:
    sys.exit("Pressure check ended before the first repeated eviction request.")
`,
                  files[0],
                ],
                { stdio: ["pipe", "ignore", "inherit"] },
              );
              helpers.push(once(child, "exit").catch(() => [null]));
              stop = () => child.stdin.end();
            }
          }
          start = { io: readIo(), cpu: process.cpuUsage(), time: performance.now() };
          return;
        }
        const wallMs = performance.now() - start.time;
        const cpu = process.cpuUsage(start.cpu);
        const io = readIo();
        const before = start.io;
        stop?.();
        stop = undefined;
        measurements.push({
          stage,
          bytes,
          wallMs,
          cpuMs: (cpu.user + cpu.system) / 1000,
          readCalls: before && io ? io.syscr - before.syscr - 1 : null,
          logicalReadBytes: before && io ? io.rchar - before.rchar - before.bytes : null,
          diskReadBytes: before && io ? io.read_bytes - before.read_bytes : null,
          diskWriteBytes: before && io ? io.write_bytes - before.write_bytes : null,
        });
      },
    });
    const cpu = process.cpuUsage(cpuStart);
    const wallMs = performance.now() - started;
    const ioEnd = readIo("/proc/self/io");
    if (measurements.length !== 2 || readers.length !== 2 || !receipt.sha256) {
      throw new Error("Incomplete snapshot measurement.");
    }
    if ((await Promise.all(helpers)).some(([code]) => code !== 0)) {
      throw new Error("Page eviction failed.");
    }
    console.log(
      JSON.stringify({
        mode,
        load,
        wallMs,
        cpuMs: (cpu.user + cpu.system) / 1000,
        readers,
        measurements,
        diskReadBytes: ioStart && ioEnd ? ioEnd.read_bytes - ioStart.read_bytes : null,
        writeBytes: ioStart && ioEnd ? ioEnd.write_bytes - ioStart.write_bytes : null,
        cancelledWriteBytes:
          Number.isSafeInteger(ioStart?.cancelled_write_bytes) &&
          Number.isSafeInteger(ioEnd?.cancelled_write_bytes)
            ? ioEnd.cancelled_write_bytes - ioStart.cancelled_write_bytes
            : null,
        sha256: receipt.sha256,
        peakRssBytes: process.resourceUsage().maxRSS * 1024,
      }),
    );
  } finally {
    stop?.();
    await Promise.all(helpers);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function readIo(file = "/proc/thread-self/io") {
  const buffer = Buffer.alloc(1024);
  try {
    const fd = fs.openSync(file, "r");
    let bytes;
    try {
      bytes = fs.readSync(fd, buffer);
    } finally {
      fs.closeSync(fd);
    }
    const counters = Object.fromEntries(
      buffer
        .toString("ascii", 0, bytes)
        .trim()
        .split("\n")
        .map((line) => {
          const [key, value] = line.split(": ");
          return [key, Number(value)];
        }),
    );
    if (
      ["syscr", "rchar", "read_bytes", "write_bytes"].every(
        (key) => Number.isSafeInteger(counters[key]) && counters[key] >= 0,
      )
    ) {
      return { ...counters, bytes };
    }
  } catch {}
  return undefined;
}

const invoked = process.argv[1] === fileURLToPath(import.meta.url);
if (invoked && process.argv[2] === "snapshot") {
  await measureSnapshot(process.argv[3], process.argv[4]);
} else if (invoked) {
  if (process.argv[2] !== "instrument" || !process.argv[3]) {
    throw new Error("Usage: backup-verify-measure.mjs instrument <disposable-dist-directory>");
  }
  for (const name of fs.readdirSync(process.argv[3])) {
    if (!/\.(?:mjs|js)$/u.test(name)) {
      continue;
    }
    const file = path.join(process.argv[3], name);
    const source = fs.readFileSync(file, "utf8");
    if (![...phases].some((phase) => source.includes(`${phase}(`))) {
      continue;
    }
    if (source.includes("globalThis.backupMeasure")) {
      throw new Error(`Build already instrumented: ${file}`);
    }
    const edits = [];
    let measuredPhases = 0;
    const visit = (node) => {
      if (!node || typeof node !== "object") {
        return;
      }
      if (node.type === "FunctionDeclaration" && phases.has(node.id.name)) {
        measuredPhases += 1;
        const archive = ["listBackupArchiveEntries", "extractDatabaseArtifacts"].includes(
          node.id.name,
        );
        const archiveParameter = archive ? node.params[0] : undefined;
        if (archiveParameter && archiveParameter.type !== "Identifier") {
          throw new Error(`Unsupported archive parameter: ${node.id.name}`);
        }
        if (node.id.name === "gzipInParallel") {
          const parameter = node.params[1];
          if (parameter?.type !== "AssignmentPattern" || parameter.left.type !== "Identifier") {
            throw new Error("Unsupported gzip concurrency parameter.");
          }
          const concurrency = parameter.left.name;
          edits.push([
            node.body.start + 1,
            `${concurrency} = globalThis.backupMeasureGzipConcurrency ?? ${concurrency};`,
          ]);
        }
        edits.push([
          node.body.start + 1,
          `const __measurement = globalThis.backupMeasure?.(${JSON.stringify(node.id.name)}${archiveParameter ? `, ${archiveParameter.name}` : ""}); try {`,
        ]);
        edits.push([node.body.end - 1, "} finally { __measurement?.(); }"]);
      }
      for (const value of Object.values(node)) {
        if (Array.isArray(value)) {
          value.forEach(visit);
        } else if (value && typeof value === "object") {
          visit(value);
        }
      }
    };
    visit(parse(source, { ecmaVersion: "latest", sourceType: "module" }));
    if (!edits.length) {
      continue;
    }
    let output = source;
    for (const [offset, text] of edits.toSorted((a, b) => b[0] - a[0])) {
      output = output.slice(0, offset) + text + output.slice(offset);
    }
    fs.writeFileSync(file, output);
    console.log(`${name}: ${measuredPhases} phase boundaries`);
  }
} else if (process.env.BACKUP_MEASUREMENT) {
  const width = process.env.BACKUP_MEASURE_GZIP_CONCURRENCY;
  if (width !== undefined) {
    const concurrency = Number(width);
    if (!Number.isInteger(concurrency) || concurrency < 1) {
      throw new Error("BACKUP_MEASURE_GZIP_CONCURRENCY must be a positive integer.");
    }
    globalThis.backupMeasureGzipConcurrency = concurrency;
  }
  const disk = () =>
    process.env.BACKUP_MEASURE_RUSAGE
      ? JSON.parse(
          execFileSync(process.env.BACKUP_MEASURE_RUSAGE, [String(process.pid)], {
            encoding: "utf8",
          }).trim(),
        )
      : undefined;
  globalThis.backupMeasure = (phase, archivePath) => {
    const started = performance.now();
    const load = os.loadavg();
    const cpu = process.cpuUsage();
    const read = disk();
    return () => {
      const elapsed = process.cpuUsage(cpu);
      const currentRead = disk();
      fs.appendFileSync(
        process.env.BACKUP_MEASUREMENT,
        `${JSON.stringify({
          phase,
          load,
          wallMs: performance.now() - started,
          userMs: elapsed.user / 1000,
          systemMs: elapsed.system / 1000,
          peakRssBytes: process.resourceUsage().maxRSS * 1024,
          ...(width === undefined ? {} : { gzipConcurrency: Number(width) }),
          ...(archivePath ? { archiveReadBytes: fs.statSync(archivePath).size } : {}),
          ...(read === undefined
            ? {}
            : {
                diskReadBytes: currentRead.diskReadBytes - read.diskReadBytes,
                childUserMs: currentRead.childUserMs - read.childUserMs,
                childSystemMs: currentRead.childSystemMs - read.childSystemMs,
              }),
        })}\n`,
      );
    };
  };
  process.once("exit", globalThis.backupMeasure("CLI total"));
}
