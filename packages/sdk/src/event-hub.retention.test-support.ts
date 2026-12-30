import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { EventHub } from "./event-hub.js";

type Mode =
  | "return"
  | "filter-error"
  | "filter-error-return"
  | "reentrant-return"
  | "reentrant-return-throw"
  | "hub-close";
type Payload = { kind: "backlog" | "trigger" };
type Held = {
  mode: Mode;
  hub: EventHub<Payload>;
  iterator: AsyncIterator<Payload>;
  refs: WeakRef<object>[];
};
const held: Held[] = [];
function publishWeak(hub: EventHub<Payload>, kind: Payload["kind"]) {
  const payload: Payload = { kind };
  hub.publish(payload);
  return new WeakRef(payload);
}

async function prepare(mode: Mode) {
  const hub = new EventHub<Payload>();
  let returned: Promise<IteratorResult<Payload>> | undefined;
  const stream = hub.stream((event) => {
    if (event.kind === "trigger" && (mode === "filter-error" || mode === "filter-error-return")) {
      const error = new Error("synthetic filter retirement");
      if (mode === "filter-error-return") {
        item.refs.push(new WeakRef(error));
      }
      throw error;
    }
    if (
      event.kind === "trigger" &&
      (mode === "reentrant-return" || mode === "reentrant-return-throw")
    ) {
      returned = iterator.return?.();
      if (mode === "reentrant-return-throw") {
        const error = new Error("synthetic reentrant filter retirement");
        item.refs.push(new WeakRef(error));
        throw error;
      }
    }
    return true;
  });
  const iterator: AsyncIterator<Payload> = stream[Symbol.asyncIterator]();
  const item: Held = { mode, hub, iterator, refs: [publishWeak(hub, "backlog")] };
  held.push(item);
  if (mode === "return") {
    await iterator.return?.();
  } else if (mode === "hub-close") {
    hub.close();
  } else {
    item.refs.push(publishWeak(hub, "trigger"));
    if (mode === "filter-error-return") {
      await iterator.return?.();
    } else if (mode === "reentrant-return" || mode === "reentrant-return-throw") {
      assert.ok(returned, "The filter must actually return the entered iterator");
      await returned;
    }
  }
}

assert.ok(globalThis.gc, "The retirement probe requires --expose-gc");
const control = new WeakRef({ uncached: true });
for (const mode of [
  "return",
  "filter-error",
  "filter-error-return",
  "reentrant-return",
  "reentrant-return-throw",
  "hub-close",
] as const) {
  await prepare(mode);
}
await setImmediate();
for (let pass = 0; pass < 8; pass++) {
  globalThis.gc();
  await setImmediate();
}
assert.equal(control.deref(), undefined, "Uncached control retained; no retention conclusion");
for (const { mode, hub, iterator, refs } of held) {
  if (mode === "hub-close") {
    const expected = refs[0]?.deref();
    assert.ok(expected, "Hub close must retain its unread event for draining");
    const next = await iterator.next();
    assert.equal(next.done, false);
    assert.equal(next.value, expected);
  } else {
    refs.forEach((ref) => assert.equal(ref.deref(), undefined, mode));
  }
  if (mode === "filter-error") {
    await assert.rejects(iterator.next(), /synthetic filter retirement/);
  } else {
    assert.deepEqual(await iterator.next(), { done: true, value: undefined });
  }
  await iterator.return?.();
  hub.close();
}
process.stdout.write(`${JSON.stringify({ verdict: "passed", cleanupErrors: [] })}\n`);
