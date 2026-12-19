import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../../test/helpers/temp-dir.js";
import { resolveThreadImport } from "./thread-import.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const scope = { channel: "sample", account: "work", target: "parent" };

describe("thread import files", () => {
  it("reads a bounded snapshot only for its named scope and forwards just the entries", () => {
    const snapshot = path.join(tempDirs.make("openclaw-thread-import-"), "topics.json");
    const options = { ...scope, snapshot };
    const data = {
      channel: scope.channel,
      accountId: scope.account,
      parent: scope.target,
      threads: [{ id: 42, name: "Builds" }],
    };
    fs.writeFileSync(snapshot, JSON.stringify(data));
    expect(resolveThreadImport(options)).toEqual({
      ...scope,
      threadImport: { entries: [{ id: "42", name: "Builds" }], apply: false },
    });
    for (const mismatch of [{ channel: "other" }, { target: "other" }, { account: "other" }]) {
      expect(() => resolveThreadImport({ ...options, ...mismatch, apply: true })).toThrow(
        /must match/,
      );
    }
    for (const invalid of [
      { ...data, extra: true },
      { ...data, threads: [] },
      { ...data, threads: Array.from({ length: 101 }, () => ({ id: 1 })) },
      { ...data, threads: [{ id: 0 }] },
      { ...data, threads: [{ id: 42, name: "x".repeat(129) }] },
    ]) {
      fs.writeFileSync(snapshot, JSON.stringify(invalid));
      expect(() => resolveThreadImport(options)).toThrow();
    }
    fs.writeFileSync(snapshot, " ".repeat(256 * 1024) + JSON.stringify(data));
    expect(() => resolveThreadImport(options)).toThrow();
    expect(() => resolveThreadImport({ ...options, snapshot: path.dirname(snapshot) })).toThrow();
  });

  it.each([
    ["malformed JSON", '{"channel":"private-value",', /--snapshot.*UTF-8 JSON/],
    ["invalid UTF-8", Buffer.from([0xff]), /--snapshot.*UTF-8 JSON/],
    ["oversized file", "x".repeat(256 * 1024 + 1), /256 KiB.*--snapshot/],
  ] as const)("explains %s without exposing file contents", (_name, content, message) => {
    const snapshot = path.join(tempDirs.make("openclaw-thread-import-"), "topics.json");
    fs.writeFileSync(snapshot, content);
    expect(() => resolveThreadImport({ ...scope, snapshot })).toThrow(
      expect.objectContaining({
        name: "ExpectedCliError",
        message: expect.stringMatching(message),
        machineOutput: expect.not.stringContaining("private-value"),
      }),
    );
  });

  it.each([
    ["threads", Array.from({ length: 101 }, () => ({ id: "42" })), "1 to 100"],
    ["threads.0.id", [{ id: 0 }], "positive integer"],
    ["threads.0.name", [{ id: "42", name: "x".repeat(129) }], "1 to 128"],
  ] as const)("points to the invalid --snapshot field %s", (field, threads, guidance) => {
    const snapshot = path.join(tempDirs.make("openclaw-thread-import-"), "topics.json");
    fs.writeFileSync(
      snapshot,
      JSON.stringify({
        channel: scope.channel,
        accountId: scope.account,
        parent: scope.target,
        threads,
      }),
    );
    expect(() => resolveThreadImport({ ...scope, snapshot, apply: true })).toThrow(
      expect.objectContaining({
        name: "ExpectedCliError",
        message: expect.stringContaining(`--snapshot (${field})`),
        machineOutput: expect.stringContaining(guidance),
      }),
    );
  });

  it("explains the topic limit for repeated flags", () => {
    expect(() =>
      resolveThreadImport({ ...scope, topic: Array.from({ length: 101 }, () => "42") }),
    ).toThrow(
      expect.objectContaining({
        name: "ExpectedCliError",
        message: expect.stringMatching(/1 to 100.*--topic/),
      }),
    );
  });

  it("requires one source and keeps --apply and --dry-run mutually exclusive", () => {
    expect(() =>
      resolveThreadImport({ ...scope, topic: ["42"], apply: true, dryRun: true }),
    ).toThrow(/Omit both --apply and --dry-run/);
    for (const invalid of [
      {},
      { topic: ["42"], snapshot: "topics.json" },
      { topic: ["42"], account: "" },
    ]) {
      expect(() => resolveThreadImport({ ...scope, ...invalid })).toThrow();
    }
  });
});
