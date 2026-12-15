import { randomUUID } from "node:crypto";
import type { ServerResponse } from "node:http";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { asRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, expect, it } from "vitest";
import {
  createOpenAiResponsesModelConfig,
  startOpenAiResponsesModelServer,
} from "../../test/helpers/openai-responses-model-fixture.js";
import {
  writeOpenAiResponsesSse,
  writeOpenAiResponsesText,
} from "../../test/helpers/openai-responses-sse.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { resolveRuntimeWorkerUrl } from "../infra/runtime-worker-url.js";
import { createDeferredCore } from "../shared/deferred.js";
import { cliRecoveryEntrypoints } from "./cli-entrypoint.test-support.js";
import { runCliProcessChild } from "./cli-process-child.test-helpers.js";
import { createCliProcessFixture } from "./isolated-process-fixture.test-support.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const childTask = "CHILD-RUN-COLLECTS-PROBE";
const childResult = "CHILD-RESULT-731";

type ParentStep = {
  call: (name: string, args: Record<string, unknown>) => void;
  reply: (text: string) => void;
  lastOutput: string;
  input: string;
};

function toolCall(response: ServerResponse, name: string, args: Record<string, unknown>) {
  const id = randomUUID();
  const item = {
    type: "function_call",
    id: `fc_${id}`,
    call_id: `call_${id}`,
    name,
    arguments: JSON.stringify(args),
  };
  writeOpenAiResponsesSse(response, [
    { type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "" } },
    { type: "response.output_item.done", output_index: 0, item },
    {
      type: "response.completed",
      response: {
        id: `resp_${id}`,
        status: "completed",
        output: [item],
        usage: { input_tokens: 10, output_tokens: 10, total_tokens: 20 },
      },
    },
  ]);
}

function spawnChild(step: ParentStep, args: Record<string, unknown> = {}) {
  step.call("dispatch_action", {
    id: "sessions_spawn",
    args: { task: `${childTask}: reply with 731.`, runtime: "subagent", ...args },
  });
}

async function runLocalAgent(params: {
  steps: Array<(step: ParentStep) => void>;
  child?: (reply: (text: string) => void) => Promise<void>;
  timeoutSeconds?: number;
  codeMode?: true;
}) {
  const root = tempDirs.make("openclaw-local-run-collects-");
  const fixture = createCliProcessFixture(root, {
    TMPDIR: root,
    NO_COLOR: "1",
    OPENCLAW_DISABLE_BUNDLED_PLUGINS: undefined,
  });
  const parentTask = `PARENT-RUN-COLLECTS-${randomUUID()}`;
  const outputs: string[] = [];
  const inputs: string[] = [];
  let childRequests = 0;
  const server = await startOpenAiResponsesModelServer({
    modelId: "gpt-5.2",
    bindError: "run-collects provider did not bind",
    onRequest: async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) {
        chunks.push(Buffer.from(chunk));
      }
      const body = asRecord(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      const input = JSON.stringify(body.input ?? "");
      const reply = (text: string) =>
        writeOpenAiResponsesText(response, {
          text,
          messageId: `msg_${randomUUID()}`,
          responseId: `resp_${randomUUID()}`,
        });
      if (input.includes(childTask) && !input.includes(parentTask)) {
        childRequests++;
        await (params.child ?? (async (send) => send(childResult)))(reply);
        return;
      }
      if (!input.includes(parentTask)) {
        reply("metadata complete");
        return;
      }
      const lastOutput = Array.isArray(body.input)
        ? JSON.stringify(
            body.input.findLast((entry) => asRecord(entry).type === "function_call_output") ?? "",
          )
        : "";
      if (outputs.length > 0) {
        outputs[outputs.length - 1] = lastOutput;
      }
      const step = params.steps[outputs.length] ?? ((current) => current.reply("parent extra"));
      outputs.push("");
      inputs.push(input);
      step({ call: (name, args) => toolCall(response, name, args), reply, lastOutput, input });
    },
  });
  try {
    const config = createOpenAiResponsesModelConfig({
      baseUrl: server.baseUrl,
      providerId: "openai",
      modelId: "gpt-5.2",
      reasoning: false,
      toolProfile: "full",
    });
    config.plugins = { allow: params.codeMode ? ["openai", "memory-core"] : ["openai"] };
    config.agents = {
      ...config.agents,
      defaults: { ...config.agents?.defaults, workspace: path.join(root, "workspace") },
      entries: { main: {} },
    };
    config.tools = {
      ...config.tools,
      exec: { mode: "full" },
      ...(params.codeMode ? { codeMode: { enabled: true } } : {}),
    };
    await fixture.writeConfig(config);
    const started = performance.now();
    const result = await runCliProcessChild({
      env: fixture.env,
      nodeArgs: [
        "--import",
        path.resolve("scripts/tsx.mjs"),
        fileURLToPath(resolveRuntimeWorkerUrl(cliRecoveryEntrypoints.cli)),
        "agent",
        "--local",
        "--agent",
        "main",
        "--session-id",
        randomUUID(),
        "--message",
        parentTask,
        "--thinking",
        "off",
        "--timeout",
        String(params.timeoutSeconds ?? 90),
        "--json",
      ],
    });
    const elapsedMs = performance.now() - started;
    const diagnostics = `${JSON.stringify({ code: result.code, childRequests, outputs })}\n${result.stdout.slice(-2000)}\n${result.stderr.slice(-4000)}`;
    return { result, outputs, inputs, childRequests, elapsedMs, diagnostics };
  } finally {
    await server.close();
  }
}

