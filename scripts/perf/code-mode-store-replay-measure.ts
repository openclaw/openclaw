import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { loadavg } from "node:os";
import path from "node:path";
import { PerformanceObserver } from "node:perf_hooks";
import { setImmediate as nextTurn } from "node:timers/promises";
import { parseArgs } from "node:util";
import { getHeapStatistics } from "node:v8";
import type { ToolSearchCatalogRef } from "../../src/agents/tool-search-types.js";

const { values } = parseArgs({
  options: {
    "store-module": { type: "string" },
    entries: { type: "string", default: "5000" },
    keys: { type: "string", default: "200" },
    writes: { type: "string" },
    "value-bytes": { type: "string", default: "4096" },
    iterations: { type: "string", default: "200" },
    warmup: { type: "string", default: "5" },
    durable: { type: "boolean", default: false },
    append: { type: "boolean", default: false },
    "rewrite-prompt": { type: "boolean", default: false },
    matrix: { type: "boolean", default: false },
  },
});
const selectedEntries = Number(values.entries);
const selectedKeys = Number(values.keys);
const selectedValueBytes = Number(values["value-bytes"]);
const selectedWrites = values.writes === undefined ? undefined : Number(values.writes);
assert(
  selectedWrites === undefined ||
    (Number.isSafeInteger(selectedWrites) &&
      selectedWrites > 0 &&
      selectedWrites <= selectedEntries),
  "--writes must be a positive count no larger than --entries",
);
const iterations = Number(values.iterations);
const warmup = Number(values.warmup);
for (const value of [selectedEntries, selectedKeys, selectedValueBytes, iterations, warmup]) {
  assert(Number.isSafeInteger(value) && value > 0, "Fixture arguments must be positive integers");
}
assert(
  selectedValueBytes <= 256 * 1024 && selectedValueBytes * selectedKeys <= 1024 * 1024,
  "Fixture exceeds store limits",
);
assert(
  Number.isFinite(getHeapStatistics().total_allocated_bytes),
  "Node 26 allocation counter required",
);
assert(!values.append || values.durable, "--append requires --durable");
assert(!values["rewrite-prompt"] || values.append, "--rewrite-prompt requires --append");
assert(!values.matrix || (values.append && values.durable), "--matrix requires --append --durable");
assert(!values.matrix || selectedWrites === undefined, "--writes cannot be combined with --matrix");
const ownerUrl = new URL("../../src/agents/code-mode-session-store.ts", import.meta.url);
const storeModule = values["store-module"] ? path.resolve(values["store-module"]) : ownerUrl;
const source = readFileSync(storeModule, "utf8");
let replaced = false;
registerHooks({
  load(url, context, nextLoad) {
    if (url === ownerUrl.href) {
      replaced = true;
      return { format: "module-typescript", source, shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});
const {
  bindCodeModeSessionStore,
  createCodeModeSessionStoreAccess,
  disposeCodeModeSessionStore,
}: typeof import("../../src/agents/code-mode-session-store.js") = await import(ownerUrl.href);
assert(replaced, "Native owner source was not loaded");
const { SessionManager } = await import("../../src/agents/sessions/session-manager.js");
async function measure(
  manager: ReturnType<typeof SessionManager.inMemory>,
  fixture = { entries: selectedEntries, keys: selectedKeys, valueBytes: selectedValueBytes },
  rewritePrompt?: (index: number) => Promise<void>,
) {
  const { entries, keys, valueBytes } = fixture;
  const payloadBytes =
    valueBytes -
    JSON.stringify({ syntheticReplay: true, revision: "0000000000", payload: "" }).length;
  assert(payloadBytes >= 0, "--value-bytes must fit the fixture envelope");
  const payload = "x".repeat(payloadBytes);
  const expected = new Map<string, { value: unknown; networkContent: boolean }>();
  let sets = 0;
  for (let index = 0; index < entries; index++) {
    const deleted = selectedWrites === undefined ? index % 11 === 10 : index >= selectedWrites;
    const key = selectedWrites !== undefined && deleted ? "missing-key" : `key-${index % keys}`;
    const value = { syntheticReplay: true, revision: String(index).padStart(10, "0"), payload };
    const networkContent = index % 3 === 0;
    await manager.appendCustomEntryAsync("openclaw.code-mode-store", {
      set: deleted ? {} : { [key]: value },
      delete: deleted ? [key] : [],
      networkContent: deleted ? {} : { [key]: networkContent },
    });
    if (deleted) {
      expected.delete(key);
    } else {
      sets++;
      expected.set(key, { value, networkContent });
    }
  }

  function access() {
    const owner: ToolSearchCatalogRef = {
      current: {
        entries: [],
        counterScope: "replay-measure",
        searchCount: 0,
        describeCount: 0,
        callCount: 0,
      },
    };
    bindCodeModeSessionStore(owner, manager);
    const cell = createCodeModeSessionStoreAccess(
      { catalogRef: owner, sessionId: manager.getSessionId(), runId: "replay-measure" },
      new AbortController().signal,
    );
    return {
      cell,
      close() {
        cell.close();
        owner.current = undefined;
        disposeCodeModeSessionStore(owner);
      },
    };
  }

  let appended = 0;
  async function append() {
    const key = `key-${appended++ % keys}`;
    const value = {
      syntheticReplay: true,
      revision: String(entries + appended).padStart(10, "0"),
      payload,
    };
    const networkContent = appended % 3 === 0;
    await manager.appendCustomEntryAsync("openclaw.code-mode-store", {
      set: { [key]: value },
      delete: [],
      networkContent: { [key]: networkContent },
    });
    expected.set(key, { value, networkContent });
    if (rewritePrompt) {
      await rewritePrompt(appended);
    }
  }

  async function replay() {
    const run = access();
    try {
      await run.cell.load("missing-key");
    } finally {
      run.close();
    }
  }

  const verified = access();
  const checksum = createHash("sha256");
  try {
    for (let index = 0; index < keys; index++) {
      const key = `key-${index}`;
      const result = await verified.cell.load(key);
      assert.deepEqual(result, expected.get(key) ?? { networkContent: false });
      checksum.update(JSON.stringify([key, result]));
    }
  } finally {
    verified.close();
  }
  for (let index = 0; index < warmup; index++) {
    if (values.append) {
      await append();
    }
    await replay();
  }
  globalThis.gc?.();
  await nextTurn();
  const pauses: number[] = [];
  const observer = new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) {
      pauses.push(entry.duration);
    }
  });
  observer.observe({ entryTypes: ["gc"] });
  const beforeMemory = process.memoryUsage();
  const beforeLoad = loadavg();
  let allocatedBytes = 0;
  let cpuMs = 0;
  let mainThreadCpuMs = 0;
  let elapsedMs = 0;
  for (let index = 0; index < iterations; index++) {
    if (values.append) {
      await append();
    }
    const beforeAllocated = getHeapStatistics().total_allocated_bytes;
    const beforeCpu = process.cpuUsage();
    const beforeThreadCpu = process.threadCpuUsage();
    const start = performance.now();
    await replay();
    elapsedMs += performance.now() - start;
    const threadCpu = process.threadCpuUsage(beforeThreadCpu);
    const cpu = process.cpuUsage(beforeCpu);
    allocatedBytes += getHeapStatistics().total_allocated_bytes - beforeAllocated;
    cpuMs += (cpu.user + cpu.system) / 1000;
    mainThreadCpuMs += (threadCpu.user + threadCpu.system) / 1000;
  }
  const afterMemory = process.memoryUsage();
  await nextTurn();
  await nextTurn();
  observer.disconnect();

  const final = access();
  const finalChecksum = createHash("sha256");
  try {
    for (let index = 0; index < keys; index++) {
      const key = `key-${index}`;
      const result = await final.cell.load(key);
      assert.deepEqual(result, expected.get(key) ?? { networkContent: false });
      finalChecksum.update(JSON.stringify([key, result]));
    }
  } finally {
    final.close();
  }
  if (values.append) {
    await append();
  }
  let stringifyCalls = 0;
  let valueStringifies = 0;
  const stringify = JSON.stringify;
  JSON.stringify = (value: unknown, replacer, space) => {
    stringifyCalls++;
    if (
      value !== null &&
      typeof value === "object" &&
      "syntheticReplay" in value &&
      value.syntheticReplay === true
    ) {
      valueStringifies++;
    }
    return typeof replacer === "function"
      ? stringify(value, replacer, space)
      : stringify(value, replacer, space);
  };
  try {
    await replay();
  } finally {
    JSON.stringify = stringify;
  }
  console.log(
    JSON.stringify({
      storeModule,
      durable: values.durable,
      append: values.append,
      rewritePrompt: Boolean(rewritePrompt),
      appended,
      sourceSha256: createHash("sha256").update(source).digest("hex"),
      entries,
      keys,
      valueBytes,
      sets,
      survivingKeys: expected.size,
      iterations,
      warmup,
      elapsedMs,
      cpuMs,
      mainThreadCpuMs,
      allocatedBytes,
      allocatedBytesPerReplay: allocatedBytes / iterations,
      cpuMsPerReplay: cpuMs / iterations,
      mainThreadCpuMsPerReplay: mainThreadCpuMs / iterations,
      stringifyCallsPerReplay: stringifyCalls,
      valueStringifiesPerReplay: valueStringifies,
      gcCount: pauses.length,
      gcTotalMs: pauses.reduce((sum, pause) => sum + pause, 0),
      gcMaxMs: Math.max(0, ...pauses),
      beforeMemory,
      afterMemory,
      hostLoad: { before: beforeLoad, after: loadavg() },
      checksum: checksum.digest("hex"),
      finalChecksum: finalChecksum.digest("hex"),
    }),
  );
}

