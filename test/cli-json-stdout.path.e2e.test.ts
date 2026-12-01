import "../src/test-utils/prepare-compiled-subprocesses.js";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { writeJson } from "./cli-json-stdout-contract.test-support.js";
import { runBuiltCli } from "./cli-json-stdout.test-support.js";
import { useAutoCleanupTempDirTracker } from "./helpers/temp-dir.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

it.each(["resolve", "find"])(
  "path %s reports a missing document and recovers on retry",
  async (verb) => {
    const scratch = path.resolve(".artifacts");
    await fs.mkdir(scratch, { recursive: true });
    const home = tempDirs.make("path-cli-", scratch);
    const configPath = path.join(home, "openclaw.json");
    await writeJson(configPath, {
      plugins: {
        allow: ["oc-path"],
        slots: { memory: "none" },
        entries: { "oc-path": { enabled: true } },
      },
    });
    const filePath = path.join(home, "shipping guide.md");
    const ocPath =
      verb === "resolve"
        ? "oc://guide.md/shipping/owner/owner"
        : 'oc://"shipping guide.md"/shipping/*/owner';
    const selection = verb === "resolve" ? ["--file", filePath] : ["--cwd", home];
    const run = (mode: "--json" | "--human") =>
      runBuiltCli(
        home,
        ["path", verb, ocPath, ...selection, mode],
        { OPENCLAW_CONFIG_PATH: configPath, OPENCLAW_STATE_DIR: path.join(home, "state") },
        { inheritEnvironment: false },
      );

    const missing = run("--json");
    expect(missing.status, missing.stderr).toBe(1);
    const message = `File not found. Check the file path and retry: ${filePath}`;
    expect(JSON.parse(missing.stdout)).toEqual({
      ok: false,
      error: { type: "cli_error", code: "OC_PATH_FILE_NOT_FOUND", message },
    });
    expect(missing.stderr).toBe("");

    const human = run("--human");
    expect(human.status, human.stderr).toBe(1);
    expect(human.stdout).toBe("");
    expect(human.stderr).toBe(`OC_PATH_FILE_NOT_FOUND: ${message}\n`);

    await fs.writeFile(filePath, "# Guide\n\n## Shipping\n- owner: Team Example\n");
    const retry = run("--json");
    expect(retry.status, retry.stderr).toBe(0);
    expect(retry.stderr).toBe("");
    const match = { kind: "leaf", valueText: "Team Example", leafType: "string", line: 4 };
    if (verb === "resolve") {
      expect(JSON.parse(retry.stdout)).toEqual({ resolved: true, ocPath, match });
    } else {
      expect(JSON.parse(retry.stdout)).toEqual({
        pattern: ocPath,
        count: 1,
        matches: [{ path: 'oc://"shipping guide.md"/shipping/owner/owner', match }],
      });
    }
  },
);
