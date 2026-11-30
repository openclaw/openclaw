import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import { resolveTestNodeExecPath } from "../../src/test-utils/node-process.js";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const directories = useAutoCleanupTempDirTracker(afterEach);
const node = resolveTestNodeExecPath();
const command = path.resolve("scripts/e2e/lib/upgrade-survivor/assertions.mjs");
const runId = "00000000-0000-4000-8000-000000000001";
const pending =
  "✅ OpenClaw core updated; plugins are still refreshing. Check `openclaw update status` for the final plugin result.";
const finished =
  "✅ OpenClaw updated.\nFor details, open Settings → Updates in the OpenClaw app or run `openclaw update status` in your terminal.";

function fixture() {
  const root = directories.make("survivor-update-notice-");
  const bin = path.join(root, "bin");
  fs.mkdirSync(bin);
  const response = path.join(root, "response.json");
  const cli = path.join(bin, "openclaw");
  fs.writeFileSync(
    cli,
    `#!${node}\nconst fs = require("node:fs");\nconst args = process.argv.slice(2);\nif (args[0] === "gateway" && args[1] === "call" && args[2] === "update.run") process.stdout.write(JSON.stringify({ok:true,runId:${JSON.stringify(runId)}}));\nelse if ((args[0] === "gateway" && args[2] === "chat.history") || (args[0] === "update" && args[1] === "status")) process.stdout.write(fs.readFileSync(process.env.NOTICE_RESPONSE, "utf8"));\nelse process.exitCode = 2;\n`,
    { mode: 0o755 },
  );
  const env = {
    ...process.env,
    PATH: `${bin}${path.delimiter}${process.env.PATH}`,
    NOTICE_RESPONSE: response,
    GATEWAY_AUTH_TOKEN_REF: "synthetic-notice-token",
    OPENCLAW_STATE_DIR: root,
  };
  const execute = (...args: string[]) =>
    spawnSync(node, [command, ...args], {
      env,
      encoding: "utf8",
      timeout: 15_000,
    });
  return { root, response, execute };
}

it.each(["succeeded", "failed", "skipped"])(
  "keeps the actual %s terminal record before asserting",
  (status) => {
    const f = fixture();
    fs.mkdirSync(path.join(f.root, "state"));
    using db = new DatabaseSync(path.join(f.root, "state/openclaw.sqlite"));
    db.exec("CREATE TABLE update_runs (run_id TEXT, phase TEXT, status TEXT)");
    db.prepare("INSERT INTO update_runs VALUES (?, 'finished', ?)").run(runId, status);
    const record = {
      runId,
      phase: "finished",
      status,
      finishedAtMs: 50,
      original: "preserved",
    };
    fs.writeFileSync(f.response, JSON.stringify({ lastRun: record }));
    const output = path.join(f.root, "update.json");
    const result = f.execute("request-chat-update", output);
    expect(result.status === 0, result.stderr).toBe(status === "succeeded");
    expect(JSON.parse(fs.readFileSync(output, "utf8"))).toEqual(record);
  },
);

it.each([
  [100, pending, true],
  [250, finished, true],
  [100, finished, false],
  [250, pending, false],
  [100, "unrecognized notice", false],
] as const)(
  "observes the delivered notice and plugin timestamps (%s, %s)",
  (at, text, accepted) => {
    const f = fixture();
    const request = path.join(f.root, "request.json");
    const settled = path.join(f.root, "settled.json");
    const output = path.join(f.root, "notice.json");
    fs.writeFileSync(request, JSON.stringify({ runId }));
    fs.writeFileSync(
      settled,
      JSON.stringify({
        runId,
        finishedAtMs: 50,
        verification: { noticeDelivered: true },
        steps: [{ step: "plugins", status: "completed", startedAtMs: 75, endedAtMs: 200 }],
      }),
    );
    fs.writeFileSync(
      f.response,
      JSON.stringify({
        sessionId: "upgrade-main-session",
        messages: [{ role: "assistant", content: [{ type: "text", text }], timestamp: at }],
      }),
    );
    const result = f.execute("assert-update-notice", request, settled, output);
    expect(result.status === 0, result.stderr).toBe(accepted);
    if (accepted) {
      expect(JSON.parse(fs.readFileSync(output, "utf8"))).toEqual({
        runId,
        text,
        noticeAtMs: at,
        pluginsAtNotice: at < 200 ? "in_progress" : "completed",
        pluginStartedAtMs: 75,
        pluginEndedAtMs: 200,
      });
      expect(result.stdout).toContain(JSON.stringify(text));
    } else {
      expect(fs.existsSync(output)).toBe(false);
    }
  },
);
