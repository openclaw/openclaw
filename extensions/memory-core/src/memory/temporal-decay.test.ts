import fs from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { createMemoryCoreTestHarness } from "../test-helpers.js";
import { applyTemporalDecayToHybridResults, resolveTemporalQueryIntent } from "./temporal-decay.js";

const DAY_MS = 86_400_000;
const NOW_MS = Date.UTC(2026, 1, 10);
const { createTempWorkspace } = createMemoryCoreTestHarness();
const selective = { path: "notes", pattern: "stable/**/*.md", evergreen: true };
const notePaths = ["notes/stable/topic.md", "notes/dated/topic.md"];
const dated = ["memory/2026-01-11.md"];
const memoryPolicy = { path: "memory", evergreen: true };
const sessions = ["sessions/main/note.jsonl"];
const sessionPolicy = { path: "sessions", evergreen: true };

it.each([
  [notePaths, 30, [1, 0.5], selective, "memory", undefined, false],
  [notePaths, 0, [1, 0.5], selective, "memory", 30, false],
  [["MEMORY.md"], 90, [1], undefined, "memory", 90, false],
  [dated, 90, [0.5], memoryPolicy, "memory", 90, false],
  [dated, 90, [0.5], memoryPolicy, "memory", 90, true],
  [sessions, 90, [1], sessionPolicy, "sessions", undefined, false],
  [sessions, 90, [0.5], sessionPolicy, "sessions", 30, false],
] as const)(
  "ranks %j with filesystem age %s and expected scores %j",
  async (files, age, expected, extraPath, source, indexedAge, absolute) => {
    const workspaceDir = await createTempWorkspace("openclaw-temporal-decay-");
    for (const file of files) {
      const filename = path.join(workspaceDir, file);
      await fs.mkdir(path.dirname(filename), { recursive: true });
      await fs.writeFile(filename, "memory\n");
      const mtime = new Date(NOW_MS - age * DAY_MS);
      await fs.utimes(filename, mtime, mtime);
    }
    const results = files.map((file) => ({
      path: absolute ? path.join(workspaceDir, file) : file,
      score: 1,
      source,
    }));
    const mtimes = new Map(
      results.map((entry) => [
        entry.path,
        indexedAge === undefined ? undefined : NOW_MS - indexedAge * DAY_MS,
      ]),
    );
    const ranked = await applyTemporalDecayToHybridResults({
      results,
      workspaceDir,
      extraPaths: extraPath ? [extraPath] : undefined,
      temporalDecay: { enabled: true, halfLifeDays: 30 },
      nowMs: NOW_MS,
      memorySourceMtimes: source === "memory" && indexedAge !== undefined ? mtimes : undefined,
      sessionSourceMtimes: source === "sessions" ? mtimes : undefined,
    });
    for (const [index, score] of expected.entries()) {
      expect(ranked[index]?.score).toBeCloseTo(score, 2);
    }
  },
);

it.each([
  ["What happened with the Vault DNS retarget?", "historical"],
  ["Why did the old gateway cutover fail?", "historical"],
  ["When did we first install the embedding service?", "historical"],
  ["What did the 2026-08-15 note record?", "historical"],
  ["What was the historical prototype before its current deployment?", "historical"],
  ["Which machine currently hosts it rather than the old placement?", "current"],
  ["What is the current cutover plan?", "current"],
  ["What is the current 2026 production route?", "current"],
  ["Did we configure the current production route?", "current"],
  ["How old is the current machine?", "current"],
  ["What is the latest production route?", "current"],
  ["Find the incident response checklist", "unspecified"],
  ["Who owned production on 2024-05-12?", "historical"],
  ["Show the deployment notes from last week", "historical"],
  ["Who owned production during the incident?", "historical"],
  ["What happened during the outage?", "historical"],
  ["What should we do during the outage?", "unspecified"],
  ["What should we do during the 2027 migration?", "unspecified"],
  ["Which checks must pass during the migration?", "unspecified"],
  ["How do I import historical data?", "unspecified"],
  ["Which alerts should I watch during the rollout today?", "current"],
  ["Which alerts should I watch during the 2026 rollout today?", "current"],
  ["What should I check before deploying?", "unspecified"],
  ["What should I check first before deploying?", "unspecified"],
  ["RFC 1918 address allocation", "unspecified"],
  ["What are the latest shell history settings?", "current"],
  ["How do I enable history expansion in Bash?", "unspecified"],
  ["Previous page keyboard shortcut", "unspecified"],
  ["Explain cognitive sovereignty", "unspecified"],
] as const)("classifies explicit temporal intent in %j", (query, expected) => {
  expect(resolveTemporalQueryIntent(query)).toBe(expected);
});

it("bounds synchronous temporal classification for oversized search text", () => {
  const oversized = "lookup ".repeat(700);

  expect(resolveTemporalQueryIntent(`${oversized}what happened?`)).toBe("unspecified");
  expect(resolveTemporalQueryIntent(`what happened? ${oversized}`)).toBe("historical");
});

it("disables now-relative decay only for explicit historical queries", async () => {
  const results = [{ path: "memory/2026-01-11.md", score: 1, source: "memory" }];
  const rank = async (temporalQueryIntent: "current" | "historical" | "unspecified") =>
    await applyTemporalDecayToHybridResults({
      results,
      temporalDecay: { enabled: true, halfLifeDays: 30 },
      temporalQueryIntent,
      nowMs: NOW_MS,
    });

  expect((await rank("historical"))[0]?.score).toBe(1);
  expect((await rank("current"))[0]?.score).toBeCloseTo(0.5, 5);
  expect((await rank("unspecified"))[0]?.score).toBeCloseTo(0.5, 5);
});
