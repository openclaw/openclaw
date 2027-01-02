import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { Session } from "node:inspector/promises";
import os from "node:os";
import { performance } from "node:perf_hooks";
import { setImmediate } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import type { ReplyToolAuthorityOverlay } from "../../src/sessions/session-controller.contracts.js";
import { createToolAuthorityFixture } from "./tool-authority-fixture.js";

const { values } = parseArgs({
  options: {
    iterations: { type: "string", default: "3000" },
    mode: { type: "string", default: "timing" },
    owner: { type: "string" },
    output: { type: "string" },
  },
});
const iterations = Number(values.iterations);
assert(Number.isSafeInteger(iterations) && iterations > 0);
assert(["timing", "allocation", "promotion"].includes(values.mode));
assert(globalThis.gc, "Use --expose-gc");
const {
  prepareReplyToolAuthority,
}: typeof import("../../src/auto-reply/reply/reply-tool-authority.js") = await import(
  values.owner
    ? pathToFileURL(values.owner).href
    : "../../src/auto-reply/reply/reply-tool-authority.js"
);
const { route, authority, input } = createToolAuthorityFixture();
for (let index = Object.keys(input.run).length; index < 205; index++) {
  Reflect.set(input.run, `unrelatedAttemptField${index}`, undefined);
}
const overlay: ReplyToolAuthorityOverlay = {
  operatorAuthority: authority,
  originatingChannel: input.originatingChannel,
  senderId: input.run.senderId,
  senderIsOwner: true,
  messageProvider: "telegram",
  permissionMode: "full",
  disableTools: false,
  traceAuthorized: false,
  clientCaps: input.run.clientCaps,
  gatewayUiCommandTarget: input.run.gatewayUiCommandTarget,
  toolBindings: input.run.toolBindings,
};
let fingerprint: string | undefined;
async function workload(count: number) {
  for (let offset = 0; offset < count; offset += 64) {
    const owners = Array.from({ length: Math.min(64, count - offset) }, () =>
      prepareReplyToolAuthority(input),
    );
    try {
      await Promise.all(
        owners.map(async (owner) => {
          const captured = await owner.fingerprintAsync(route);
          fingerprint ??= captured;
          assert.equal(captured, fingerprint);
          assert.equal(await owner.projectAsync(overlay, route), captured);
          assert.equal(owner.fingerprint(route), captured);
        }),
      );
      await setImmediate();
    } finally {
      for (const owner of owners) {
        owner.close();
      }
    }
  }
}
await workload(256);
globalThis.gc();
const inspector = new Session();
inspector.connect();
if (values.mode !== "timing") {
  await inspector.post("HeapProfiler.startSampling", {
    samplingInterval: 4096,
    includeObjectsCollectedByMajorGC: true,
    includeObjectsCollectedByMinorGC: values.mode === "allocation",
  });
}
const before = process.memoryUsage();
const hostLoad = os.loadavg();
const cpu = process.cpuUsage();
const started = performance.now();
await workload(iterations);
const elapsedMs = performance.now() - started;
const cpuUsage = process.cpuUsage(cpu);
const after = process.memoryUsage();
let sampledBytes: number | undefined;
if (values.mode !== "timing") {
  const { profile } = await inspector.post("HeapProfiler.stopSampling");
  const sum = (node: typeof profile.head): number =>
    node.selfSize + node.children.reduce((total, child) => total + sum(child), 0);
  sampledBytes = sum(profile.head);
  if (values.output) {
    await writeFile(`${values.output}.heapprofile`, JSON.stringify(profile));
  }
}
inspector.disconnect();
const result = {
  iterations,
  mode: values.mode,
  attemptProperties: Object.keys(input.run).length,
  fingerprint,
  hostLoad,
  elapsedMs,
  cpuMs: (cpuUsage.user + cpuUsage.system) / 1000,
  sampledBytes,
  sampledBytesPerReply: sampledBytes === undefined ? undefined : sampledBytes / iterations,
  before,
  after,
};
if (values.output) {
  await writeFile(values.output, `${JSON.stringify(result, null, 2)}\n`);
}
console.log(JSON.stringify(result));
