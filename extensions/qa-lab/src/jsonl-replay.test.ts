// Qa Lab tests cover jsonl replay plugin behavior.
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { inspectJsonlReplayFixtures } from "./jsonl-replay.js";
import { createTempDirHarness } from "./temp-dir.test-helper.js";

const tempDirs = createTempDirHarness();

afterEach(async () => {
  await tempDirs.cleanup();
});

describe("jsonl replay", () => {
  it("counts user turns while ignoring system, tool-only, empty, and malformed rows", async () => {
    const transcriptDir = await tempDirs.makeTempDir("jsonl-replay-");
    await fs.writeFile(
      path.join(transcriptDir, "turns.jsonl"),
      [
        `{"message":{"role":"system","content":"System setup"}}`,
        `{"message":{"role":"tool","content":"tool-only prelude"}}`,
        `{"message":{"role":"user","content":"   "}}`,
        `{not-json`,
        `{"message":{"role":"assistant","content":"Ready."}}`,
        `{"message":{"role":"user","content":["  Plan  ",null,0,{"type":"text","text":"the release","content":"ignored fallback"},{"type":"tool_result","text":"ignored text","content":"ignored"}]}}`,
        `{"role":"user","content":[{"type":"input_text","text":"Check the follow-up"}]}`,
      ].join("\n"),
      "utf8",
    );
    const result = await inspectJsonlReplayFixtures(transcriptDir);
    expect(result.transcripts).toHaveLength(1);
    expect(result.transcripts[0]?.userTurnCount).toBe(2);
  });
});
