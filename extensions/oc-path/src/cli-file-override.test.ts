import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { useAutoCleanupTempDirTracker } from "openclaw/plugin-sdk/test-env";
import { afterEach, describe, expect, it } from "vitest";
import {
  createTestRuntime,
  pathFindCommand,
  pathResolveCommand,
  pathSetCommand,
  stdoutText,
} from "./cli.test-support.js";

describe("openclaw path file overrides", () => {
  const tempDirs = useAutoCleanupTempDirTracker(afterEach);

  it("uses the override's format to read and edit an extensionless address", async () => {
    const file = join(tempDirs.make("oc-path-cli-"), "settings.json");
    writeFileSync(file, '{"count":1}');
    const options = { file, json: true };
    const resolved = createTestRuntime();
    await pathResolveCommand("oc://alias/count", options, resolved);
    expect(resolved.exitCode).toBe(0);
    expect(JSON.parse(stdoutText(resolved)).match.valueText).toBe("1");

    const found = createTestRuntime();
    await pathFindCommand("oc://alias/*", options, found);
    expect(found.exitCode).toBe(0);
    expect(JSON.parse(stdoutText(found)).matches[0].path).toBe("oc://alias/count");

    const edited = createTestRuntime();
    await pathSetCommand("oc://alias/count", "2", { ...options, valueJson: true }, edited);
    expect(edited.exitCode).toBe(0);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ count: 2 });
  });

  it("keeps the format specified by the address when the override has another extension", async () => {
    const file = join(tempDirs.make("oc-path-cli-"), "snapshot.md");
    writeFileSync(file, '{"count":1}');
    const rt = createTestRuntime();
    await pathResolveCommand("oc://settings.json/count", { file, json: true }, rt);
    expect(rt.exitCode).toBe(0);
    expect(JSON.parse(stdoutText(rt)).match.valueText).toBe("1");
  });
});
