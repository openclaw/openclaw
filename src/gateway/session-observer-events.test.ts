import { AsyncLocalStorage } from "node:async_hooks";
import { expect, it, vi } from "vitest";
import { createSessionObserverEventSink } from "./session-observer-events.js";
import * as observerRead from "./session-observer-read.js";
import { useObserverSuite } from "./session-observer-suite.test-support.js";
import { event } from "./session-observer.test-utils.js";

const { createHarness } = useObserverSuite();

it("bounds runtime progress before capture and drains completed preambles before terminal delivery", async () => {
  const owner = new AsyncLocalStorage<string>();
  const { observer, broadcastToConnIds, readSession } = createHarness({
    broadSubscribe: true,
    subscribe: false,
  });
  const capture = vi.spyOn(observerRead, "captureSessionObserverRead");
  const errors = vi.fn();
  const send = createSessionObserverEventSink(observer, errors);
  const contexts: (string | undefined)[] = [];
  readSession.mockImplementation(() => {
    contexts.push(owner.getStore());
    return { sessionId: "session-id", updatedAt: 0 };
  });
  owner.run("producer", () => {
    send(event({ stream: "lifecycle", data: { phase: "start" } }));
    for (let i = 0; i < 1024; i++) {
      send(event({ stream: "assistant", data: { text: String(i) } }));
    }
    send(
      event({
        stream: "item",
        data: { kind: "preamble", phase: "end", progressText: "Checking results" },
      }),
    );
    send(event({ stream: "lifecycle", data: { phase: "end", endedAt: 60000 } }));
  });
  const captures = capture.mock.calls.length;
  await observer.disposeAsync();
  expect(contexts.length).toBeGreaterThan(0);
  expect(broadcastToConnIds.mock.calls.map((call) => call[1].headline)).toContain(
    "Checking results",
  );
  expect(errors).not.toHaveBeenCalled();
  expect.soft(captures).toBeLessThanOrEqual(259);
  expect(contexts).not.toContain("producer");
});
