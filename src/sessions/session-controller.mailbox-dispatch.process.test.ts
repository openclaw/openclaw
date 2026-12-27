import { spawnSync } from "node:child_process";
import path from "node:path";
import { expect, it } from "vitest";

const enqueueUrl = new URL("../auto-reply/reply/queue/enqueue.ts", import.meta.url).href;
const drainUrl = new URL("../auto-reply/reply/queue/drain.ts", import.meta.url).href;

it(
  "keeps a process alive until a follow-up queued inside the debounce window is delivered",
  { timeout: 150_000 },
  () => {
    const script = `
    const { enqueueFollowupRun } = await import(${JSON.stringify(enqueueUrl)});
    const { scheduleFollowupDrain } = await import(${JSON.stringify(drainUrl)});
    const key = "agent:main:mailbox-exit";
    const run = {
      prompt: "queued follow-up",
      enqueuedAt: Date.now(),
      run: {
        agentId: "main",
        agentDir: "/tmp",
        sessionId: "mailbox-exit",
        sessionKey: key,
        sessionFile: "/tmp/session.json",
        workspaceDir: "/tmp",
        config: {},
        provider: "openai",
        model: "gpt-test",
        timeoutMs: 10_000,
        blockReplyBreak: "text_end",
      },
    };
    const delivered = [];
    const deliver = async (queued) => {
      delivered.push(queued.prompt);
    };
    enqueueFollowupRun(key, run, { mode: "followup", debounceMs: 200 }, "none", deliver, false);
    scheduleFollowupDrain(key, deliver);
    await run.controllerInput.settlement.promise;
    process.stdout.write(JSON.stringify({ delivered }));
  `;
    const result = spawnSync(
      process.execPath,
      ["--import", "./scripts/tsx.mjs", "--input-type=module", "--eval", script],
      {
        cwd: path.resolve("."),
        encoding: "utf8",
        env: { ...process.env, NODE_ENV: undefined, NODE_OPTIONS: undefined, VITEST: undefined },
        timeout: 120_000,
      },
    );
    const diagnostics = `${result.stderr}\n${result.stdout}`;
    expect(result.error, diagnostics).toBeUndefined();
    expect(result.status, diagnostics).toBe(0);
    expect(JSON.parse(result.stdout), diagnostics).toEqual({ delivered: ["queued follow-up"] });
  },
);
