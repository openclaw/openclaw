import { randomUUID } from "node:crypto";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { asRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, expect, it } from "vitest";
import { readRequestText } from "../../test/helpers/gateway-integration-fixtures.js";
import { startOpenAiResponsesModelServer } from "../../test/helpers/openai-responses-model-fixture.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { resolveRuntimeWorkerUrl } from "../infra/runtime-worker-url.js";
import { createDeferredCore } from "../shared/deferred.js";
import { localAgentModelConfig, textReply, toolCall } from "./agent-local-process.test-support.js";
import { cliRecoveryEntrypoints } from "./cli-entrypoint.test-support.js";
import { runCliProcessChild } from "./cli-process-child.test-helpers.js";
import { createCliProcessFixture } from "./isolated-process-fixture.test-support.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const childTask = "CHILD-RUN-WORK-PROBE";
const childResult = "CHILD-RESULT-731";

type Step = {
  call: (name: string, args: Record<string, unknown>) => void;
  reply: (text: string) => void;
  input: string;
};

async function runLocal(params: {
  steps: Array<(step: Step) => void>;
  rest?: (step: Step) => void;
  child?: (reply: (text: string) => void, input: string) => Promise<void>;
  timeoutSeconds?: number;
  plain?: boolean;
}) {
  const root = tempDirs.make("openclaw-local-run-work-");
  const fixture = createCliProcessFixture(root, {
    TMPDIR: root,
    NO_COLOR: "1",
  });
  const parentTask = `PARENT-RUN-WORK-${randomUUID()}`;
  const outputs: string[] = [];
  let childRequests = 0;
  let lastParentResponseAt = 0;
  let providerRequests = 0;
  let firstProviderRequestAt: number | undefined;
  let childStartedAt: number | undefined;
  const parentRequestTimesMs: number[] = [];
  const childRequestTimesMs: number[] = [];
  const server = await startOpenAiResponsesModelServer({
    modelId: "gpt-5.2",
    bindError: "run work provider did not bind",
    onRequest: async (request, response) => {
      providerRequests += 1;
      firstProviderRequestAt ??= performance.now();
      const body = asRecord(JSON.parse(await readRequestText(request)));
      const input = JSON.stringify(body.input ?? "");
      const reply = textReply(response);
      if (input.includes(childTask) && !input.includes(parentTask)) {
        childRequests++;
        childRequestTimesMs.push(Math.round(performance.now() - firstProviderRequestAt));
        await (params.child ?? (async (send) => send(childResult)))(reply, input);
        return;
      }
      if (!input.includes(parentTask)) {
        reply("metadata complete");
        return;
      }
      const items = Array.isArray(body.input) ? body.input.map(asRecord) : [];
      parentRequestTimesMs.push(Math.round(performance.now() - firstProviderRequestAt));
      outputs.push(
        JSON.stringify(items.findLast((item) => item.type === "function_call_output") ?? ""),
      );
      const step =
        params.steps[outputs.length - 1] ??
        params.rest ??
        ((current: Step) => current.reply("parent extra"));
      step({ call: (name, args) => toolCall(response, name, args), reply, input });
      lastParentResponseAt = Date.now();
    },
  });
  try {
    const config = localAgentModelConfig(root, server.baseUrl, []);
    config.tools = { ...config.tools, exec: { mode: "full" } };
    await fixture.writeConfig(config);
    childStartedAt = performance.now();
    const result = await runCliProcessChild({
      env: fixture.env,
      nodeArgs: [
        ...(process.versions.bun ? [] : ["--import", path.resolve("scripts/tsx.mjs")]),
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
        String(params.timeoutSeconds ?? 60),
        ...(params.plain ? [] : ["--json"]),
      ],
    });
    const exitAfterLastReplyMs = Date.now() - lastParentResponseAt;
    const diagnostics = `${JSON.stringify({ code: result.code, childRequests, outputs, exitAfterLastReplyMs, parentRequestTimesMs, childRequestTimesMs, providerRequests, firstProviderAfterStartMs: firstProviderRequestAt === undefined ? null : Math.round(firstProviderRequestAt - childStartedAt) })}\n${result.stdout.slice(-3000)}\n${result.stderr.slice(-4000)}`;
    return { result, outputs, childRequests, exitAfterLastReplyMs, diagnostics };
  } catch (error) {
    if (childStartedAt !== undefined) {
      process.stderr.write(
        `${JSON.stringify({
          cliRunFailure: {
            mode: params.plain ? "plain" : "json",
            deadlineSeconds: params.timeoutSeconds ?? 60,
            elapsedMs: Math.round(performance.now() - childStartedAt),
            firstProviderAfterStartMs:
              firstProviderRequestAt === undefined
                ? null
                : Math.round(firstProviderRequestAt - childStartedAt),
            providerRequests,
            parentRequests: outputs.length,
            childRequests,
          },
        })}\n`,
      );
    }
    throw error;
  } finally {
    await server.close();
  }
}

