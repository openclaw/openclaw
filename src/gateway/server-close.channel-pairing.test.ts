import assert from "node:assert/strict";
import { expect, it, vi } from "vitest";
import { withinTest } from "../../test/helpers/promise.js";
import { createTestCheckpoint, createEnteredGate } from "../agents/entered-gate.test-support.js";
import { readChannelAllowFromStore } from "../pairing/pairing-store.js";
import { openOpenClawStateDatabase } from "../state/openclaw-state-db.js";
import * as stateReader from "../state/openclaw-state-read-worker.js";
import { createGatewayMetadataCloseFixture } from "./server-close.metadata.test-support.js";

it("joins an accepted pairing reader through the real Gateway close prelude", async ({
  signal,
}) => {
  const fixture = await createGatewayMetadataCloseFixture("gateway-pairallow-close");
  const cleanupGate = createEnteredGate();
  const preludeEntered = createTestCheckpoint();
  let reading: Promise<unknown> | undefined;
  let closing: Promise<void> | undefined;
  const observed: unknown[] = [];
  try {
    const port = await fixture.reservePort();
    const server = await fixture.start(port);
    const kernel = fixture.kernels.get(port);
    assert(kernel);
    const shared = openOpenClawStateDatabase({ env: fixture.state.env }).db;
    const capture = stateReader.captureOpenClawStateReadSource;
    vi.spyOn(stateReader, "captureOpenClawStateReadSource").mockImplementation(() => {
      const source = capture();
      return {
        own: (close) => source.own(close),
        createTransport(command) {
          const transport = source.createTransport(command);
          if (command.type !== "pairing.allowFrom") {
            return transport;
          }
          let cleanup: Promise<void> | undefined;
          return {
            startValidateFresh: (...args) => transport.startValidateFresh(...args),
            startRead(location, authority) {
              const operation = transport.startRead(location, authority);
              void operation.then(
                (outcome) => observed.push(outcome),
                (error: unknown) => observed.push(error),
              );
              return operation;
            },
            startClose() {
              return (cleanup ??= (async () => {
                await cleanupGate.hold();
                await transport.startClose();
              })());
            },
          };
        },
      };
    });
    reading = readChannelAllowFromStore("demo", fixture.state.env, "alpha").catch(
      (error: unknown) => error,
    );
    await cleanupGate.waitForEntry(reading, "Pairing read bypassed retained cleanup", signal);
    expect(observed).toMatchObject([
      { value: { ok: true, type: "pairing.allowFrom", entries: [] } },
    ]);
    kernel.scheduler.signal.addEventListener("abort", () => preludeEntered.resolve(), {
      once: true,
    });
    let closed = false;
    closing = server.close({ reason: "pairing read close regression" }).then(() => {
      closed = true;
    });
    await preludeEntered.waitBefore(closing, "Gateway skipped close prelude", signal);
    expect(closed).toBe(false);
    expect(shared.isOpen).toBe(true);
    cleanupGate.release();
    await withinTest(Promise.all([reading, closing]), signal);
    expect(shared.isOpen).toBe(false);
  } finally {
    cleanupGate.release();
    await Promise.allSettled([reading, closing]);
    vi.restoreAllMocks();
    await fixture.cleanup();
  }
});
