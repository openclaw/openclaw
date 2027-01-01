import fs from "node:fs/promises";
import path from "node:path";
import { PassThrough, Readable, Writable } from "node:stream";
import {
  createWorkspaceMemoryFileClient,
  registerAgentWorkspaceAccess,
} from "openclaw/plugin-sdk/agent-workspace-runtime";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { readAgentMemoryFile } from "openclaw/plugin-sdk/memory-core-host-runtime-files";
import { expect, it, vi } from "vitest";
import {
  commitMemoryContent,
  hashMemoryContent,
  readMemoryContent,
  resolveMemoryWritePath,
} from "../memory-file-write.js";
import { MemoryFileWatcher } from "../memory/file-watcher.js";
import { MemoryWatchPolicy } from "../memory/watch-policy.js";
import { serveMemoryFiles } from "./memory-files-worker.js";
import { memoryWatchFixture, request } from "./memory-worker.test-support.js";

const observer = await vi.hoisted(async () => {
  const { createMemoryObservationHarness } = await import("../memory/watcher-test-support.js");
  return createMemoryObservationHarness();
});
vi.mock("openclaw/plugin-sdk/file-access-runtime", async (original) => ({
  ...(await original<typeof import("openclaw/plugin-sdk/file-access-runtime")>()),
  watch: observer.watch,
}));
const fixture = memoryWatchFixture(() => observer.reset(), "memory-files-watch");
it("reads a remote memory excerpt through the Gateway workspace", async () => {
  const remote = fixture.state.workspaceDir;
  const gateway = path.join(remote, "gateway");
  await fs.mkdir(path.join(remote, "memory"), { recursive: true });
  const bytes = Buffer.from("first\nsecond\n");
  await fs.writeFile(path.join(remote, "memory/note.md"), bytes);
  const files = createWorkspaceMemoryFileClient({
    workspaceDir: gateway,
    remoteWorkspaceDir: remote,
    signal: new AbortController().signal,
    subscribe: async () => {},
    request: async (line) => {
      const output = new PassThrough();
      await serveMemoryFiles({ workspace: remote, input: Readable.from([line]), output });
      return String(output.read());
    },
  });
  const unavailable = vi.fn().mockRejectedValue(new Error("Unexpected Gateway read"));
  fixture.cleanup(
    registerAgentWorkspaceAccess(gateway, {
      memoryFiles: files,
      bridge: { readFile: unavailable, writeFile: unavailable, stat: unavailable },
    }),
  );
  const result = await readAgentMemoryFile({
    cfg: { agents: { entries: { main: { workspace: gateway } } } },
    agentId: "main",
    relPath: "memory/note.md",
    from: 2,
    lines: 1,
  });
  expect(result).toEqual({
    status: "ok",
    path: "memory/note.md",
    from: 2,
    lines: 1,
    text: "second",
  });
});

it.runIf(process.platform !== "win32")(
  "preserves linked memory through the remote maintenance owner",
  async () => {
    const remote = fixture.state.workspaceDir;
    const gateway = path.join(remote, "gateway");
    const target = path.join(remote, "notes.md");
    const memoryPath = path.join(remote, "MEMORY.md");
    const original = "# Remote memory\n";
    const content = `${original}- imported note\n`;
    await fs.writeFile(target, original);
    await fs.symlink(target, memoryPath);
    const files = createWorkspaceMemoryFileClient({
      workspaceDir: gateway,
      remoteWorkspaceDir: remote,
      signal: new AbortController().signal,
      subscribe: async () => {},
      request: async (line) => {
        const output = new PassThrough();
        await serveMemoryFiles({ workspace: remote, input: Readable.from([line]), output });
        return String(output.read());
      },
    });
    const unavailable = vi.fn().mockRejectedValue(new Error("Unexpected Gateway read"));
    fixture.cleanup(
      registerAgentWorkspaceAccess(gateway, {
        memoryFiles: files,
        bridge: { readFile: unavailable, writeFile: unavailable, stat: unavailable },
      }),
    );

    await fs.writeFile(path.join(remote, "DREAMS.md"), "Existing note.");
    expect(await files.maintenance!.readDreams(path.join(gateway, "DREAMS.md"))).toBe(
      "Existing note.",
    );
    const resolved = await resolveMemoryWritePath(path.join(gateway, "MEMORY.md"), gateway);
    expect(await readMemoryContent(resolved, gateway)).toBe(original);
    await commitMemoryContent({
      workspaceDir: gateway,
      filePath: resolved,
      expectedHash: hashMemoryContent(original),
      expectedContent: original,
      content,
      tempPrefix: "MEMORY.md.test",
      allowInPlaceFallback: true,
    });
    expect(await fs.readlink(memoryPath)).toBe(target);
    expect(await fs.readFile(target, "utf8")).toBe(content);
    expect(unavailable).not.toHaveBeenCalled();
  },
);