const spawnChild = (step: Step, args: Record<string, unknown> = {}) =>
  step.call("dispatch_action", {
    id: "sessions_spawn",
    args: { task: `${childTask}: reply with 731.`, runtime: "subagent", ...args },
  });

it(
  "agent --local sessions_yield waits for a running background command and returns its output",
  { timeout: 180_000 },
  async () => {
    const run = await runLocal({
      steps: [
        (step) => step.call("exec", { command: "sleep 3; echo EXEC_DONE_9", yieldMs: 10 }),
        (step) => step.call("sessions_yield", {}),
        (step) => step.reply("parent complete"),
      ],
    });
    const [, execResult, yieldResult] = run.outputs;
    expect(run.result.code, run.diagnostics).toBe(0);
    expect(execResult, run.diagnostics).not.toContain("EXEC_DONE_9");
    expect(yieldResult, run.diagnostics).toContain("exec_exited");
    expect(yieldResult, run.diagnostics).toContain("EXEC_DONE_9");
    expect(yieldResult, run.diagnostics).not.toContain("aggregated");
  },
);

it(
  "agent --local ends input for a command waiting on stdin when the run waits for it",
  { timeout: 180_000 },
  async () => {
    let delivered = "";
    const run = await runLocal({
      timeoutSeconds: 40,
      rest: (step) => {
        delivered ||= step.input.match(/STDIN_EOF\[\]/)?.[0] ?? "";
        step.reply("parent done");
      },
      steps: [
        (step) =>
          step.call("exec", {
            command: 'read -r line; echo "STDIN_EOF[$line]"',
            pty: true,
            yieldMs: 10,
          }),
        (step) => step.reply("parent complete"),
      ],
    });
    expect(run.result.code, run.diagnostics).toBe(0);
    expect(run.outputs[1], run.diagnostics).not.toContain("STDIN_EOF[]");
    expect(delivered, run.diagnostics).toBe("STDIN_EOF[]");
    expect(run.exitAfterLastReplyMs, run.diagnostics).toBeLessThan(10_000);
  },
);

it(
  "agent --local hands every subagent result back before exit when the model answers early",
  { timeout: 180_000 },
  async () => {
    let childStarts = 0;
    let lastInput = "";
    const revise = (step: Step) => {
      lastInput = step.input;
      const seen = [1, 2].filter((n) => lastInput.includes(`${childResult}-${n}`)).length;
      step.reply(`REVISED-ANSWER-${seen}`);
    };
    const run = await runLocal({
      child: async (reply) => {
        const start = ++childStarts;
        await sleep(start === 1 ? 1_000 : 6_000);
        reply(`${childResult}-${start}`);
      },
      steps: [
        (step) => spawnChild(step),
        (step) => spawnChild(step),
        (step) => step.reply("provisional answer"),
      ],
      rest: revise,
    });
    expect(run.result.code, run.diagnostics).toBe(0);
    expect(run.result.stderr, run.diagnostics).not.toContain("Stopped unfinished work");
    expect(lastInput, run.diagnostics).toContain(`${childResult}-1`);
    expect(lastInput, run.diagnostics).toContain(`${childResult}-2`);
    const output = JSON.parse(run.result.stdout);
    expect(output.payloads, run.diagnostics).toMatchObject([{ text: "provisional answer" }]);
    expect(output.followUpPayloads, run.diagnostics).toMatchObject([{ text: "REVISED-ANSWER-2" }]);
  },
);

it.each([
  ["reports privately to its parent", { completionTarget: "parent" }],
  ["deletes its session after reporting", { cleanup: "delete" }],
])("agent --local collects a subagent that %s", { timeout: 180_000 }, async (_name, spawnArgs) => {
  let lastInput = "";
  const run = await runLocal({
    steps: [(step) => spawnChild(step, spawnArgs), (step) => step.reply("provisional answer")],
    rest: (step) => {
      lastInput = step.input;
      step.reply("PARENT-TARGET-REVISED");
    },
  });
  expect(run.result.code, run.diagnostics).toBe(0);
  expect(run.childRequests, run.diagnostics).toBe(1);
  expect(lastInput, run.diagnostics).toContain(childResult);
  expect(JSON.parse(run.result.stdout).followUpPayloads, run.diagnostics).toMatchObject([
    { text: "PARENT-TARGET-REVISED" },
  ]);
});

