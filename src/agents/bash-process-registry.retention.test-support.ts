import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { createProcessSupervisor } from "../process/supervisor/supervisor.js";
import type { SpawnInput } from "../process/supervisor/types.js";
import { adoptExecSurvivors } from "./bash-process-adopted.js";
import { stopSessionExecProcesses } from "./bash-process-control.js";
import {
  addSession,
  appendOutput,
  deleteSession,
  getFinishedSession,
  getSession,
  markExited,
  listExecSessionsForCancellation,
  prepareSessionPoll,
} from "./bash-process-registry.js";
import { createProcessSessionFixture } from "./bash-process-registry.test-helpers.js";
import { chunkString } from "./bash-tools.shared.js";

const MIB = 1024 * 1024;

function retain(index: number) {
  const session = createProcessSessionFixture({
    id: `retention-${index}`,
    maxOutputChars: 1_000,
    backgrounded: true,
  });
  addSession(session);
  const donor = Buffer.alloc(2 * MIB, 0x41 + index).toString("utf8");
  switch (index % 4) {
    case 0:
    case 1:
      // Exec splits one decoded callback into chunks before appending it.
      for (const chunk of chunkString(donor)) {
        appendOutput(session, "stdout", chunk);
      }
      break;
    case 2:
      // Even a value below the cap may borrow a much larger parent's storage.
      appendOutput(session, "stderr", donor.slice(64, 964));
      break;
    case 3:
      appendOutput(session, "stdout", donor);
      prepareSessionPoll(session, {});
      break;
  }
  if (index % 2 === 1) {
    markExited(session, 0, null, "completed");
  }
}

assert.equal(typeof global.gc, "function", "retention probe requires --expose-gc");
const gc = global.gc!;
const warm = createProcessSessionFixture({ id: "warm" });
appendOutput(warm, "stdout", "warm");
gc();
gc();
const before = process.memoryUsage();
for (let index = 0; index < 8; index++) {
  retain(index);
}
gc();
gc();
const after = process.memoryUsage();
const heapBytes = after.heapUsed - before.heapUsed;
const externalBytes = after.external - before.external;
console.log(JSON.stringify({ heapBytes, externalBytes, donorBytes: 16 * MIB }));
assert.ok(heapBytes < 2 * MIB, `bounded process output retained ${heapBytes} heap bytes`);
assert.ok(
  externalBytes < 2 * MIB,
  `bounded process output retained ${externalBytes} external bytes`,
);

// Assertions run after GC measurements so they cannot flatten the retained strings.
for (let index = 0; index < 8; index++) {
  const id = `retention-${index}`;
  const session = getSession(id) ?? getFinishedSession(id);
  assert.ok(session);
  assert.equal(
    session.aggregated,
    String.fromCharCode(0x41 + index).repeat(index % 4 === 2 ? 900 : 1_000),
  );
  assert.equal(session.totalOutputChars, index % 4 === 2 ? 900 : 2 * MIB);
  if (index % 4 === 3) {
    assert.equal(session.pendingPollDelivery?.output, session.aggregated);
  } else {
    assert.equal(prepareSessionPoll(session, undefined).output, session.aggregated);
  }
  markExited(session, 0, null, "completed");
  deleteSession(id);
}
const unicode = createProcessSessionFixture({ id: "unicode", maxOutputChars: 4 });
appendOutput(unicode, "stdout", "x🦞\ud800z");
assert.equal(unicode.aggregated, "🦞\ud800z");
assert.equal(prepareSessionPoll(unicode, undefined).output, "🦞\ud800z");

const sparse = createProcessSessionFixture({ id: "sparse", maxOutputChars: 4_000 });
addSession(sparse);
const churn = "x".repeat(Buffer.poolSize / 2 - 8);
const references = Array.from({ length: 32 }, () => {
  // Separate callbacks with unrelated allocation, as happens for sparse process output.
  for (let index = 0; index < 3; index++) {
    Buffer.from(churn);
  }
  const beforeMarker = Buffer.from("marker");
  appendOutput(sparse, "stdout", "🦞\ud800log\n");
  const afterMarker = Buffer.from("marker");
  return [new WeakRef(beforeMarker.buffer), new WeakRef(afterMarker.buffer)];
}).flat();
for (let index = 0; index < 3; index++) {
  Buffer.from(churn);
}
const control = new WeakRef({});
await new Promise<void>((resolve) => {
  setImmediate(resolve);
});
gc();
gc();
assert.equal(control.deref(), undefined, "GC must collect the unreachable control");
assert.equal(
  references.filter((reference) => reference.deref() !== undefined).length,
  0,
  "live sparse output must not pin unrelated pooled backing stores",
);
assert.equal(getSession(sparse.id), sparse);
assert.equal(sparse.aggregated, "🦞\ud800log\n".repeat(32));
assert.equal(prepareSessionPoll(sparse, undefined).output, sparse.aggregated);
markExited(sparse, 0, null, "completed");
deleteSession(sparse.id);

