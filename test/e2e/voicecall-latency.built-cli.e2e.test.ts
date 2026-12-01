import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { runCliProcessChild } from "../../src/cli/cli-process-child.test-helpers.js";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

it("distinguishes a missing custom latency log from an empty log and recovers at the same path", async () => {
  const root = tempDirs.make("openclaw-voicecall-latency-");
  const configPath = path.join(root, "openclaw.json");
  fs.writeFileSync(
    configPath,
    JSON.stringify({
      plugins: { allow: ["voice-call"], entries: { "voice-call": { enabled: true } } },
    }),
  );
  const file = "samples.jsonl";
  const filePath = path.join(root, file);
  const run = () =>
    runCliProcessChild({
      nodeArgs: [
        path.resolve("dist/entry.js"),
        "voicecall",
        "latency",
        "--file",
        file,
        "--last",
        "1",
      ],
      cwd: root,
      env: {
        PATH: path.dirname(process.execPath),
        HOME: root,
        USERPROFILE: root,
        OPENCLAW_HOME: root,
        OPENCLAW_STATE_DIR: path.join(root, "state"),
        OPENCLAW_CONFIG_PATH: configPath,
        OPENCLAW_NO_RESPAWN: "1",
        NODE_DISABLE_COMPILE_CACHE: "1",
        NO_COLOR: "1",
      },
    });

  const missing = await run();
  fs.writeFileSync(filePath, "");
  const empty = await run();
  fs.writeFileSync(filePath, '{"metadata":{"lastTurnLatencyMs":320,"lastTurnListenWaitMs":170}}\n');
  const corrected = await run();

  expect(missing.code, missing.stdout).toBe(1);
  const message = "Voice-call log not found: samples.jsonl";
  expect(missing.signal).toBeNull();
  expect(missing.stderr).toBe(message + "\n");
  expect(JSON.parse(missing.stdout)).toEqual({ ok: false, error: { type: "cli_error", message } });

  expect(empty).toMatchObject({ code: 0, signal: null, stderr: "" });
  expect(JSON.parse(empty.stdout)).toMatchObject({
    recordsScanned: 0,
    turnLatency: { count: 0 },
    listenWait: { count: 0 },
  });
  expect(corrected).toMatchObject({ code: 0, signal: null, stderr: "" });
  expect(JSON.parse(corrected.stdout)).toMatchObject({
    recordsScanned: 1,
    turnLatency: { count: 1, avgMs: 320 },
    listenWait: { count: 1, avgMs: 170 },
  });
});
