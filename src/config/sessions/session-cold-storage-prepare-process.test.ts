import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";
import { prepareColdArchiveInProcess } from "./session-cold-storage-prepare-process.js";

const spawn = vi.fn();
const fork = vi.fn();
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  fork: (...args: unknown[]) => fork(...args),
}));
vi.mock("../../process/spawn-broker/context-state.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../process/spawn-broker/context-state.js")>()),
  getSpawnBroker: () => ({ spawn }),
}));
afterEach(() => vi.unstubAllGlobals());

const archiveInput = {
  databaseOptions: { agentId: "main", path: "archive.sqlite" },
  source: { readIdentity: { canonicalPath: "archive.sqlite", key: "file:1:1" } },
  admissionIdentities: [],
  liveSessionKeys: [],
  cooledSessionIds: [],
  beforeMs: 1,
  maxTranscripts: 1,
  maxBytes: 1024,
};

it.each(["broker", "fork"])("dispatches the embedded archive entry first via %s", async (route) => {
  vi.stubGlobal("__openclawStandaloneRootUrl", "file:///runtime/");
  vi.stubGlobal("__openclawStandaloneIsEmbeddedModule", (file: string) =>
    file.includes("sqlite-archive.worker"),
  );
  vi.stubGlobal(
    "process",
    Object.create(process, { versions: { value: { ...process.versions, bun: "1.5.0" } } }),
  );
  const child = Object.assign(new EventEmitter(), { send() {} });
  spawn.mockReturnValueOnce(route === "broker" ? child : undefined);
  if (route === "fork") {
    fork.mockReturnValueOnce(child);
  }
  const preparing = prepareColdArchiveInProcess(archiveInput, new AbortController().signal);
  child.emit("spawn");
  child.emit("message", { type: "cold-prepared", results: [] });
  child.emit("close", 0);
  await expect(preparing).resolves.toEqual([]);
  const [entry, args, options] = (route === "broker" ? spawn : fork).mock.lastCall!;
  expect(options.env.BUN_BE_BUN).toBe("0");
  const argv = route === "broker" ? args : [...options.execArgv, entry.href];
  expect(argv.find((arg: string) => arg !== "--no-install")).toContain("sqlite-archive.worker");
});

it.each([false, true])("pipes archive stderr to a busy stream (failed: %s)", async (failed) => {
  const output = new PassThrough().setMaxListeners(1);
  new PassThrough().pipe(output, { end: false });
  using warning = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
  vi.stubGlobal("process", Object.create(process, { stderr: { value: output } }));
  const stderr = new PassThrough();
  const child = Object.assign(new EventEmitter(), { stderr, send() {} });
  spawn.mockReturnValueOnce(child);
  const preparing = prepareColdArchiveInProcess(archiveInput, new AbortController().signal);
  child.emit("spawn");
  expect(output.getMaxListeners()).toBe(1);

  const diagnostic = Buffer.from([0xff, 0, 0x0a, 0x80]);
  stderr.write(diagnostic);
  stderr.once("close", () => child.emit("close", failed ? 1 : 0));
  if (failed) {
    const error = new Error("broker stopped");
    child.emit("error", error);
    stderr.destroy();
    await expect(preparing).rejects.toBe(error);
  } else {
    child.emit("message", { type: "cold-prepared", results: [] });
    stderr.end();
    await expect(preparing).resolves.toEqual([]);
  }
  expect(output.read()).toEqual(diagnostic);
  expect(output.writableEnded).toBe(false);
  expect(warning).not.toHaveBeenCalled();
  for (const event of ["unpipe", "error", "close", "finish"]) {
    expect(output.listenerCount(event), event).toBe(1);
  }
  output.on("unpipe", () => {});
  expect(warning).toHaveBeenCalledWith(
    expect.objectContaining({ name: "MaxListenersExceededWarning" }),
  );
});