if (process.platform === "linux") {
  const supervisor = createProcessSupervisor();
  const serviceMarker = process.env.OPENCLAW_SERVICE_MARKER;
  process.env.OPENCLAW_SERVICE_MARKER = "retention-proof";
  async function retainCleanupOnly() {
    const session = createProcessSessionFixture({ id: "cleanup-only", backgrounded: true });
    session.scopeKey = "cleanup-only";
    addSession(session);
    const onStdout = (chunk: string) => appendOutput(session, "stdout", chunk);
    const onStderr = (chunk: string) => appendOutput(session, "stderr", chunk);
    const input: SpawnInput = {
      mode: "child",
      argv: [
        process.execPath,
        "-e",
        String.raw`
        const { spawn } = require("node:child_process");
        const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 60000)"], {
          stdio: ["ignore", "ignore", "ignore", 3],
        });
        child.unref();
        child.once("spawn", () => process.stdout.write("retained-output\n"));
      `,
      ],
      runId: session.id,
      scopeKey: session.scopeKey,
      executionIntent: "agent-tool",
      releaseOnRootExit: true,
      retainOwnerOnRootExit: true,
      stdinMode: "pipe-closed",
      onStdout,
      onStderr,
    };
    const run = await supervisor.spawn(input);
    const result = await run.wait();
    assert.equal(result.exitCode, 0);
    assert.equal(result.stdout, "retained-output\n");
    const survivors = await run.waitForSurvivors!();
    assert.equal(survivors?.length, 1);
    adoptExecSurvivors(session, [], run);
    markExited(session, 0, null, "completed");
    deleteSession(session.id);
    return {
      pid: survivors![0]!.pid,
      references: Object.entries({
        session,
        output: session.output,
        input,
        onStdout,
        onStderr,
        result,
        run,
      }).map(([name, value]) => ({ name, reference: new WeakRef(value) })),
    };
  }
  try {
    const cleanup = await retainCleanupOnly();
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    gc();
    gc();
    const retained = cleanup.references
      .filter(({ reference }) => reference.deref() !== undefined)
      .map(({ name }) => name);
    if (retained.length) {
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
      gc();
      const { getHeapSnapshot } = await import("node:v8");
      const { text } = await import("node:stream/consumers");
      const heap = JSON.parse(await text(getHeapSnapshot()));
      const { nodes, edges, strings } = heap;
      const nf = heap.snapshot.meta.node_fields;
      const ef = heap.snapshot.meta.edge_fields;
      const nw = nf.length,
        ew = ef.length;
      const nt = nf.indexOf("type"),
        nn = nf.indexOf("name"),
        ne = nf.indexOf("edge_count");
      const et = ef.indexOf("type"),
        en = ef.indexOf("name_or_index"),
        to = ef.indexOf("to_node");
      const edgeTypes = heap.snapshot.meta.edge_types[et];
      const nodeTypes = heap.snapshot.meta.node_types[nt];
      const incoming = new Map<number, Array<{ from: number; edge: string }>>();
      let offset = 0,
        target = -1;
      for (let from = 0; from < nodes.length; from += nw) {
        let matches = false,
          output = false;
        for (let count = 0; count < nodes[from + ne]; count++, offset += ew) {
          const type = edgeTypes[edges[offset + et]];
          const edge =
            type === "element" || type === "hidden"
              ? String(edges[offset + en])
              : strings[edges[offset + en]];
          const destination = edges[offset + to];
          matches ||= edge === "id" && strings[nodes[destination + nn]] === "cleanup-only";
          output ||= edge === "output";
          if (type !== "weak") {
            const parents = incoming.get(destination) ?? [];
            parents.push({ from, edge });
            incoming.set(destination, parents);
          }
        }
        if (matches && output) target = from;
      }
      const queue = [target];
      const previous = new Map<number, { next: number; edge: string }>();
      previous.set(target, { next: -1, edge: "target" });
      for (let index = 0; index < queue.length && !previous.has(0); index++) {
        const child = queue[index]!;
        for (const parent of incoming.get(child) ?? []) {
          if (!previous.has(parent.from)) {
            previous.set(parent.from, { next: child, edge: parent.edge });
            queue.push(parent.from);
          }
        }
      }
      const path = [];
      for (let node = 0; previous.has(node) && path.length < 50;) {
        const next = previous.get(node)!;
        path.push({
          type: nodeTypes[nodes[node + nt]],
          name: strings[nodes[node + nn]],
          edge: next.edge,
        });
        node = next.next;
      }
      console.log(JSON.stringify({ retained, target, retentionPath: path }));
    }
    assert.deepEqual(retained, [], "retained cleanup must release completed state");
    assert.equal(listExecSessionsForCancellation().length, 1);
    assert.equal(existsSync(`/proc/${cleanup.pid}`), true);
    await stopSessionExecProcesses(["cleanup-only"], () => {});
    assert.equal(listExecSessionsForCancellation().length, 0);
    assert.equal(existsSync(`/proc/${cleanup.pid}`), false);
  } finally {
    await supervisor.shutdown();
    if (serviceMarker === undefined) {
      delete process.env.OPENCLAW_SERVICE_MARKER;
    } else {
      process.env.OPENCLAW_SERVICE_MARKER = serviceMarker;
    }
  }
}
