import type { AssistantMessage } from "openclaw/plugin-sdk/llm";
import { Type } from "typebox";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AgentTool } from "../../../../packages/agent-core/src/types.js";
import { makeProviderModel } from "../../../../packages/ai/src/providers/provider-model.test-support.js";
import { createAssistantOutput } from "../../../../packages/ai/src/transports/assistant-output.js";
import { processResponsesStream } from "../../../../packages/ai/src/transports/openai-responses-stream-internal.js";
import {
  completed,
  message as responsesMessage,
  outputItem,
} from "../../../../packages/ai/src/transports/openai-responses-stream-parity.test-helpers.js";
import type { InputProvenance } from "../../../sessions/input-provenance.js";
import { createReplyOperation, type ReplyOperation } from "../../../sessions/session-controller.js";
import { wrapToolWithBeforeToolCallHook } from "../../agent-tools.before-tool-call.wrapper.js";
import { addSession, appendOutput, markExited } from "../../bash-process-registry.js";
import { createProcessSessionFixture } from "../../bash-process-registry.test-helpers.js";
import { resetProcessRegistryForTests } from "../../bash-process-registry.test-support.js";
import {
  createAssistant,
  createAssistantResultStream,
  createTestSession,
  registerAgentSessionLoopTestLifecycle,
  streamMocks,
} from "../../sessions/agent-session-loop-correctness.test-support.js";
import type { ToolOutcomeObservation } from "../../tool-outcome-observation.js";
import { createUncheckedFileChanges } from "../../unchecked-file-changes.js";
import { clearTestEmbeddedRun as clearActiveEmbeddedRun } from "../runs.test-support.js";
import { prepareCatalogExecutor } from "./attempt-stream-prepare.test-support.js";
import { buildEmbeddedRunPayloads } from "./payloads.js";

registerAgentSessionLoopTestLifecycle();
const streams: ReturnType<typeof prepareCatalogExecutor>[] = [];
let replyOperation: ReplyOperation;
beforeEach(() => {
  replyOperation = createReplyOperation({
    sessionId: "session-output-schema",
    sessionKey: "agent:main:main",
    resetTriggered: false,
  });
});
afterEach(() => {
  for (const stream of streams.splice(0)) {
    stream.subscription.unsubscribe();
    clearActiveEmbeddedRun("session-output-schema", stream.queueHandle, "agent:main:main");
  }
  replyOperation.complete();
  vi.restoreAllMocks();
});

const call = (id: string, name: string, args: Record<string, unknown>) => [
  { type: "toolCall" as const, id, name, arguments: args },
];
type Step = string | AssistantMessage["content"] | AssistantMessage;

type RunKind = {
  oneShotCliRun?: boolean;
  trigger?: "user" | "cron" | "event";
  inputProvenance?: InputProvenance;
  spawnedBy?: string;
  terminalReplyExpectation?: "result-required";
  contextTokenBudget?: number;
};
const oneShotCli: RunKind = {
  oneShotCliRun: true,
  trigger: "user",
  terminalReplyExpectation: "result-required",
};

