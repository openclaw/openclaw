import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import { once } from "node:events";
import fs from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Worker } from "node:worker_threads";
const root = process.argv[2];
assert.match(root ?? "", /^\/tmp\/session-stop-[a-zA-Z0-9]+$/);
assert.equal(await fs.realpath(root), root);
const directory = path.join(root, "observations");
await fs.mkdir(directory);
process.env.OPENCLAW_BENCH_STOP_OBSERVATIONS = directory;
process.env.OPENCLAW_BENCH_STOP_CPU_PROFILE = "1";
await import(
  new URL("../../scripts/lib/gateway-bench-stop-observer.mts?owner=first", import.meta.url).href
);
const worker = new Worker(
  `
 const { Worker, parentPort, threadId } = require("node:worker_threads");
 const child = new Worker('const { parentPort, threadId } = require("node:worker_threads"); parentPort.postMessage(threadId); parentPort.on("message", x => { if(x==="stop") parentPort.close(); else {const end=Date.now()+120; while(Date.now()<end) Math.sqrt(Math.random()); parentPort.postMessage("done");} });', {eval:true,execArgv:[]});
 child.once("message", inner => { parentPort.postMessage({outer:threadId,inner}); });
 parentPort.on("message", x => { if(x==="stop"){ child.once("exit", code => {parentPort.postMessage({innerExit:code});parentPort.close();});child.postMessage(x); } else { child.once("message", value => parentPort.postMessage(value));child.postMessage(x); } });
`,
  { eval: true, execArgv: [] },
);
const result = { node: process.version, directory, complete: false };
async function command(action, sequence) {
  await fs.writeFile(
    path.join(directory, `${process.pid}.profile-request.json.tmp`),
    JSON.stringify({ action, sequence }),
  );
  await fs.rename(
    path.join(directory, `${process.pid}.profile-request.json.tmp`),
    path.join(directory, `${process.pid}.profile-request.json`),
  );
  for (let i = 0; i < 100; i++) {
    try {
      const r = JSON.parse(
        await fs.readFile(path.join(directory, `${process.pid}.profile-reply.json`), "utf8"),
      );
      if (r.sequence === sequence) {
        return r;
      }
    } catch (e) {
      if (e.code !== "ENOENT") {
        throw e;
      }
    }
    await delay(20);
  }
  throw new Error("profile reply missing");
}
try {
  result.ids = (await once(worker, "message"))[0];
  await import(
    new URL("../../scripts/lib/gateway-bench-stop-observer.mts?owner=second", import.meta.url).href
  );
  const sequence = randomUUID();
  channel("openclaw.agent-database.reservation").publish({ operation: "fixture", queueWaitMs: 1 });
  channel("openclaw.worker.task").publish({ operation: "fixture", queueMs: 1 });
  const checkpointPath = path.join(directory, `${process.pid}.snapshot-request.json`);
  await fs.writeFile(checkpointPath + ".tmp", JSON.stringify({ sequence }));
  await fs.rename(checkpointPath + ".tmp", checkpointPath);
  let checkpoint;
  for (let attempt = 0; attempt < 100; attempt++) {
    try {
      const reply = JSON.parse(
        await fs.readFile(path.join(directory, `${process.pid}.snapshot-reply.json`), "utf8"),
      );
      if (reply.sequence === sequence) {
        checkpoint = reply.observations;
        break;
      }
    } catch (error) {
      if (error.code !== "ENOENT") {
        throw error;
      }
    }
    await delay(20);
  }
  assert(checkpoint);
  assert.equal(checkpoint.pid, process.pid);
  assert.equal(checkpoint.threadId, 0);
  assert.equal(checkpoint.dropped, 0);
  assert.equal(checkpoint.invalid, 0);
  assert(checkpoint.events.some((event) => event.channel === "openclaw.worker.task"));
  assert(
    checkpoint.events.some((event) => event.channel === "openclaw.agent-database.reservation"),
  );
  assert(checkpoint.resources.length > 1);
  result.liveCheckpoint = true;
  result.started = await command("start", 1);
  assert.equal(result.started.ok, true);
  const done = once(worker, "message");
  worker.postMessage("work", []);
  assert.equal((await done)[0], "done");
  result.stopped = await command("stop", 2);
  assert.equal(result.stopped.ok, true);
  assert(result.stopped.capture.complete);
  const threads = new Set(result.stopped.capture.workers.map((w) => w.threadId));
  assert(
    threads.has(result.ids.outer) && threads.has(result.ids.inner),
    "nested worker coverage incomplete",
  );

  for (const profile of [result.stopped.capture.main, ...result.stopped.capture.workers]) {
    const file = path.join(directory, profile.file);
    assert.equal(path.dirname(file), directory);
    const bytes = await fs.readFile(file);
    assert.equal(createHash("sha256").update(bytes).digest("hex"), profile.sha256);
    const parsed = JSON.parse(bytes.toString("utf8"));
    assert(parsed.nodes.length > 0 && Array.isArray(parsed.samples));
    if (profile.threadId === result.ids.inner) {
      assert(parsed.samples.length > 0);
    }
  }
  const rejected = await command("start", 3);
  assert.equal(rejected.ok, false);
  result.duplicateCaptureRejected = true;
  result.complete = true;
} catch (error) {
  result.error = error.message;
} finally {
  const childExit = once(worker, "message");
  const exit = once(worker, "exit");
  worker.postMessage("stop", []);
  assert.equal((await childExit)[0].innerExit, 0);
  assert.equal((await exit)[0], 0);
  result.joined = true;
  console.log(JSON.stringify(result));
  process.exitCode = result.complete ? 0 : 1;
}
