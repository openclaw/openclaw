import assert from "node:assert/strict";
import { AsyncResource } from "node:async_hooks";
import { performance } from "node:perf_hooks";
import { withSessionManagerWriteAssertion } from "../../src/agents/sessions/session-manager-write-admission.js";
import { SessionManager } from "../../src/agents/sessions/session-manager.js";
import { withOpenClawTestState } from "../../src/test-utils/openclaw-test-state.js";
import { collectForRetentionCheck } from "../../src/test-utils/retention.js";

async function finishWrite(children: AsyncResource[]) {
  const manager = SessionManager.inMemory();
  const id = manager.getSessionId();
  await withSessionManagerWriteAssertion(
    manager,
    () => assert.equal(manager.getSessionId(), id),
    async () => {
      await manager.appendCustomEntryAsync("fixture", { saved: true });
      children.push(new AsyncResource("session-write-child"));
    },
  );
  return new WeakRef(manager);
}

function releaseChildren(children: AsyncResource[]) {
  for (const child of children) {
    child.emitDestroy();
  }
  children.length = 0;
}

await withOpenClawTestState({ scenario: "minimal" }, async () => {
  const children: AsyncResource[] = [];
  const managers: WeakRef<SessionManager>[] = [];
  const samples = [];
  const liveManagers = () => managers.filter((ref) => ref.deref()).length;

  try {
    for (let batch = 0; batch < 6; batch++) {
      const startCpu = process.cpuUsage();
      const start = performance.now();
      for (let index = 0; index < 256; index++) {
        managers.push(await finishWrite(children));
      }
      const elapsedMs = performance.now() - start;
      const cpu = process.cpuUsage(startCpu);
      await collectForRetentionCheck(`session-writer-${batch}`);
      samples.push({
        elapsedMs,
        cpuMs: (cpu.user + cpu.system) / 1000,
        heapBytes: process.memoryUsage().heapUsed,
        children: children.length,
        retained: liveManagers(),
      });
    }
  } finally {
    releaseChildren(children);
  }
  await collectForRetentionCheck("session-writer-released");
  const afterRelease = liveManagers();
  console.log(JSON.stringify({ samples, afterRelease }));
  assert.equal(afterRelease, 0);
  for (const sample of samples) {
    assert.equal(sample.retained, 0);
  }
});
