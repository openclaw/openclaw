import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { createDeferred } from "../../test/helpers/promise.js";
import { runUtf8CommandWithTimeout } from "./exec-runner.js";

const gc = globalThis.gc;
assert.ok(gc, "The retention child requires --expose-gc");
const emittedBytes = 128 * 1024;
const cap = 16;
const observed = [];
const churn = "x".repeat(Buffer.poolSize / 2 - 8);
const advancePool = () => {
  for (let index = 0; index < 3; index++) {
    Buffer.from(churn);
  }
};
for (const mode of ["head", "combined-head", "tail", "combined-tail"] as const) {
  const tail = mode.endsWith("tail");
  const boundary = tail ? emittedBytes - cap : cap;
  const discardedSources: Array<WeakRef<ArrayBufferLike>> = [];
  const intactSources: Array<WeakRef<ArrayBufferLike>> = [];
  let pool: WeakRef<ArrayBufferLike> | undefined;
  let bytes = 0;
  const output = createDeferred();
  const control = new WeakRef(new ArrayBuffer(1024));
  const abort = new AbortController();
  const command = runUtf8CommandWithTimeout(
    [
      process.execPath,
      "-e",
      `process.stdout.write(Buffer.alloc(${emittedBytes}, 88)); setInterval(() => {}, 1000);`,
    ],
    {
      baseEnv: {},
      timeoutMs: 10_000,
      signal: abort.signal,
      outputCapture: tail ? "tail" : "head",
      maxOutputBytes: mode.startsWith("combined") ? emittedBytes : cap,
      ...(mode.startsWith("combined") ? { maxCombinedOutputBytes: cap } : {}),
      onOutputChunk(chunk, stream) {
        assert.equal(stream, "stdout");
        if (bytes < cap || tail) {
          advancePool();
          pool = new WeakRef(Buffer.from("unrelated-pool-marker").buffer);
        }
        const intact = tail ? bytes >= boundary : bytes + chunk.byteLength <= boundary;
        (intact ? intactSources : discardedSources).push(new WeakRef(chunk.buffer));
        bytes += chunk.byteLength;
        if (bytes === emittedBytes) {
          output.resolve();
        }
      },
    },
  );
  try {
    await Promise.race([
      output.promise,
      command.then(() => {
        throw new Error("Command finished before the retention checkpoint");
      }),
    ]);
    assert.ok(discardedSources.length, "The child must emit output beyond the capture boundary");
    assert.ok(pool);
    const slabTurnover = await runUtf8CommandWithTimeout(
      [process.execPath, "-e", 'process.stdout.write("slab-marker")'],
      { baseEnv: {}, timeoutMs: 10_000 },
    );
    assert.equal(slabTurnover.stdout, "slab-marker");
    advancePool();
    for (let pass = 0; pass < 8; pass += 1) {
      await setImmediate();
      gc();
    }
    assert.equal(control.deref(), undefined, "The uncached GC control must be collected");
    // Intact chunks can keep backing storage shared with discarded bytes alive.
    const intactBackings = new Set(intactSources.map((source) => source.deref()));
    observed.push({
      mode,
      retained: discardedSources.some((source) => {
        const backing = source.deref();
        return backing !== undefined && !intactBackings.has(backing);
      }),
      poolRetained: pool.deref() !== undefined,
    });
  } finally {
    abort.abort();
    const result = await command;
    assert.equal(result.stdout, "X".repeat(cap));
    assert.equal(result.stderr, "");
    assert.equal(result.stdoutTruncatedBytes, emittedBytes - cap);
    assert.equal(result.termination, "signal");
  }
}
process.stdout.write(JSON.stringify(observed));
