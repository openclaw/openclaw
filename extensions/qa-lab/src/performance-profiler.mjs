import { createReadStream, createWriteStream } from "node:fs";
import fs from "node:fs/promises";
import inspector from "node:inspector";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { writeHeapSnapshot } from "node:v8";
import { constants, createBrotliCompress } from "node:zlib";

const directory = process.env.OPENCLAW_QA_PERFORMANCE_PROFILE_DIR;
if (!directory) {
  throw new Error("QA performance profiler requires an isolated output directory");
}
const args = new Set(process.argv.slice(1));
const gateway = args.has("gateway") && args.has("run");
const selected = gateway || (args.has("agent") && args.has("--local"));
if (selected) {
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  const session = new inspector.Session();
  session.connect();
  const post = promisify(session.post.bind(session));
  const started = (async () => {
    await post("Profiler.enable");
    await post("Profiler.start");
  })();
  let pending;
  function finish() {
    pending ??= (async () => {
      await started;
      const { profile } = await post("Profiler.stop");
      await fs.writeFile(
        path.join(directory, `cpu-${process.pid}.cpuprofile`),
        JSON.stringify(profile),
        { mode: 0o600 },
      );
      const snapshot = writeHeapSnapshot(
        path.join(directory, `heap-${process.pid}.heapsnapshot.partial`),
      );
      const compressed = path.join(directory, `heap-${process.pid}.heapsnapshot.br`);
      await pipeline(
        createReadStream(snapshot),
        createBrotliCompress({ params: { [constants.BROTLI_PARAM_QUALITY]: 6 } }),
        createWriteStream(compressed + ".partial", { mode: 0o600 }),
      );
      await fs.rename(compressed + ".partial", compressed);
      await fs.rm(snapshot);
      session.disconnect();
      await fs.writeFile(
        path.join(directory, `complete-${process.pid}.json`),
        JSON.stringify({ pid: process.pid, cpu: true, heap: true, heapCompression: "brotli" }),
        { mode: 0o600 },
      );
    })();
    return pending;
  }
  if (!gateway) {
    process.once("beforeExit", () => {
      void finish();
    });
  }
  process.on("SIGUSR1", () => {
    void finish();
  });
}
