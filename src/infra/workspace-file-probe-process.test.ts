import { EventEmitter } from "node:events";
import { beforeEach, expect, it, vi } from "vitest";

const fork = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  fork,
}));

const stat = { size: 1, mtimeMs: 1 };

function createReader(reply?: object) {
  const reader = Object.assign(new EventEmitter(), {
    connected: true,
    killed: false,
    channel: { ref: vi.fn(), unref: vi.fn() },
    ref: vi.fn(),
    unref: vi.fn(),
    kill: vi.fn(() => (reader.killed = true)),
    send: vi.fn(() => {
      if (reply) {
        queueMicrotask(() => reader.emit("message", reply));
      }
      return true;
    }),
  });
  return reader;
}

beforeEach(() => {
  vi.resetModules();
  fork.mockReset();
});

it.each(["win32", "linux"] as const)(
  "answers the next probe while a timed-out reader is still closing on %s",
  async (platform) => {
    using _ = vi.spyOn(process, "platform", "get").mockReturnValue(platform);
    const { observeWorkspacePath } = await import("./workspace-file-observation.js");
    const stalled = createReader();
    const replacement = createReader({ type: "probe-workspace-file", stat });
    fork.mockReturnValueOnce(stalled).mockReturnValueOnce(replacement);
    const probe = (path: string, budget: number) =>
      observeWorkspacePath({
        type: "probe-workspace-file",
        nativeMode: "auto",
        rootDir: "/workspace",
        path,
        deadline: performance.timeOrigin + performance.now() + budget,
      });

    expect(await probe("slow.txt", 50)).toEqual({ type: "probe-workspace-file", retryable: true });
    expect(stalled.kill).toHaveBeenCalledWith("SIGKILL");
    expect(await probe("next.txt", 2_000)).toEqual({ type: "probe-workspace-file", stat });
    expect(fork).toHaveBeenCalledTimes(2);
  },
);

it("stops starting readers while too many are still closing", async () => {
  const { probeInSeparateProcess } = await import("./workspace-file-probe-process.js");
  const readers = Array.from({ length: 4 }, () => createReader());
  readers.forEach((reader) => fork.mockReturnValueOnce(reader));
  const probe = (budget: number) =>
    probeInSeparateProcess({
      type: "probe-workspace-file",
      nativeMode: "auto",
      path: "/workspace/file.txt",
      deadline: performance.timeOrigin + performance.now() + budget,
    });
  const retry = { type: "probe-workspace-file", retryable: true };

  for (const _ of readers) {
    expect(await probe(20)).toEqual(retry);
  }
  expect(await probe(2_000)).toEqual(retry);
  expect(fork).toHaveBeenCalledTimes(4);

  readers[0]!.emit("close");
  fork.mockReturnValueOnce(createReader({ type: "probe-workspace-file", stat }));
  expect(await probe(2_000)).toEqual({ type: "probe-workspace-file", stat });
});
