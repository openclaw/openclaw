import { once } from "node:events";
import { PassThrough } from "node:stream";
import { finished } from "node:stream/promises";
import { afterEach, expect, it, vi } from "vitest";
import { restoreTimersAndMocks } from "../../test-utils/mock-cleanup.js";
import { relayCommandOutput, waitForCommandOutput } from "./service-child-group-anchor-io.js";

afterEach(restoreTimersAndMocks);

function writeBackedUpOutput(source: PassThrough) {
  for (let chunk = 0; chunk < 16; chunk++) {
    source.write("x".repeat(65_536));
  }
  source.write("REASON");
}

it("flushes handed-off output while keeping the service writer open", async () => {
  const source = new PassThrough();
  const destination = new PassThrough();
  const output: Buffer[] = [];
  destination.on("data", (chunk: Buffer) => output.push(chunk));
  const { release } = relayCommandOutput(source, destination, () => undefined);
  source.write("before handoff");
  const drained = release();
  await finished(destination);
  expect(Buffer.concat(output).toString()).toBe("before handoff");
  expect(source.destroyed).toBe(false);
  source.write("service still running");
  source.end();
  await drained;
  expect(Buffer.concat(output).toString()).toBe("before handoff");
});

it("still closes the owned source when its output destination fails", async () => {
  const source = new PassThrough();
  const destination = new PassThrough();
  relayCommandOutput(source, destination, () => undefined);
  const closed = once(source, "close");
  destination.destroy(new Error("output lost"));
  await closed;
  expect(source.destroyed).toBe(true);
});

it.each([
  { grace: undefined, drain: undefined, expected: 250 },
  { grace: 500, drain: 125, expected: 125 },
  { grace: 1500, drain: 1800, expected: 1500 },
])(
  "hands off quiet output at the earlier of grace and drain ($expected ms)",
  async ({ grace, drain, expected }) => {
    vi.useFakeTimers();
    vi.stubEnv(
      "OPENCLAW_TIMEOUTS",
      JSON.stringify({
        "process.root-exit-output-grace": grace,
        "process.exit-stdio-max-drain": drain,
      }),
    );
    try {
      const relay = relayCommandOutput(new PassThrough(), new PassThrough(), () => undefined);
      const done = vi.fn();
      void waitForCommandOutput([relay], new Promise(() => {})).then(done);
      await vi.advanceTimersByTimeAsync(expected - 1);
      expect(done).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(done).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllEnvs();
    }
  },
);

it("keeps the end of command output that is still backed up after the grace period", async () => {
  vi.useFakeTimers();
  const source = new PassThrough();
  const destination = new PassThrough();
  const relay = relayCommandOutput(source, destination, () => undefined);
  writeBackedUpOutput(source);
  const done = vi.fn();
  const handedOff = waitForCommandOutput([relay], new Promise(() => {})).then(done);
  await vi.advanceTimersByTimeAsync(600);
  expect(done).not.toHaveBeenCalled();
  let output = "";
  destination.on("data", (chunk: Buffer) => (output += chunk.toString()));
  await vi.advanceTimersByTimeAsync(100);
  await handedOff;
  const drained = relay.release();
  await finished(destination);
  expect(output.endsWith("REASON")).toBe(true);
  source.end();
  await drained;
});

it("stops waiting for output that stays backed up", async () => {
  vi.useFakeTimers();
  const source = new PassThrough();
  const relay = relayCommandOutput(source, new PassThrough(), () => undefined);
  writeBackedUpOutput(source);
  const done = vi.fn();
  void waitForCommandOutput([relay], new Promise(() => {})).then(done);
  await vi.advanceTimersByTimeAsync(975);
  expect(done).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(50);
  expect(done).toHaveBeenCalledOnce();
});