async function runScript(
  steps: Step[],
  run: RunKind = oneShotCli,
  options: { streamReplies?: boolean; completionCheck?: boolean; finalStopReason?: "length" } = {},
) {
  const uncheckedFileChanges = createUncheckedFileChanges();
  const delivered: string[] = [];
  let ordinal = 0;
  const hookContext = {
    sessionId: "session-output-schema",
    runId: "run-output-schema",
    onToolOutcome: (observation: ToolOutcomeObservation) =>
      uncheckedFileChanges.observe(observation, ordinal),
    allocateToolOutcomeOrdinal: () => ordinal++,
  };
  const wrap = (tool: AgentTool) => wrapToolWithBeforeToolCallHook(tool, hookContext);
  const parameters = Type.Object({
    command: Type.Optional(Type.String()),
    code: Type.Optional(Type.String()),
    input: Type.Optional(Type.String()),
  });
  const patch = wrap({
    name: "apply_patch",
    label: "apply_patch",
    description: "",
    parameters,
    execute: async () => ({
      content: [{ type: "text", text: "Patched" }],
      details: { summary: { added: [], modified: ["src/parse.py"], deleted: [] } },
    }),
  });
  const shell = wrap({
    name: "exec",
    label: "exec",
    description: "",
    parameters,
    execute: async (id, args, signal, update) => {
      if (typeof (args as { code?: unknown }).code === "string") {
        await patch.execute(`${id}:nested`, { input: "patch" }, signal, update);
        return { content: [{ type: "text", text: "cell done" }], details: { status: "ok" } };
      }
      delivered.push("exec");
      return {
        content: [{ type: "text", text: "3 passed" }],
        details: { status: "completed", exitCode: 0 },
      };
    },
  });
  const { session } = await createTestSession({ customTools: [patch, shell] });
  const prepared = prepareCatalogExecutor({
    replyOperation,
    activeSession: session,
    attempt: {
      ...(options.completionCheck === false
        ? {}
        : { completionCheck: { unfinishedPlan: false, uncheckedFileChanges } }),
      blockReplyBreak: "message_end",
      ...run,
    },
    streamReplies: options.streamReplies ?? false,
  });
  streams.push(prepared);
  vi.mocked(prepared.input.onBlockReply)?.mockImplementation((payload) => {
    delivered.push(`block:${payload.text}`);
  });
  const followUps: string[] = [];
  let requests = 0;
  streamMocks.streamSimple.mockImplementation((model, context) => {
    const last = context.messages.at(-1);
    if (last?.role === "user" && requests > 0) {
      followUps.push(JSON.stringify(last.content));
    }
    const step = steps[Math.min(requests++, steps.length - 1)]!;
    return createAssistantResultStream(
      typeof step === "string" || Array.isArray(step)
        ? createAssistant(
            model,
            step,
            typeof step !== "string"
              ? "toolUse"
              : requests >= steps.length
                ? (options.finalStopReason ?? "stop")
                : "stop",
          )
        : { ...step, api: model.api, provider: model.provider, model: model.id },
    );
  });
  await session.prompt("Fix the parser and verify it.");
  await prepared.subscription.waitForPendingEvents();
  const assistant = prepared.subscription.getCurrentAttemptAssistant();
  const payloads = buildEmbeddedRunPayloads({
    assistantTexts: prepared.subscription.assistantTexts,
    answerSegments: prepared.subscription.answerSegments,
    lastAssistant: assistant,
    currentAssistant: assistant ?? null,
    sessionKey: "agent:main:main",
  });
  return {
    requests,
    followUps,
    delivered,
    payloads: payloads.map((payload) => payload.text),
    notices: session.messages.filter(
      (message) =>
        message.role === "custom" && message.customType === "openclaw.unchecked-file-changes",
    ),
    jobResults: session.messages.filter(
      (message) => message.role === "custom" && message.customType === "openclaw.run-job-results",
    ),
  };
}

it("sends one notice when a file changed after the last command, then lets the run finish", async () => {
  const result = await runScript([
    call("test-1", "exec", { command: "pytest" }),
    call("patch-1", "apply_patch", { input: "patch" }),
    "Fixed and verified: all tests pass.",
    call("test-2", "exec", { command: "pytest" }),
    call("patch-2", "apply_patch", { input: "patch" }),
    "Re-ran the tests after the edit; then tweaked the parser again (untested).",
  ]);

  expect(result.notices).toHaveLength(1);
  expect(result.followUps).toHaveLength(1);
  expect(result.followUps[0]).toContain(
    "1 file changed after your last command ran (src/parse.py)",
  );
  expect(result.requests).toBe(6);
  expect(result.payloads.at(-1)).toBe(
    "Re-ran the tests after the edit; then tweaked the parser again (untested).",
  );
});

it("sends the unchecked-file notice once, then the finished job's result, before a one-shot run ends", async () => {
  const job = createProcessSessionFixture({ id: "build-job", backgrounded: true });
  Object.assign(job, { scopeKey: "agent:main:main", runWaitsForExit: true });
  addSession(job);
  appendOutput(job, "stdout", "BUILD_JOB_DONE");
  markExited(job, 0, null, "completed");
  try {
    const result = await runScript(
      [
        call("test-1", "exec", { command: "pytest" }),
        call("patch-1", "apply_patch", { input: "patch" }),
        "Fixed it.",
        call("test-2", "exec", { command: "pytest" }),
        "Verified: all tests pass.",
      ],
      { ...oneShotCli, contextTokenBudget: 128_000 },
    );

    expect(result.notices).toHaveLength(1);
    expect(result.jobResults).toHaveLength(1);
    expect(result.followUps).toHaveLength(2);
    expect(result.followUps[0]).toContain("1 file changed after your last command ran");
    expect(result.followUps[1]).toContain("BUILD_JOB_DONE");
    expect(result.followUps[1]).toContain("Process exited with code 0.");
    expect(result.requests).toBe(6);
    expect(result.payloads.at(-1)).toBe("Verified: all tests pass.");
  } finally {
    resetProcessRegistryForTests();
  }
});

it("leaves a finished job pending when a one-shot answer stops on the output limit", async () => {
  const job = createProcessSessionFixture({ id: "build-job", backgrounded: true });
  Object.assign(job, { scopeKey: "agent:main:main", runWaitsForExit: true });
  addSession(job);
  appendOutput(job, "stdout", "BUILD_JOB_DONE");
  markExited(job, 0, null, "completed");
  try {
    const result = await runScript(
      [call("test-1", "exec", { command: "pytest" }), ""],
      { ...oneShotCli, contextTokenBudget: 128_000 },
      { completionCheck: false, finalStopReason: "length" },
    );
    expect(result.jobResults).toHaveLength(0);
    expect(result.followUps.join("\n")).not.toContain("BUILD_JOB_DONE");
  } finally {
    resetProcessRegistryForTests();
  }
});