function start<T extends Writable>(output: T, watch = true) {
  const input = new PassThrough();
  const worker = serveMemoryFiles({ workspace: fixture.state.workspaceDir, input, output, watch });
  const finished = vi.fn();
  void worker.then(finished, finished);
  fixture.cleanup(async () => {
    input.end();
    await worker.catch(() => {});
    output.destroy();
  });
  if (watch) {
    input.write(JSON.stringify(request) + "\n");
  }
  return { input, output, worker, finished };
}
function observeClose() {
  const closing = createDeferred<{ retired: Promise<void> }>();
  // oxlint-disable-next-line typescript/unbound-method -- Called with the intercepted owner.
  const original = MemoryFileWatcher.prototype.close;
  const close = vi.spyOn(MemoryFileWatcher.prototype, "close");
  close.mockImplementation(function (this: MemoryFileWatcher) {
    const retired = original.call(this);
    closing.resolve({ retired });
    return retired;
  });
  return closing.promise;
}
it("revokes remote admission while startup is awaiting filesystem discovery", async () => {
  const entered = createDeferred<AbortSignal>();
  const resume = fixture.barrier();
  const closing = observeClose();
  // oxlint-disable-next-line typescript/unbound-method -- Called with the intercepted owner.
  const original = MemoryWatchPolicy.prototype.observations;
  const observations = vi.spyOn(MemoryWatchPolicy.prototype, "observations");
  observations.mockImplementation(async function (this: MemoryWatchPolicy, signal) {
    const groups = await original.call(this, signal);
    entered.resolve(signal);
    await resume.promise;
    return groups;
  });
  const { input, output, worker, finished } = start(new PassThrough());
  const admissionSignal = await entered.promise;
  input.end();
  await closing;
  expect(admissionSignal.aborted).toBe(true);
  await Promise.resolve();
  expect(finished).not.toHaveBeenCalled();
  resume.resolve();
  await worker;
  expect(observer.watch).not.toHaveBeenCalled();
  expect(output.read()).toBeNull();
});

it.each(["end", "error"])("joins watcher and backpressured stdout on %s", async (ending) => {
  const ready = createDeferred<void>();
  const written = createDeferred<Buffer>();
  const physical = fixture.barrier();
  const drain = fixture.barrier();
  const closing = observeClose();
  observer.created = () => ready.resolve();
  observer.closeBarrier = physical.promise;
  const output = new Writable({
    highWaterMark: 1,
    write(chunk: Buffer, _encoding, callback) {
      written.resolve(chunk);
      void drain.promise.then(() => callback());
    },
  });
  const { input, worker, finished } = start(output);
  await ready.promise;
  observer.observations[0]!.dirty();
  expect(output.writableLength).toBe(0);
  await vi.advanceTimersByTimeAsync(10);
  expect((await written.promise).toString("utf8")).toBe('"change"\n');
  expect(output.writableNeedDrain).toBe(true);
  const failure = new Error("Memory stdout failed");
  if (ending === "error") {
    output.destroy(failure);
  } else {
    input.end();
  }
  const { retired } = await closing;
  expect(finished).not.toHaveBeenCalled();
  physical.resolve();
  await retired;
  if (ending === "end") {
    expect(finished).not.toHaveBeenCalled();
    drain.resolve();
    await worker;
    expect(output.writableLength).toBe(0);
  } else {
    await expect(worker).rejects.toMatchObject({ errors: [failure] });
  }
});

it("preserves the malformed diary error code across the remote file protocol", async () => {
  const dreamsPath = path.join(fixture.state.workspaceDir, "DREAMS.md");
  await fs.writeFile(dreamsPath, Buffer.from([0xff]));
  const { input, output, worker } = start(new PassThrough(), false);
  input.end(JSON.stringify({ operation: "maintenance", method: "readDreams", args: [dreamsPath] }));
  await worker;
  expect(JSON.parse(String(output.read())).error.code).toBe("ERR_INVALID_UTF8");
});

it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "reports unreadable sources only to callers that ask to skip them",
  async () => {
    const remote = path.join(fixture.state.workspaceDir, "node");
    const locked = path.join(remote, "memory", "locked");
    await fs.mkdir(locked, { recursive: true });
    await fs.writeFile(path.join(remote, "memory", "note.md"), "note\n");
    const replies: string[] = [];
    const files = createWorkspaceMemoryFileClient({
      workspaceDir: path.join(remote, "gateway"),
      remoteWorkspaceDir: remote,
      signal: new AbortController().signal,
      subscribe: async () => {},
      request: async (line) => {
        const output = new PassThrough();
        await serveMemoryFiles({ workspace: remote, input: Readable.from([line]), output });
        const reply = String(output.read());
        replies.push(reply);
        return reply;
      },
    });
    const outside = path.join(fixture.state.workspaceDir, "outside.md");
    await fs.writeFile(outside, "outside note");
    await files.listFiles(remote);
    expect(replies.at(-1)).not.toContain("unreadable");
    await fs.chmod(locked, 0o000);
    await fs.chmod(outside, 0o000);
    try {
      await expect(files.listFiles(remote)).rejects.toThrow("memory source scan failed");
      const unreadable = vi.fn();
      const listed = await files.listFiles(
        remote,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        unreadable,
      );
      expect(listed.map((file) => path.basename(file))).toEqual(["note.md"]);
      expect(unreadable.mock.calls).toEqual([["memory/locked", "EACCES"]]);
      await expect(files.inspectFile(outside, remote)).rejects.toMatchObject({ code: "EACCES" });
      unreadable.mockClear();
      await expect(files.inspectFile(outside, remote, undefined, unreadable)).resolves.toBeNull();
      expect(unreadable.mock.calls).toEqual([["../outside.md", "EACCES"]]);
    } finally {
      await fs.chmod(locked, 0o755);
      await fs.chmod(outside, 0o600);
    }
  },
);
