import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { zstdDecompressSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import {
  writeRuntimeArchiveArtifacts,
  type RuntimeArchiveArtifactInput,
} from "./runtime-archive-artifacts.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

function archiveInput(): RuntimeArchiveArtifactInput {
  return {
    outputDir: path.join(tempDirs.make("runtime-archive-"), "archives"),
    agentId: "agent-1",
    sessionId: "private/session",
    sessionKey: "agent:agent-1:private",
    runId: "private/run",
    firstSeq: 9,
    lastSeq: 11,
    firstTs: "2026-01-02T23:59:59.000Z",
    lastTs: "2026-01-03T00:00:00.000Z",
    lines: ['{  "message":"雪", "type":"prompt.submitted" }', '{"type":"session.ended"}'],
  };
}

describe("writeRuntimeArchiveArtifacts", () => {
  it("round-trips original bytes with a deterministic manifest and private, opaque paths", async () => {
    const input = archiveInput();
    const first = await writeRuntimeArchiveArtifacts(input);
    expect(first.archiveKey).toMatch(/^[\da-f]{64}$/);
    const archiveDir = path.join(input.outputDir, "agent-1", "2026", "01", "02", first.archiveKey);
    expect(await fs.realpath(archiveDir)).toBe(path.dirname(first.dataPath));
    expect((await fs.readdir(archiveDir)).toSorted()).toEqual([
      "events.jsonl.zst",
      "manifest.json",
    ]);

    const compressed = await fs.readFile(first.dataPath);
    const raw = zstdDecompressSync(compressed);
    const manifestBytes = await fs.readFile(first.manifestPath);
    expect(raw.toString("utf8")).toBe(
      '{  "message":"雪", "type":"prompt.submitted" }\n{"type":"session.ended"}\n',
    );
    expect(JSON.parse(manifestBytes.toString("utf8"))).toEqual({
      schemaVersion: 1,
      archiveKey: first.archiveKey,
      agentId: input.agentId,
      sessionId: input.sessionId,
      sessionKey: input.sessionKey,
      runId: input.runId,
      firstSeq: 9,
      lastSeq: 11,
      firstTs: input.firstTs,
      lastTs: input.lastTs,
      eventCount: 2,
      rawBytes: raw.length,
      compressedBytes: compressed.length,
      rawSha256: createHash("sha256").update(raw).digest("hex"),
      compressedSha256: createHash("sha256").update(compressed).digest("hex"),
      dataFile: "events.jsonl.zst",
      compression: "zstd",
    });

    if (process.platform !== "win32") {
      for (const directory of [
        input.outputDir,
        path.join(input.outputDir, input.agentId),
        archiveDir,
      ]) {
        expect((await fs.stat(directory)).mode & 0o777).toBe(0o700);
      }
      for (const file of [first.dataPath, first.manifestPath]) {
        expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
      }
    }

    expect(await writeRuntimeArchiveArtifacts(input)).toEqual(first);
    const second = await writeRuntimeArchiveArtifacts({
      ...input,
      outputDir: archiveInput().outputDir,
    });
    expect(await fs.readFile(second.dataPath)).toEqual(compressed);
    expect(await fs.readFile(second.manifestPath)).toEqual(manifestBytes);
  });

  it("resumes data-only publication without replacing the data and rejects a changed revision", async () => {
    const input = { ...archiveInput(), sessionKey: null, runId: null };
    const first = await writeRuntimeArchiveArtifacts(input);
    const original = await fs.stat(first.dataPath);
    await fs.unlink(first.manifestPath);

    const changed = { ...input, lines: input.lines.toReversed() };
    await expect(writeRuntimeArchiveArtifacts(changed)).rejects.toThrow(/archive conflict/);
    await expect(fs.stat(first.manifestPath)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await writeRuntimeArchiveArtifacts(input)).toEqual(first);
    expect((await fs.stat(first.dataPath)).ino).toBe(original.ino);

    const next = await writeRuntimeArchiveArtifacts({ ...input, lastSeq: input.lastSeq + 1 });
    expect(next.archiveKey).not.toBe(first.archiveKey);
  });

  it.each(["dataPath", "manifestPath"] as const)("rejects tampering with %s", async (file) => {
    const input = archiveInput();
    const first = await writeRuntimeArchiveArtifacts(input);
    const bytes = await fs.readFile(first[file]);
    bytes.writeUInt8(bytes.readUInt8() ^ 1);
    await fs.writeFile(first[file], bytes);

    await expect(writeRuntimeArchiveArtifacts(input)).rejects.toThrow(/archive conflict/);
    expect(await fs.readFile(first[file])).toEqual(bytes);
  });

  it("reports a committed manifest whose data disappeared instead of silently replacing it", async () => {
    const input = archiveInput();
    const first = await writeRuntimeArchiveArtifacts(input);
    await fs.unlink(first.dataPath);
    await expect(writeRuntimeArchiveArtifacts(input)).rejects.toThrow(/archive conflict/);
    await expect(fs.stat(first.dataPath)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("does not permit traversal or a symlinked archive branch", async () => {
    const input = archiveInput();
    await expect(writeRuntimeArchiveArtifacts({ ...input, agentId: "../escape" })).rejects.toThrow(
      /agent ID/,
    );
    await expect(writeRuntimeArchiveArtifacts({ ...input, lines: ["{}\n{}"] })).rejects.toThrow(
      /JSONL/,
    );
    await expect(writeRuntimeArchiveArtifacts({ ...input, firstTs: "2026/01/02" })).rejects.toThrow(
      /time bounds/,
    );
    await expect(fs.stat(input.outputDir)).rejects.toMatchObject({ code: "ENOENT" });
    await fs.mkdir(input.outputDir, { mode: 0o700 });
    const target = tempDirs.make("runtime-archive-symlink-");
    await fs.symlink(target, path.join(input.outputDir, input.agentId), "junction");
    await expect(writeRuntimeArchiveArtifacts(input)).rejects.toThrow();
    expect(await fs.readdir(target)).toEqual([]);
  });

  it("admits only one content when two publishers race for a revision", async () => {
    const input = archiveInput();
    const other = { ...input, lines: ['{"other":true}', ...input.lines.slice(1)] };
    const results = await Promise.allSettled([
      writeRuntimeArchiveArtifacts(input),
      writeRuntimeArchiveArtifacts(other),
    ]);
    expect(results.map((result) => result.status).toSorted()).toEqual(["fulfilled", "rejected"]);
    const [winner, loser] = results[0].status === "fulfilled" ? [input, other] : [other, input];
    await expect(writeRuntimeArchiveArtifacts(winner)).resolves.toBeDefined();
    await expect(writeRuntimeArchiveArtifacts(loser)).rejects.toThrow(/archive conflict/);
  });
});
