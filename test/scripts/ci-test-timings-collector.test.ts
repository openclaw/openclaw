import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

it.skipIf(process.platform === "win32").each(["", '{"total_count":'])(
  "retries an incomplete metadata response before applying contributor admission: %j",
  (response) => {
    const root = tempDirs.make("ci-timing-collector-");
    const requests = path.join(root, "requests");
    const capture = path.join(root, "capture.jsonl");
    const gh = path.join(root, "gh");
    writeFileSync(
      gh,
      [
        `#!${process.execPath}`,
        'const fs = require("node:fs");',
        'if (process.argv.includes("--help")) {',
        '  console.log("--allow-escape-sequences");',
        "} else {",
        "  const retried = fs.existsSync(process.env.REQUESTS);",
        '  fs.appendFileSync(process.env.REQUESTS, "metadata\\n");',
        "  process.stdout.write(retried ? JSON.stringify({total_count: 0, workflow_runs: []}) : process.env.RESPONSE);",
        "}",
      ].join("\n"),
    );
    chmodSync(gh, 0o755);
    const result = spawnSync(
      process.execPath,
      ["scripts/ci-refit-test-timings.mjs", "--runs", "1", "--capture", capture],
      {
        env: {
          ...process.env,
          OPENCLAW_GH_BIN: "",
          PATH: `${root}${path.delimiter}${process.env.PATH ?? ""}`,
          REQUESTS: requests,
          RESPONSE: response,
        },
        encoding: "utf8",
        timeout: 15_000,
      },
    );
    expect(result.status, result.stderr).toBe(1);
    expect(result.stderr).toContain("Found 0 independent main compact contributors");
    expect(readFileSync(requests, "utf8")).toBe("metadata\nmetadata\n");
    expect(existsSync(capture)).toBe(false);
  },
);
