import assert from "node:assert/strict";
import {
  captureExecRequestProcessOwnership,
  currentExecRequestOwners,
  getExecRequestAccessLossLineage,
  withExecRequestTurn,
  type ExecRequestAccessLossLineage,
  type ExecRequestOwner,
} from "../infra/exec-request-context.js";
import { collectForRetentionCheck, expectCollected } from "../test-utils/retention.js";
import { createTestPluginWorkAccess } from "./work-access-policy.test-support.js";
import type { PluginWorkAccessLifetime } from "./work-access-policy.types.js";

const host = createTestPluginWorkAccess("bounded-lineage-cleanup");
let access!: PluginWorkAccessLifetime<{ resource: string }>;
host.register<{ resource: string }>({
  version: 1,
  bindLifetime: (value) => {
    access = value;
  },
});
let nextRun = 0;
const attach = (resource: string, fork = false) =>
  withExecRequestTurn({ identity: { runId: `lineage-${nextRun++}` } }, async () => {
    access.attach({ resource });
    const owners = currentExecRequestOwners()!;
    return {
      owner: owners[0]!,
      fork: fork ? captureExecRequestProcessOwnership()(true).accessLossOwners![0]! : undefined,
    };
  });
const discard = async () => {
  const value = await attach("discarded", true);
  return [
    new WeakRef(getExecRequestAccessLossLineage(value.owner)),
    new WeakRef(getExecRequestAccessLossLineage(value.fork!)),
  ];
};

try {
  const first = await attach("live-first", true);
  const registration = getExecRequestAccessLossLineage(first.owner).facts.keys().next().value!;
  const discarded: WeakRef<ExecRequestAccessLossLineage>[] = [];
  for (let index = 0; index < 256; index++) {
    discarded.push(...(await discard()));
  }
  const last = await attach("live-last", true);
  await expectCollected(...discarded);

  const before = registration.lineages.size;
  const originalDeref = WeakRef.prototype.deref;
  let reads = 0;
  WeakRef.prototype.deref = function <T extends WeakKey>(this: WeakRef<T>): T | undefined {
    reads++;
    return originalDeref.call(this);
  };
  let maxReads = 0;
  let attaches = 0;
  const retained: ExecRequestOwner[] = [];
  try {
    for (let index = 0; index < before + 32; index++) {
      reads = 0;
      retained.push((await attach("sweep")).owner);
      assert.ok(reads <= 32, `Attach scanned ${reads} weak references`);
      maxReads = Math.max(maxReads, reads);
      attaches++;
    }
    reads = 0;
    await withExecRequestTurn(
      { identity: first.owner.identity, owners: [first.owner], continues: true },
      async () => access.attach({ resource: "live-first" }),
    );
    assert.equal(reads, 0, "Repeated facts must not sweep");
  } finally {
    WeakRef.prototype.deref = originalDeref;
  }
  const deadBeforeStop = [...registration.lineages].filter((ref) => !ref.deref()).length;
  assert.equal(deadBeforeStop, 0, "Attaching new lineages must remove collected wrappers");
  await collectForRetentionCheck("swept-lineages");
  assert.deepEqual(await access.stopLostAccess(() => true, "access-removed"), {
    status: "stopped",
  });
  for (const owner of [first.owner, first.fork!, last.owner, last.fork!, ...retained]) {
    assert.equal(owner.signal.aborted, true, "Stop must visit every live owner");
  }
  console.log(JSON.stringify({ before, attaches, maxReads, deadBeforeStop }));
} finally {
  await host.close();
}
