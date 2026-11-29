import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { useAutoCleanupTempDirTracker } from "openclaw/plugin-sdk/test-env";
import { afterEach, expect, it } from "vitest";
import { createTestRuntime, pathSetCommand, stderrText, stdoutText } from "./cli.test-support.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

it("rejects insertion of an existing quoted frontmatter key without changing the file", async () => {
  const cwd = tempDirs.make("oc-path-cli-");
  const filePath = join(cwd, "note.md");
  const before = Buffer.from('---\r\n"title": original\r\n---\r\nBody\r\n', "utf8");
  writeFileSync(filePath, before);
  const rt = createTestRuntime();

  await pathSetCommand("oc://note.md/[frontmatter]/+title", "new", { cwd, json: true }, rt);

  expect(rt.exitCode).toBe(1);
  expect(stderrText(rt)).toBe("");
  expect(JSON.parse(stdoutText(rt))).toEqual({
    ok: false,
    reason: "type-mismatch",
    detail: "frontmatter key 'title' already exists; use set, not insert",
  });
  expect(readFileSync(filePath)).toEqual(before);
});