function expectNoSecondRun(run: Awaited<ReturnType<typeof runLocalAgent>>) {
  expect(`${run.result.stdout}${run.result.stderr}`, run.diagnostics).not.toMatch(
    /requester-settle|superseded/u,
  );
}

it(
  "agent --local sessions_yield returns a Code Mode subagent's result in the same run, and exec still works after it",
  { timeout: 180_000 },
  async () => {
    const yielded = createDeferredCore();
    const run = await runLocalAgent({
      codeMode: true,
      child: async (reply) => {
        await yielded.promise;
        await sleep(500);
        reply(childResult);
      },
      steps: [
        (step) =>
          step.call("exec", {
            code: `const [spawn]=await catalog.search("sessions_spawn");text(await spawn({task:${JSON.stringify(`${childTask}: reply with 731.`)},runtime:"subagent"}));`,
            awaitResults: true,
          }),
        (step) => {
          step.call("sessions_yield", { message: "Waiting for the child result." });
          yielded.resolve();
        },
        (step) =>
          step.call("exec", {
            code: `text(await exec({command:"echo AFTER_YIELD_OK"}));`,
            awaitResults: true,
          }),
        (step) => step.reply("parent complete"),
      ],
    });
    const [spawnResult, yieldResult, execResult] = run.outputs;
    expect(run.result.code, run.diagnostics).toBe(0);
    expect(spawnResult, run.diagnostics).toContain("accepted");
    expect(yieldResult, run.diagnostics).toContain("settled_in_turn");
    expect(yieldResult, run.diagnostics).toContain(childResult);
    expect(execResult, run.diagnostics).toContain("AFTER_YIELD_OK");
    expect(run.outputs, run.diagnostics).toHaveLength(4);
    expect(run.result.stdout, run.diagnostics).toContain("parent complete");
    expectNoSecondRun(run);
  },
);

it(
  "agent --local sessions_yield waits only for subagents, and a running command is delivered when the run ends",
  { timeout: 180_000 },
  async () => {
    const run = await runLocalAgent({
      steps: [
        (step) => step.call("exec", { command: "sleep 4; echo EXEC_DONE_9", yieldMs: 10 }),
        (step) => spawnChild(step),
        (step) => step.call("sessions_yield", {}),
        (step) => step.reply("provisional answer"),
        (step) => step.reply("FINAL-WITH-EXEC"),
      ],
    });
    const yieldResult = run.outputs[2];
    expect(run.result.code, run.diagnostics).toBe(0);
    expect(yieldResult, run.diagnostics).toContain("settled_in_turn");
    expect(yieldResult, run.diagnostics).toContain(childResult);
    expect(yieldResult, run.diagnostics).not.toContain("EXEC_DONE_9");
    expect(run.inputs.at(-1), run.diagnostics).toContain("EXEC_DONE_9");
    expect(run.result.stdout, run.diagnostics).toContain("FINAL-WITH-EXEC");
    expectNoSecondRun(run);
  },
);

