import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import {
  createOpenClawAgentDatabasePathMatcher as createMatcher,
  isSameOpenClawAgentDatabasePath as samePath,
} from "./openclaw-agent-db.paths.js";

const probe = vi.hoisted(() => ({ calls: 0 }));

vi.mock("@openclaw/fs-safe/advanced", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@openclaw/fs-safe/advanced")>();
  return {
    ...actual,
    probePathSuffixAliasesSync: (...args: Parameters<typeof actual.probePathSuffixAliasesSync>) => {
      probe.calls++;
      return actual.probePathSuffixAliasesSync(...args);
    },
  };
});

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
let stateDir: string;
beforeEach(() => {
  stateDir = fs.realpathSync(tempDirs.make("openclaw-missing-index-"));
});
const at = (...parts: string[]) => path.join(stateDir, ...parts);

it("indexes missing sibling agent databases without probing every pair", () => {
  fs.mkdirSync(at("agents"));
  const paths = Array.from({ length: 300 }, (_, index) =>
    at("agents", `agent-${index}`, "agent", "openclaw-agent.sqlite"),
  );
  const key = createMatcher().createIndex();
  probe.calls = 0;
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