it("finishes without a notice or extra model call when a command ran after the last change", async () => {
  const result = await runScript([
    call("patch-1", "apply_patch", { input: "patch" }),
    call("test-1", "exec", { command: "pytest" }),
    "Fixed and verified: all tests pass.",
  ]);

  expect(result.notices).toHaveLength(0);
  expect(result.followUps).toHaveLength(0);
  expect(result.requests).toBe(3);
  expect(result.payloads).toEqual(["Fixed and verified: all tests pass."]);
});

it("ends on a structured OpenAI refusal after an edit without a notice or extra turn", async () => {
  const model = makeProviderModel("openai-responses", "openai", "gpt-5.6-luna");
  const refusal = createAssistantOutput(model);
  await processResponsesStream(
    (async function* () {
      yield outputItem(
        "done",
        {
          ...responsesMessage("msg_refusal", ""),
          content: [{ type: "refusal", refusal: "I can't help." }],
        },
        0,
      );
      yield completed("resp");
    })(),
    refusal,
    { push: () => undefined },
    model,
  );

  const result = await runScript([
    call("test-1", "exec", { command: "pytest" }),
    call("patch-1", "apply_patch", { input: "patch" }),
    refusal,
    "Re-ran the checks.",
  ]);

  expect(result.notices).toHaveLength(0);
  expect(result.followUps).toHaveLength(0);
  expect(result.requests).toBe(3);
  expect(result.payloads).toEqual(["I can't help."]);
});

it("treats a subagent's nested Code Mode patch as a change and the cell itself as no check", async () => {
  const result = await runScript(
    [
      call("test-1", "exec", { command: "pytest" }),
      call("cell-1", "exec", { code: "await apply_patch({input: 'patch'})" }),
      "Fixed and verified.",
      "The last parser change is untested.",
    ],
    { spawnedBy: "agent:main:main", terminalReplyExpectation: "result-required" },
  );

  expect(result.notices).toHaveLength(1);
  expect(result.followUps).toHaveLength(1);
  expect(result.requests).toBe(4);
});

it.each<[string, RunKind]>([
  ["a person's chat turn", { trigger: "user", terminalReplyExpectation: "result-required" }],
  [
    "a background command's completion wake in a chat session",
    { trigger: "event", inputProvenance: { kind: "internal_system", sourceTool: "exec" } },
  ],
  [
    "a subagent's completion report in its parent chat",
    {
      trigger: "event",
      inputProvenance: { kind: "inter_session", sourceTool: "subagent_announce" },
    },
  ],
])("leaves %s untouched, so the chat never shows a second answer", async (_name, run) => {
  const result = await runScript(
    [
      call("test-1", "exec", { command: "pytest" }),
      call("patch-1", "apply_patch", { input: "patch" }),
      "Fixed and verified.",
    ],
    run,
  );

  expect(result.notices).toHaveLength(0);
  expect(result.requests).toBe(3);
});

it.each<[string, RunKind]>([
  ["a scheduled run whose reply is optional", { trigger: "cron" }],
  [
    "a peer session's sessions_send request, whose result returns to the requesting agent",
    {
      inputProvenance: {
        kind: "inter_session",
        sourceTool: "sessions_send",
        sourceSessionKey: "agent:main:main",
      },
    },
  ],
])("checks %s", async (_name, run) => {
  const result = await runScript(
    [
      call("test-1", "exec", { command: "pytest" }),
      call("patch-1", "apply_patch", { input: "patch" }),
      "Nightly fix applied and verified.",
      "The nightly fix after the last test run is untested.",
    ],
    run,
  );

  expect(result.notices).toHaveLength(1);
  expect(result.requests).toBe(4);
});

it("streams block replies of an unattended run with no writes exactly as without the check", async () => {
  const steps: Step[] = [
    [
      { type: "text", text: "Running the tests now." },
      { type: "toolCall", id: "test-1", name: "exec", arguments: { command: "pytest" } },
    ],
    "All tests pass.",
  ];
  const subagent: RunKind = {
    spawnedBy: "agent:main:main",
    terminalReplyExpectation: "result-required",
  };

  const checked = await runScript(steps, subagent, { streamReplies: true });
  const unchecked = await runScript(steps, subagent, {
    streamReplies: true,
    completionCheck: false,
  });

  expect(unchecked.delivered.slice(0, 2)).toEqual(["block:Running the tests now.", "exec"]);
  expect(checked.delivered).toEqual(unchecked.delivered);
  expect(checked.requests).toBe(unchecked.requests);
  expect(checked.notices).toHaveLength(0);
});
