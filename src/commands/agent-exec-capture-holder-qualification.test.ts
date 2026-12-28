import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { acquireSqliteStagingToken } from "../infra/sqlite-staging-token.js";
import { retainPluginSourceCaptureInstance } from "../plugins/plugin-source-capture-directory.js";
import { observeExecCaptureHolder } from "./agent-exec-capture-holder-qualification.js";
import { markExecCaptureHolder, observeExecCleanup } from "./agent-exec-cleanup-qualification.js";

const dirs = useAutoCleanupTempDirTracker(afterEach);
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});
const born = "133014551234567890";

it("binds one busy leaf to the still-live capture and separates a reused process ID", async () => {
  const root = await fs.realpath(dirs.make("exec-capture-holder-"));
  const token = retainPluginSourceCaptureInstance(root, "state");
  const generation = path.dirname(path.dirname(token.createDirectory()));
  const file = path.join(generation, "owner.sqlite");
  const calls: object[] = [];
  const observer = await observeExecCaptureHolder(root, async (input) => {
    calls.push(input);
    const owner = { pid: process.pid, born };
    return { known: [owner], holders: [owner, { ...owner, born: "133014551234567891" }] };
  });
  try {
    expect(() => acquireSqliteStagingToken(generation, "reclaim")).toThrow();
    const result = await observer.inspect(file, Date.now() + 10_000);
    expect(calls).toContainEqual({
      mode: "leaf-holder",
      pids: [process.pid],
      files: [file, file + "-journal"],
      leaf: "database",
    });
    expect(result).toMatchObject({
      status: "leaf-listed",
      leaf: "database",
      worker: 1,
      broker: 0,
      unknown: 1,
      localReferences: 1,
    });
    const nonce = "0123456789ab";
    vi.stubEnv("OPENCLAW_TEST_EXEC_CLEANUP_RECEIPT", nonce);
    const sink = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    markExecCaptureHolder(result);
    const raw = sink.mock.calls.map(([text]) => String(text)).join("");
    const received = observeExecCleanup(nonce);
    for (const char of raw) {
      received.consume(char);
    }
    expect(received.receipt().captureHolder).toEqual(result);
    expect(raw).not.toContain(generation);
    expect(raw).not.toContain(born);
  } finally {
    observer.close();
    await token.releaseAsync();
  }
  await expect(fs.stat(generation)).rejects.toMatchObject({ code: "ENOENT" });
});

it("refuses a changed file identity, a missing pair, an outside path and an expired observation", async () => {
  const root = await fs.realpath(dirs.make("exec-capture-witness-"));
  const dir = path.join(root, "tmp", "plugin-captures", "12345678-1234-1234-1234-123456789abc");
  await fs.mkdir(dir, { recursive: true });
  const file = path.join(dir, "owner.sqlite");
  const journal = file + "-journal";
  await fs.writeFile(file, "");
  await fs.writeFile(journal, "");
  const read = vi.fn(async (input: object) => {
    if ("files" in input) {
      await fs.rename(journal, journal + ".original");
      await fs.writeFile(journal, "");
    }
    return { known: [{ pid: process.pid, born }], holders: [{ pid: process.pid, born }] };
  });
  const witness = await observeExecCaptureHolder(root, read);
  try {
    expect((await witness.inspect(file, Date.now() + 10_000)).status).toBe("unverified");
    expect(read).toHaveBeenCalledOnce();
    read.mockClear();
    expect((await witness.inspect(file, Date.now() - 1)).status).toBe("unavailable");
    await fs.unlink(journal);
    expect((await witness.inspect(file, Date.now() + 10_000)).status).toBe("unverified");
    expect(
      (await witness.inspect(path.join(root, "outside.sqlite"), Date.now() + 10_000)).status,
    ).toBe("unverified");
    expect(read).not.toHaveBeenCalled();
  } finally {
    witness.close();
  }
});
