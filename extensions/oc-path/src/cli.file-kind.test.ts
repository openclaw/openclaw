/**
 * `openclaw path` verbs take the file format from the address (`oc://a.json/x`)
 * or, when the address omits an extension, from the file named by `--file`.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createTestRuntime, pathResolveCommand, stdoutText } from "./cli.test-support.js";

describe("openclaw path CLI with --file", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function jsonFixture() {
    const workspaceDir = mkdtempSync(join(tmpdir(), "oc-path-file-kind-"));
    dirs.push(workspaceDir);
    const filePath = join(workspaceDir, "sample.json");
    writeFileSync(filePath, '{"count":1}', "utf-8");
    return { workspaceDir, filePath };
  }

  it("uses the --file extension when the address omits a format", async () => {
    const { workspaceDir, filePath } = jsonFixture();
    const rt = createTestRuntime();
    await pathResolveCommand(
      "oc://alias/count",
      { cwd: workspaceDir, file: filePath, json: true },
      rt,
    );
    expect(rt.exitCode).toBe(0);
    expect(JSON.parse(stdoutText(rt))).toMatchObject({
      resolved: true,
      match: { kind: "leaf", valueText: "1" },
    });
  });
});