it(
  "agent --local returns the model's answer and cancels a subagent still running at the end",
  { timeout: 180_000 },
  async () => {
    const release = createDeferredCore();
    try {
      const run = await runLocalAgent({
        child: async (reply) => {
          await release.promise;
          reply(childResult);
        },
        steps: [
          (step) => spawnChild(step, { label: "late-child-17" }),
          (step) => step.reply("ANSWER-WITHOUT-CHILD"),
        ],
      });
      expect(run.result.code, run.diagnostics).toBe(0);
      expect(run.result.stdout, run.diagnostics).toContain("ANSWER-WITHOUT-CHILD");
      expect(run.result.stderr, run.diagnostics).toMatch(/Cancelled subagents[^\n]*late-child-17/u);
      expect(run.outputs, run.diagnostics).toHaveLength(2);
      expectNoSecondRun(run);
    } finally {
      release.resolve();
    }
  },
);

it(
  "agent --local cancels a subagent it is waiting for at the run timeout and names it",
  { timeout: 240_000 },
  async () => {
    const release = createDeferredCore();
    try {
      const run = await runLocalAgent({
        timeoutSeconds: 25,
        child: async (reply) => {
          await release.promise;
          reply(childResult);
        },
        steps: [
          (step) => spawnChild(step, { label: "slow-child-42" }),
          (step) => step.call("sessions_yield", {}),
        ],
      });
      expect(run.result.code, run.diagnostics).not.toBe(0);
      expect(run.result.stderr, run.diagnostics).toMatch(/Cancelled subagents[^\n]*slow-child-42/u);
      expect(run.elapsedMs, run.diagnostics).toBeLessThan(90_000);
    } finally {
      release.resolve();
    }
  },
);

it(
  "agent --local refuses a subagent it could not collect and points to the session or cron path",
  { timeout: 180_000 },
  async () => {
    const run = await runLocalAgent({
      steps: [
        (step) => spawnChild(step, { completionTarget: "parent" }),
        (step) => step.reply("parent complete"),
      ],
    });
    expect(run.result.code, run.diagnostics).toBe(0);
    expect(run.childRequests, run.diagnostics).toBe(0);
    expect(run.outputs[0], run.diagnostics).toContain("This run ends when it answers");
    expect(run.outputs[0], run.diagnostics).toContain("cron job");
  },
);

it(
  "agent --local yield does not wait for a command blocked on stdin, so the model can answer it",
  { timeout: 180_000 },
  async () => {
    let sessionId = "";
    const run = await runLocalAgent({
      timeoutSeconds: 120,
      steps: [
        (step) =>
          step.call("exec", {
            command: "read line; echo GOT:$line",
            yieldMs: 10,
            timeoutSeconds: 600,
            pty: true,
          }),
        (step) => {
          sessionId = /session ([\w-]+)/u.exec(step.lastOutput)?.[1] ?? "";
          spawnChild(step);
        },
        (step) => step.call("sessions_yield", {}),
        (step) => step.call("process", { action: "write", sessionId, data: "yes\n", eof: true }),
        (step) => step.reply("provisional answer"),
        (step) => step.reply("FINAL-AFTER-STDIN"),
      ],
    });
    expect(sessionId, run.diagnostics).not.toBe("");
    expect(run.result.code, run.diagnostics).toBe(0);
    expect(run.outputs[2], run.diagnostics).toContain("settled_in_turn");
    expect(run.outputs[2], run.diagnostics).toContain(childResult);
    expect(run.inputs.join("\n"), run.diagnostics).toContain("GOT:yes");
    expect(run.result.stdout, run.diagnostics).toMatch(/provisional answer|FINAL-AFTER-STDIN/u);
    expect(run.elapsedMs, run.diagnostics).toBeLessThan(100_000);
  },
);
