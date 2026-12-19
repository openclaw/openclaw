import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import {
  createOpenClawAgentDatabasePathMatcher as createMatcher,
  isSameOpenClawAgentDatabasePath as samePath,
} from "./openclaw-agent-db.paths.js";

type ProbeOptions = { directory: string; left: string; right: string };
const probe = vi.hoisted(() => ({
  calls: 0,
  // Stands in for the directory's filesystem on pairs fs-safe would probe on disk.
  model: undefined as ((options: ProbeOptions) => boolean | undefined) | undefined,
}));

vi.mock("@openclaw/fs-safe/advanced", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@openclaw/fs-safe/advanced")>();
  return {
    ...actual,
    probePathSuffixAliasesSync: (...args: Parameters<typeof actual.probePathSuffixAliasesSync>) => {
      // A suffix compared with itself only runs fs-safe's validator; it is never a pair probe.
      const [options] = args;
      if (options.left === options.right) {
        return actual.probePathSuffixAliasesSync(...args);
      }
      probe.calls++;
      return probe.model ? probe.model(options) : actual.probePathSuffixAliasesSync(...args);
    },
  };
});

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
let stateDir: string;
beforeEach(() => {
  stateDir = fs.realpathSync(tempDirs.make("openclaw-missing-index-"));
  probe.model = undefined;
  probe.calls = 0;
});
const at = (...parts: string[]) => path.join(stateDir, ...parts);

it("indexes missing sibling agent databases without probing every pair", () => {
  fs.mkdirSync(at("agents"));
  const paths = Array.from({ length: 300 }, (_, index) =>
    at("agents", `agent-${index}`, "agent", "openclaw-agent.sqlite"),
  );
  const key = createMatcher().createIndex();
  expect(paths.map(key)).toEqual(paths);
  expect(probe.calls).toBe(0);
});

it("groups missing case and Unicode spellings as pairwise comparison does", () => {
  const names = [
    "worker.sqlite",
    "Worker.sqlite",
    "WORKER.sqlite",
    "other.sqlite",
    "Key.sqlite",
    "key.sqlite",
    "Key.sqlite",
    "café.sqlite",
    "café.sqlite",
    "CAFÉ.sqlite",
  ];
  const paths = names.map((name) => at("missing", name));
  for (const order of [paths, paths.toReversed()]) {
    const keys = order.map(createMatcher().createIndex());
    for (let left = 0; left < order.length; left++) {
      for (let right = left + 1; right < order.length; right++) {
        expect(keys[left] === keys[right], `${order[left]} / ${order[right]}`).toBe(
          samePath(order[left]!, order[right]!),
        );
      }
    }
  }
  expect(fs.readdirSync(stateDir)).toEqual([]);
});

// A directory on a filesystem that folds case and Unicode normalization, such as
// APFS, NTFS or vfat, which the Linux test volume does not.
const foldingFilesystem = ({ left, right }: ProbeOptions) =>
  left.normalize("NFC").toLowerCase() === right.normalize("NFC").toLowerCase();

it("maps case and Unicode aliases to the first spelling on a folding filesystem", () => {
  probe.model = foldingFilesystem;
  const names = [
    "worker.sqlite",
    "other.sqlite",
    "Worker.sqlite",
    "\u{212a}elvin.sqlite", // KELVIN SIGN, lowercases to ASCII k
    "kelvin.sqlite",
    "cafe\u0301.sqlite",
    "CAF\u00c9.sqlite",
    "WORKER.sqlite",
    "caf\u00e9.sqlite",
  ];
  const paths = names.map((name) => at("missing", name));
  for (const order of [paths, paths.toReversed()]) {
    const keys = order.map(createMatcher().createIndex());
    order.forEach((pathname, index) => {
      const first = order.find((candidate) =>
        foldingFilesystem({
          directory: stateDir,
          left: path.basename(candidate),
          right: path.basename(pathname),
        }),
      );
      expect(keys[index], pathname).toBe(first);
    });
    expect(new Set(keys).size).toBe(4);
  }
  expect(fs.readdirSync(stateDir)).toEqual([]);
});

it("keeps ordinary siblings off the probe while a folding alias still groups", () => {
  probe.model = foldingFilesystem;
  fs.mkdirSync(at("agents"));
  const key = createMatcher().createIndex();
  const siblings = Array.from({ length: 100 }, (_, index) => at("agents", `agent-${index}`, "db"));
  expect(siblings.map(key)).toEqual(siblings);
  expect(probe.calls).toBe(0);
  expect(key(at("agents", "AGENT-7", "db"))).toBe(siblings[7]);
  expect(probe.calls).toBe(1);
});

it("rejects a suffix fs-safe refuses as an equal-depth comparison always did", () => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  // fs-safe reads process.platform when it validates a suffix; a depth-1 suffix needs no
  // Windows path separator, so the real validator can run here.
  Object.defineProperty(process, "platform", { ...platform, value: "win32" });
  try {
    fs.mkdirSync(at("agents"));
    const reserved = at("agents", "CON");
    const ordinary = at("agents", "data");
    const deeper = at("agents", "other", "store.sqlite");
    expect(() => samePath(reserved, ordinary)).toThrow("Cannot determine whether database paths");
    for (const order of [
      [reserved, ordinary],
      [ordinary, reserved],
    ]) {
      expect(() => order.map(createMatcher().createIndex())).toThrow(
        "Cannot determine whether database paths",
      );
    }
    // Later ordinary siblings still meet the refused suffix, wherever it sits in the list.
    const siblings = Array.from({ length: 50 }, (_, index) => at("agents", `agent-${index}`));
    const key = createMatcher().createIndex();
    expect(key(siblings[0]!)).toBe(siblings[0]);
    expect(() => key(at("agents", "aux.sqlite"))).toThrow("Cannot determine");
    // A different depth never reached the validator, and still does not.
    expect([reserved, deeper].map(createMatcher().createIndex())).toEqual([reserved, deeper]);
    expect(samePath(reserved, deeper)).toBe(false);
    // Ordinary ASCII siblings stay off the pair probe.
    probe.calls = 0;
    const clean = createMatcher().createIndex();
    expect(siblings.map(clean)).toEqual(siblings);
    expect(probe.calls).toBe(0);
  } finally {
    Object.defineProperty(process, "platform", platform);
  }
});

it("surfaces a failed inspection of a case variant and retries it", () => {
  probe.model = () => undefined;
  const key = createMatcher().createIndex();
  const first = at("missing", "worker.sqlite");
  const variant = at("missing", "Worker.sqlite");
  const unrelated = at("missing", "other.sqlite");
  expect(key(first)).toBe(first);
  expect(() => key(variant)).toThrow("Cannot determine whether database paths alias");
  expect(key(unrelated)).toBe(unrelated);
  probe.model = foldingFilesystem;
  expect(key(variant)).toBe(first);
  expect(fs.readdirSync(stateDir)).toEqual([]);
});