if (values.durable) {
  const { withOpenClawTestState } = await import("../../src/test-utils/openclaw-test-state.js");
  const { upsertSessionEntryCore } = await import("../../src/config/sessions/session-accessor.js");
  const { withSelectedTranscriptReader } =
    await import("../../src/agents/sessions/session-manager-reader.test-support.js");
  await withOpenClawTestState({ label: "code-mode-replay-measure" }, async (state) => {
    const fixtures = values.matrix
      ? [10, 100, 500].flatMap((entries) =>
          [1024, 16384, 65536].map((valueBytes) => ({ entries, keys: 4, valueBytes })),
        )
      : [{ entries: selectedEntries, keys: selectedKeys, valueBytes: selectedValueBytes }];
    for (const [index, fixture] of fixtures.entries()) {
      const target = {
        agentId: "main",
        sessionId: `replay-measure-${index}`,
        sessionKey: `agent:main:replay-measure-${index}`,
        storePath: state.path("sessions.json"),
      };
      await upsertSessionEntryCore(target, { sessionId: target.sessionId, updatedAt: 1 });
      const manager = await SessionManager.openAsync(target, state.root);
      const rewritePrompt = async (turnNumber: number) => {
        const { readActiveTranscriptEntryAnchorAsync } =
          await import("../../src/config/sessions/session-transcript-anchor-read.js");
        const { capturePreparedTranscriptModelPromptProjection } =
          await import("../../src/config/sessions/session-message-rewrite.js");
        const entryId = await manager.appendMessageAsync({
          role: "user",
          content: `Synthetic prompt ${turnNumber}`,
          timestamp: turnNumber,
        });
        assert(entryId);
        const anchor = await readActiveTranscriptEntryAnchorAsync({ ...target, entryId });
        assert(anchor);
        const changed = await capturePreparedTranscriptModelPromptProjection(
          anchor,
          `Rendered prompt ${turnNumber}`,
          () => {},
        );
        assert(changed && changed.generation !== anchor.generation);
        await manager.reloadPersistedTranscriptAsync();
      };
      await withSelectedTranscriptReader(
        target,
        () => measure(manager, fixture, values["rewrite-prompt"] ? rewritePrompt : undefined),
        true,
      );
    }
  });
} else {
  await measure(SessionManager.inMemory());
}