it(
  "agent --local cancels and names a subagent still running at --timeout",
  { timeout: 240_000 },
  async () => {
    const release = createDeferredCore();
    try {
      const run = await runLocal({
        timeoutSeconds: 15,
        child: async (reply) => {
          await release.promise;
          reply(childResult);
        },
        steps: [
          (step) => spawnChild(step, { label: "slow-child-42" }),
          (step) => step.call("sessions_yield", {}),
        ],
      });
      expect(run.result.code, run.diagnostics).toBe(1);
      expect(run.result.stderr, run.diagnostics).toContain(
        "Stopped unfinished work this run started: slow-child-42 (cancelled)",
      );
      expect(JSON.parse(run.result.stdout), run.diagnostics).toMatchObject({ ok: false });
      expect(run.exitAfterLastReplyMs, run.diagnostics).toBeLessThan(40_000);
    } finally {
      release.resolve();
    }
  },
);

it.each([
  ["--json", false],
  ["plain output", true],
])(
  "agent --local cancels a hung subagent at --timeout after answering (%s)",
  { timeout: 240_000 },
  async (_mode, plain) => {
    const release = createDeferredCore();
    const provisionalAnswer = createDeferredCore();
    const hungTask = `${childTask}: wait for release.`;
    let hungChildStarted = false;
    let parentReceivedResult = false;
    try {
      const run = await runLocal({
        plain,
        timeoutSeconds: 30,
        child: async (reply, input) => {
          if (input.includes(hungTask)) {
            hungChildStarted = true;
            await release.promise;
            reply(childResult);
            return;
          }
          await provisionalAnswer.promise;
          reply(childResult);
        },
        steps: [
          (step) => spawnChild(step, { label: "sibling-a" }),
          (step) => spawnChild(step, { label: "sibling-b", task: hungTask }),
          (step) => {
            step.reply("provisional answer");
            provisionalAnswer.resolve();
          },
        ],
        rest: (step) => {
          parentReceivedResult ||= step.input.includes(childResult);
          step.reply("REVISED-ANSWER");
        },
      });
      expect(run.outputs.length, run.diagnostics).toBeGreaterThanOrEqual(3);
      expect(run.result.code, run.diagnostics).toBe(1);
      expect(hungChildStarted, run.diagnostics).toBe(true);
      expect(
        parentReceivedResult,
        `Parent did not receive sibling-a's result\n${run.diagnostics}`,
      ).toBe(true);
      const prefix = "Stopped unfinished work this run started: ";
      const stopped = run.result.stderr
        .split(/\r?\n/u)
        .filter((line) => line.startsWith(prefix))
        .map((line) => line.slice(prefix.length));
      expect(stopped, run.diagnostics).toEqual([
        expect.stringMatching(/^sibling-b \(cancelled\)(?:, the follow-up turn \(cancelled\))?$/u),
      ]);
      if (!plain) {
        const output = JSON.parse(run.result.stdout);
        expect(output, run.diagnostics).toMatchObject({ ok: false });
        expect(output, run.diagnostics).not.toHaveProperty("followUpPayloads");
      }
      expect(run.exitAfterLastReplyMs, run.diagnostics).toBeLessThan(40_000);
    } finally {
      provisionalAnswer.resolve();
      release.resolve();
    }
  },
);

it.each([
  ["--json", false],
  ["plain output", true],
])(
  "agent --local aborts a follow-up turn still running at --timeout (%s)",
  { timeout: 240_000 },
  async (_mode, plain) => {
    const run = await runLocal({
      plain,
      timeoutSeconds: 15,
      steps: [
        (step) => spawnChild(step, { label: "quick-child" }),
        (step) => step.reply("provisional answer"),
      ],
      rest: () => {},
    });
    expect(run.result.code, run.diagnostics).toBe(1);
    if (run.outputs.length > 2) {
      expect(
        run.result.stderr.split("the follow-up turn (cancelled)"),
        run.diagnostics,
      ).toHaveLength(2);
    } else {
      expect(run.result.stderr, run.diagnostics).toMatch(
        /Stopped unfinished work this run started: .*quick-child \((?:cancelled|still running)\)/,
      );
    }
    if (!plain) {
      expect(JSON.parse(run.result.stdout), run.diagnostics).toMatchObject({ ok: false });
    }
    expect(run.exitAfterLastReplyMs, run.diagnostics).toBeLessThan(40_000);
  },
);

it("agent --local refuses a subagent it could not collect", { timeout: 180_000 }, async () => {
  const run = await runLocal({
    steps: [(step) => spawnChild(step, { visible: true }), (step) => step.reply("parent complete")],
  });
  expect(run.result.code, run.diagnostics).toBe(0);
  expect(run.childRequests, run.diagnostics).toBe(0);
  expect(run.outputs[1], run.diagnostics).toContain("this run ends when it answers");
});
