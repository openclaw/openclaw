import { Writable } from "node:stream";
import { expect, it, vi } from "vitest";
import { createManagedChildStdin } from "./child-stdin.js";

it("delivers remote EOF once when shutdown callers overlap", () => {
  const stream = new Writable({
    write(_chunk, _encoding, callback) {
      callback();
    },
  });
  const end = vi.fn();
  const stdin = createManagedChildStdin(stream, end)!;
  try {
    stdin.end();
    stdin.end();
    expect(end).toHaveBeenCalledOnce();
  } finally {
    stream.destroy();
  }
});

it("reports a closed write without synthesizing a stream failure when no write failed", async () => {
  const stream = new Writable({
    write(_chunk, _encoding, callback) {
      callback();
    },
  });
  const onError = vi.fn();
  const stdin = createManagedChildStdin(stream, undefined, onError)!;
  const onWrite = vi.fn();
  const closed = new Promise<void>((resolve) => {
    stream.once("close", resolve);
  });

  stdin.destroy!();
  stdin.write("late input", onWrite);
  await closed;

  expect(onWrite).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ code: "EPIPE" }));
  expect(onError).toHaveBeenCalledExactlyOnceWith(onWrite.mock.calls[0]?.[0]);
});

it.each(["ECANCELED", "ERR_STREAM_DESTROYED", "EIO"])(
  "preserves remote pipe closure when buffered writes fail with %s",
  async (code) => {
    const failure = Object.assign(new Error("buffered write failed"), { code });
    let completeWrite: (error?: Error | null) => void = () => {};
    const stream = new Writable({
      write(_chunk, _encoding, callback) {
        completeWrite = callback;
      },
      destroy(error, callback) {
        completeWrite(failure);
        callback(error);
      },
    });
    const notifications: string[] = [];
    const onError = vi.fn(() => notifications.push("error"));
    const stdin = createManagedChildStdin(stream, undefined, onError)!;
    const onWrite = vi.fn(() => notifications.push("write"));
    stdin.write("pending", onWrite);
    const closed = new Promise<void>((resolve) => {
      stream.once("close", resolve);
    });
    stdin.destroy!();
    await closed;

    expect(onWrite).toHaveBeenCalledWith(
      code === "EIO" ? failure : expect.objectContaining({ code: "EPIPE" }),
    );
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ code: "EPIPE" }));
    expect(notifications).toEqual(["write", "error"]);
  },
);

it("reports each outstanding write when the first queued write completes before destroy", async () => {
  let completeFirst: (error?: Error | null) => void = () => {};
  let completeSecond: (error?: Error | null) => void = () => {};
  let first = true;
  const stream = new Writable({
    write(_chunk, _encoding, callback) {
      if (first) {
        first = false;
        completeFirst = callback;
      } else {
        completeSecond = callback;
      }
    },
    destroy(error, callback) {
      completeSecond(
        Object.assign(new Error("destroyed while buffered"), { code: "ERR_STREAM_DESTROYED" }),
      );
      callback(error);
    },
  });
  const onError = vi.fn();
  const stdin = createManagedChildStdin(stream, undefined, onError)!;
  const onFirstWrite = vi.fn();
  const onSecondWrite = vi.fn();
  stdin.write("first", onFirstWrite);
  stdin.write("second", onSecondWrite);
  completeFirst();
  expect(onFirstWrite).not.toHaveBeenCalledWith(expect.objectContaining({ code: "EPIPE" }));
  const closed = new Promise<void>((resolve) => {
    stream.once("close", resolve);
  });
  stdin.destroy!();
  await closed;

  expect(onFirstWrite).toHaveBeenCalledExactlyOnceWith(null);
  expect(onSecondWrite).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ code: "EPIPE" }),
  );
  expect(onError).toHaveBeenCalledExactlyOnceWith(onSecondWrite.mock.calls[0]?.[0]);
});
