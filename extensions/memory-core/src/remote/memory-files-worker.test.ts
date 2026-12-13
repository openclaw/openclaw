import { hash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { PassThrough, Readable, Writable } from "node:stream";
import {
  createWorkspaceMemoryFileClient,
  registerAgentWorkspaceAccess,
} from "openclaw/plugin-sdk/agent-workspace-runtime";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { captureMemoryReadSource } from "openclaw/plugin-sdk/memory-core-host-engine-fs";
import { readAgentMemoryFile } from "openclaw/plugin-sdk/memory-core-host-runtime-files";
import { expect, it, vi } from "vitest";
import { createDreamingSourceFiles } from "../dreaming-sweep-phases.js";
import { MemoryFileWatcher } from "../memory/file-watcher.js";
import { MemoryWatchPolicy } from "../memory/watch-policy.js";
import {
  commitMemoryContent,
  hashMemoryContent,
  readMemoryContent,
  resolveMemoryWritePath,
} from "../short-term-promotion-memory-write.js";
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

function connectMemoryWorker(remote: string, gateway: string, readOnly = false) {
  const files = createWorkspaceMemoryFileClient({
    workspaceDir: gateway,
    remoteWorkspaceDir: remote,
    signal: new AbortController().signal,
    subscribe: async () => {},
    request: async (line) => {
      if (readOnly) {
        expect(JSON.parse(line)).toMatchObject({
          operation: "maintenance",
          method: expect.stringMatching(/^(stat|readFile)$/),
        });
      }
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
  return unavailable;
}

it("reads remote dreaming notes without a write grant", async () => {
  const remote = fixture.state.workspaceDir;
  const gateway = path.join(remote, "gateway");
  connectMemoryWorker(remote, gateway, true);
  const note = "memory/2026-04-02.md";
  await fs.mkdir(path.join(remote, "memory"), { recursive: true });
  await fs.writeFile(path.join(remote, note), "Remote daily note");
  const sources = createDreamingSourceFiles({
    workspaceDir: gateway,
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  });
  expect(await sources.readText(path.join(gateway, note))).toBe("Remote daily note");
});

it("binds a remote recall excerpt to the opened file but the Gateway workspace's provenance", async () => {
  const remote = fixture.state.workspaceDir;
  const gateway = path.join(remote, "gateway");
  await fs.mkdir(path.join(remote, "memory"), { recursive: true });
  const bytes = Buffer.from("first\nsecond\n");
  await fs.writeFile(path.join(remote, "memory/note.md"), bytes);
  connectMemoryWorker(remote, gateway);
  const { result, source } = await captureMemoryReadSource(() =>
    readAgentMemoryFile({
      cfg: { agents: { entries: { main: { workspace: gateway } } } },
      agentId: "main",
      relPath: "memory/note.md",
      from: 2,
      lines: 1,
    }),
  );
  expect(result).toEqual({
    status: "ok",
    path: "memory/note.md",
    from: 2,
    lines: 1,
    text: "second",
  });
  expect(source).toEqual({
    workspaceDir: gateway,
    relativePath: "memory/note.md",
    fileHash: hash("sha256", bytes),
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
    const content = `${original}- promoted note\n`;
    await fs.writeFile(target, original);
    await fs.symlink(target, memoryPath);
    const unavailable = connectMemoryWorker(remote, gateway);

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
