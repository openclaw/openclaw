import { EventEmitter, once } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";
import { prepareColdArchiveInProcess } from "./session-cold-storage-prepare-process.js";

const child = Object.assign(new EventEmitter(), { stderr: new PassThrough(), send: vi.fn() });
vi.mock("../../process/spawn-broker/context-state.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../process/spawn-broker/context-state.js")>()),
  getSpawnBroker: () => ({ spawn: () => child }),
}));
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  child.removeAllListeners();
});

it.each([false, true])(
  "forwards archive stderr on a crowded stream (failed: %s)",
  async (failed) => {
    const output = new PassThrough();
    const events = ["unpipe", "error", "close", "finish"] as const;
    const counts = () => events.map((event) => output.listenerCount(event));
    output.setMaxListeners(1);
    for (const event of events) {
      output.on(event, () => {});
    }
    const before = counts();
    const emitWarning = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
    vi.stubGlobal("process", Object.create(process, { stderr: { value: output } }));
    child.stderr = new PassThrough();
    const preparing = prepareColdArchiveInProcess(
      {
        databaseOptions: { agentId: "main", path: "archive.sqlite" },
        source: { readIdentity: { canonicalPath: "archive.sqlite", key: "file:1:1" } },
        admissionIdentities: [],
        liveSessionKeys: [],
        cooledSessionIds: [],
        beforeMs: 1,
        maxTranscripts: 1,
        maxBytes: 1024,
      },
      new AbortController().signal,
    );
    child.emit("spawn");
    const maxAfterAttach = output.getMaxListeners();
    const diagnostic = Buffer.from([0xff, 0, 0x0a, 0x80]);
    child.stderr.write(diagnostic);
    const closed = once(child.stderr, "close");
    if (failed) {
      child.emit("error", new Error("broker stopped"));
      child.stderr.destroy();
    } else {
      child.emit("message", { type: "cold-prepared", results: [] });
      child.stderr.end();
    }
    await closed;
    child.emit("close", failed ? 1 : 0);
    if (failed) {
      await expect(preparing).rejects.toThrow("broker stopped");
    } else {
      await expect(preparing).resolves.toEqual([]);
    }
    expect(output.read()).toEqual(diagnostic);
    expect(emitWarning).not.toHaveBeenCalled();
    expect(counts()).toEqual(before);
    expect(output.writableEnded).toBe(false);
    expect(maxAfterAttach).toBe(1);
    output.on("unpipe", () => {});
    expect(emitWarning).toHaveBeenCalledWith(
      expect.objectContaining({ name: "MaxListenersExceededWarning" }),
    );
  },
);
