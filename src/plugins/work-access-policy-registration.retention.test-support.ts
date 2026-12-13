import assert from "node:assert/strict";
import {
  captureExecRequestProcessOwnership,
  currentExecRequestOwners,
  getExecRequestAccessLossLineage,
  withExecRequestOwners,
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
const forkOwner = (owner: ExecRequestOwner) => {
  const owners = captureExecRequestProcessOwnership(withExecRequestOwners({}, [owner]))(
    true,
  ).accessLossOwners;
  assert.ok(owners?.length, "Independent process requires admitted custody");
  return owners[0]!;
};
const attach = (resource: string, fork = false) =>
  withExecRequestTurn({ identity: { runId: `lineage-${nextRun++}` } }, async () => {
    access.attach({ resource });
    const owner = currentExecRequestOwners()![0]!;
    return { owner, fork: fork ? forkOwner(owner) : undefined };
  });
const discard = async () => {
  const value = await attach("discarded", true);
  return [
    new WeakRef(getExecRequestAccessLossLineage(value.owner)),
    new WeakRef(getExecRequestAccessLossLineage(value.fork!)),
  ];
};

try {
  await withExecRequestTurn({ identity: { runId: "missing-owner" } }, async () => {
    assert.equal(captureExecRequestProcessOwnership()(true).accessLossOwners, undefined);
  });
  const first = await attach("live-first", true);
  const registration = getExecRequestAccessLossLineage(first.owner).facts.keys().next().value!;
  const discarded: WeakRef<ExecRequestAccessLossLineage>[] = [];
  for (let index = 0; index < 256; index++) {
    discarded.push(...(await discard()));
  }
  const last = await attach("live-last", true);
  await expectCollected(...discarded);

  const before = registration.lineages.size;
  let reads = 0;
  const instrument = (ref: WeakRef<ExecRequestAccessLossLineage>) => {
    const deref = ref.deref.bind(ref);
    Object.defineProperty(ref, "deref", {
      configurable: true,
      value: () => {
        reads++;
        return deref();
      },
    });
  };
  for (const ref of registration.lineages) {
    instrument(ref);
  }
  const add = registration.lineages.add.bind(registration.lineages);
  Object.defineProperty(registration.lineages, "add", {
    configurable: true,
    value: (ref: WeakRef<ExecRequestAccessLossLineage>) => {
      instrument(ref);
      return add(ref);
    },
  });
  let maxReads = 0;
  let attaches = 0;
  let forks = 0;
  let deadAfterAttach = 0;
  const retained: ExecRequestOwner[] = [];
  const countReads = (operation: string) => {
    assert.ok(reads <= 32, `${operation} scanned ${reads} weak references`);
    maxReads = Math.max(maxReads, reads);
  };
  try {
    for (let index = 0; index < before + 32; index++) {
      reads = 0;
      retained.push((await attach("sweep")).owner);
      countReads("Attach");
      attaches++;
    }
    deadAfterAttach = [...registration.lineages].filter((ref) => !ref.deref()).length;
    assert.equal(deadAfterAttach, 0, "Attaching new lineages must remove collected wrappers");
    const discardedForks = Array.from(
      { length: 256 },
      () => new WeakRef(getExecRequestAccessLossLineage(forkOwner(first.owner))),
    );
    await expectCollected(...discardedForks);
    const beforeForks = registration.lineages.size;
    for (let index = 0; index < beforeForks + 32; index++) {
      reads = 0;
      retained.push(forkOwner(first.owner));
      countReads("Fork");
      forks++;
    }
    reads = 0;
    await withExecRequestTurn(
      { identity: first.owner.identity, owners: [first.owner], continues: true },
      async () => access.attach({ resource: "live-first" }),
    );
    assert.equal(reads, 0, "Repeated facts must not sweep");
  } finally {
    Reflect.deleteProperty(registration.lineages, "add");
  }
  const deadBeforeStop = [...registration.lineages].filter((ref) => !ref.deref()).length;
  assert.equal(deadBeforeStop, 0, "Forking new lineages must remove collected wrappers");
  await collectForRetentionCheck("swept-lineages");
  assert.deepEqual(await access.stopLostAccess(() => true, "access-removed"), {
    status: "stopped",
  });
  for (const owner of [first.owner, first.fork!, last.owner, last.fork!, ...retained]) {
    assert.equal(owner.signal.aborted, true, "Stop must visit every live owner");
  }
  console.log(
    JSON.stringify({ before, attaches, forks, maxReads, deadAfterAttach, deadBeforeStop }),
  );
} finally {
  await host.close();
}
