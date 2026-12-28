import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { useAutoCleanupTempDirTracker } from "openclaw/plugin-sdk/test-env";
import { afterEach, describe, expect, it } from "vitest";
import {
  createTestRuntime,
  pathResolveCommand,
  pathSetCommand,
  stderrText,
  stdoutText,
} from "./cli.test-support.js";

const JSONC_INPUT_LIMIT_BYTES = 16 * 1024 * 1024;

describe("openclaw path CLI input limits", () => {
  const tempDirs = useAutoCleanupTempDirTracker(afterEach);

  it("keeps JSONL appends within the readable UTF-8 byte limit", async () => {
    const cwd = tempDirs.make("oc-path-cli-");
    const filePath = join(cwd, "events.jsonl");
    const exactFit = '"é"';
    const record = Buffer.from(exactFit + "\n");
    const before = Buffer.alloc(JSONC_INPUT_LIMIT_BYTES - record.length, 0x20);
    before.write("0\n", before.length - 2);
    writeFileSync(filePath, before);
    const target = "oc://events.jsonl/+";

    for (const dryRun of [false, true]) {
      const rt = createTestRuntime();
      await pathSetCommand(target, '"漢"', { cwd, json: true, dryRun }, rt);
      expect(rt.exitCode).toBe(1);
      expect(JSON.parse(stdoutText(rt))).toMatchObject({
        ok: false,
        error: { type: "cli_error", code: "OC_PATH_OUTPUT_TOO_LARGE" },
      });
      expect(readFileSync(filePath).equals(before)).toBe(true);
    }

    const rt = createTestRuntime();
    await pathSetCommand(target, exactFit, { cwd, json: true }, rt);
    expect(rt.exitCode).toBe(0);
    expect(JSON.parse(stdoutText(rt))).toMatchObject({
      ok: true,
      bytesWritten: JSONC_INPUT_LIMIT_BYTES,
    });
    expect(readFileSync(filePath).subarray(-record.length)).toEqual(record);
  });

  it("preserves the JSONC size refusal when read-only decoding expands invalid UTF-8", async () => {
    const workspaceDir = tempDirs.make("oc-path-cli-");
    const filePath = join(workspaceDir, "gateway.jsonc");
    const before = Buffer.alloc(Math.floor(JSONC_INPUT_LIMIT_BYTES / 3) + 1, 0xff);
    writeFileSync(filePath, before);
    expect(before.length).toBeLessThan(JSONC_INPUT_LIMIT_BYTES);
    const rt = createTestRuntime();
    await pathResolveCommand("oc://gateway.jsonc/value", { cwd: workspaceDir, json: true }, rt);

    expect(rt.exitCode).toBe(2);
    expect(stderrText(rt)).toBe("");
    expect(JSON.parse(stdoutText(rt))).toEqual({
      ok: false,
      error: {
        type: "cli_error",
        code: "OC_JSONC_INPUT_TOO_LARGE",
        message: `input exceeds MAX_JSONC_INPUT_BYTES (${JSONC_INPUT_LIMIT_BYTES} bytes; got ${before.length * 3})`,
      },
    });
    expect(readFileSync(filePath)).toEqual(before);
  });
});
