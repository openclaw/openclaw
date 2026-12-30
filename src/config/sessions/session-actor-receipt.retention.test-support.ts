import assert from "node:assert/strict";
import { text } from "node:stream/consumers";
import { setImmediate } from "node:timers/promises";
import { getHeapSnapshot } from "node:v8";
import { MessageChannel } from "node:worker_threads";
import { createSessionActorMemoryState } from "./session-actor-memory-state.js";
import {
  createSessionActorCommittedOutcome,
  restoreSessionActorCommittedOutcome,
  type SessionActorCommittedWireOutcome,
} from "./session-actor-receipt.js";

const count = 64;
const marker = "Synthetic receipt prompt ";
const length = 96 * 1024;
const { hot } = createSessionActorMemoryState({
  sessionKey: "agent:main:receipt-retention",
  database: { kind: "memory", handle: "receipt-retention", incarnation: "receipt-retention" },
});

function checkpoint(index: number) {
  const prefix = `${marker}${index} `.padEnd(length, "x");
  return {
    type: "custom",
    customType: "openclaw.system-prompt",
    id: `checkpoint-${index}`,
    parentId: index === 0 ? null : `checkpoint-${index - 1}`,
    timestamp: "2026-12-10T00:00:00.000Z",
    data: { prefix, renderedPrefix: index === count ? `${prefix}!` : prefix },
  };
}

async function receiveCheckpoints() {
  const { port1, port2 } = new MessageChannel();
  try {
    const retained = [];
    for (let index = 0; index <= count; index++) {
      const before = {
        ...hot,
        transcript: {
          ...hot.transcript,
          version: { generation: "synthetic", rawSeq: index - 1, updatedAt: index },
        },
      };
      const after = {
        ...before,
        transcript: {
          ...before.transcript,
          version: { ...before.transcript.version, rawSeq: index },
        },
      };
      const event = checkpoint(index);
      const serializedBytes = JSON.stringify(event).length;
      const received = new Promise<SessionActorCommittedWireOutcome<undefined>>((resolve) => {
        port1.once("message", resolve);
      });
      port2.postMessage(
        createSessionActorCommittedOutcome({
          phase: "appendTranscriptEvent",
          command: { commandId: `checkpoint-${index}`, phaseId: "append" },
          before,
          after,
          payloads: new Map([[index, { event, serializedBytes }]]),
          applied: { value: undefined, reducers: [] },
        }),
      );
      const restored = restoreSessionActorCommittedOutcome(await received, undefined);
      const row = restored.receipt.transcript.appendedEvents?.[0];
      assert.deepEqual(row?.event, event);
      assert.equal(row?.serializedBytes, serializedBytes);
      retained.push(row);
    }
    return retained;
  } finally {
    port1.close();
    port2.close();
  }
}

const retained = await receiveCheckpoints();
await setImmediate();
const snapshot: {
  snapshot: { meta: { node_fields: string[]; node_types: Array<string | string[]> } };
  nodes: number[];
  strings: string[];
} = JSON.parse(await text(getHeapSnapshot()));
const { node_fields: fields, node_types: types } = snapshot.snapshot.meta;
const type = fields.indexOf("type");
const name = fields.indexOf("name");
const size = fields.indexOf("self_size");
assert(type >= 0 && name >= 0 && size >= 0);
const typeNames = types[type];
assert(Array.isArray(typeNames));
const stringType = typeNames.indexOf("string");
assert(stringType >= 0);
let copies = 0;
for (let index = 0; index < snapshot.nodes.length; index += fields.length) {
  if (snapshot.nodes[index + type] !== stringType || (snapshot.nodes[index + size] ?? 0) < length) {
    continue;
  }
  const nameIndex = snapshot.nodes[index + name];
  if (nameIndex !== undefined && snapshot.strings[nameIndex]?.startsWith(marker)) {
    copies++;
  }
}
assert.equal(retained.length, count + 1);
assert.equal(copies, count + 2, "retained checkpoint strings after MessagePort delivery");
