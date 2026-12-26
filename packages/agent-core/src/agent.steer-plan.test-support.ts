import { setImmediate } from "node:timers/promises";
import { createAssistantMessageEventStream } from "@openclaw/ai/event-stream";
import type { UserMessage } from "@openclaw/llm-core";
import * as fc from "fast-check";
import {
  captureAgent,
  finishMessageStream,
  makeAssistantMessage,
  makeCall,
  makeTool,
  model,
} from "./agent-loop.test-support.js";
import { convertToLlm } from "./harness/messages.js";
import { setInternalBackgroundResults } from "./internal-hooks.js";
import { buildExecResultUpdate } from "./operator-messages.js";
import { getAgentToolExecutionContext } from "./tool-execution-context.js";
import type { AgentMessage } from "./types.js";

const ACTIONS = [
  "nothing",
  "steer",
  "steer after the tool",
  "acknowledge",
  "refuse",
  "cancel",
  "system update",
  "result",
  "abort",
] as const;

export const steerPlans = fc.record({
  sequential: fc.boolean(),
  steeringMode: fc.constantFrom("one-at-a-time", "all"),
  turns: fc.array(
    fc.record({
      tools: fc.integer({ min: 0, max: 4 }),
      streamed: fc.boolean(),
      live: fc.boolean(),
      acknowledges: fc.boolean(),
      switchesModel: fc.boolean(),
    }),
    { minLength: 1, maxLength: 3, size: "max" },
  ),
  actions: fc.array(
    fc.oneof(
      { weight: 12, arbitrary: fc.constant("nothing" as const) },
      { weight: 5, arbitrary: fc.constantFrom("steer" as const, "result" as const) },
      { weight: 5, arbitrary: fc.constantFrom(...ACTIONS.slice(2, 8)) },
      { weight: 1, arbitrary: fc.constant("abort" as const) },
    ),
    { minLength: 40, maxLength: 60, size: "max" },
  ),
});
type SteerPlan = typeof steerPlans extends fc.Arbitrary<infer Plan> ? Plan : never;

const label = (message: AgentMessage) => {
  if (message.role === "toolResult") {
    return `${message.toolCallId}${message.isError ? " skipped" : ""}`;
  }
  if (message.role === "assistant") {
    return `assistant ${message.stopReason}`;
  }
  const content = "content" in message ? message.content : "";
  const text =
    typeof content === "string"
      ? content
      : content.map((block) => (block.type === "text" ? block.text : "")).join("");
  return text.replace(/^\[OpenClaw exec completion\][^]*: "(.*)"$/u, "$1");
};
const isResult = (name: string) => name.includes("result ");

export async function playSteerPlan(plan: SteerPlan, withResults: boolean) {
  const trace: string[] = [];
  const results: string[] = [];
  const steers: AgentMessage[] = [];
  const finished: AgentMessage[] = [];
  let asked = "";
  let step = 0;
  let turn = 0;
  let answer: ((accepted: boolean) => void) | undefined;
  const add = (content: string, extra: object = {}, timing?: "after-tool") => {
    const message = { role: "user", content, timestamp: step, ...extra } as AgentMessage;
    agent.admitSteeringMessage(message, timing)();
    return message;
  };
  const act = (point: string) => {
    const action = plan.actions[step++ % plan.actions.length];
    if (action === "result") {
      if (withResults) {
        finished.push(buildExecResultUpdate(`exec:${step}`, `result ${step}`));
      }
      return;
    }
    if (action === "nothing") {
      return;
    }
    trace.push(`${point}: ${action}`);
    if (action === "steer") {
      steers.push(add(`steer ${step}`));
    } else if (action === "steer after the tool") {
      steers.push(add(`steer ${step}`, {}, "after-tool"));
    } else if (action === "acknowledge" || action === "refuse") {
      answer?.(action === "acknowledge");
    } else if (action === "cancel") {
      const last = steers.at(-1);
      const cancelled = agent.cancelSteeringMessage((message) => message === last);
      trace.push(`cancelled ${cancelled ? label(cancelled) : "nothing"}`);
    } else if (action === "abort") {
      agent.abort(new Error("stopped"));
    } else {
      add(`update ${step}`, {
        role: "custom",
        customType: "openclaw.system-update",
        display: false,
      });
    }
  };
  const tools = [0, 1, 2, 3].map((index) => {
    const tool = makeTool(`tool${index}`);
    tool.execute = async (id) => {
      const input = getAgentToolExecutionContext()?.pendingInput;
      const pending = () => `${input?.hasPending()} ${input?.hasPending("wait")}`;
      trace.push(`run ${id}, pending ${pending()}`);
      act(`in ${id}`);
      await setImmediate();
      trace.push(`end ${id}, pending ${pending()}`);
      return { content: [{ type: "text", text: "done" }], details: {} };
    };
    return tool;
  });
  const { agent } = captureAgent(tools, {
    toolExecution: plan.sequential ? "sequential" : "parallel",
    steeringMode: plan.steeringMode,
    convertToLlm,
    prepareNextTurn: async () => ({
      model: plan.turns[turn - 1]?.switchesModel ? { ...model, id: `model-${turn}` } : undefined,
    }),
    streamFn: (used, context, options) => {
      if (asked !== used.id) {
        trace.push(`asked for ${asked}, used ${used.id}`);
      }
      const settings = plan.turns[turn++];
      const names = context.messages.map(label);
      trace.push(`request ${names.filter((name) => !isResult(name)).join(", ")}`);
      results.push(...names.filter(isResult));
      const stream = createAssistantMessageEventStream();
      void (async () => {
        const calls = Array.from({ length: settings?.tools ?? 0 }, (_, index) =>
          makeCall(`tool${index}`, `call${turn}.${index}`),
        );
        const message = makeAssistantMessage(
          calls.length > 0 ? calls : [{ type: "text", text: "done" }],
        );
        stream.push({ type: "start", partial: makeAssistantMessage([]) });
        let stop: (() => void) | undefined;
        if (settings?.live) {
          stop =
            options?.onActiveResponse?.({
              needsContinuation: () => false,
              steer: (messages: readonly UserMessage[]) => {
                trace.push(
                  `reserved ${messages
                    .map((entry) => label(entry))
                    .filter((name) => !isResult(name))
                    .join(", ")}`,
                );
                return new Promise((resolve) => {
                  answer = resolve;
                });
              },
            }) ?? undefined;
        }
        act("response starts");
        await setImmediate();
        if (settings?.streamed) {
          for (const [contentIndex, toolCall] of calls.entries()) {
            const partial = makeAssistantMessage(calls.slice(0, contentIndex + 1));
            stream.push({ type: "toolcall_end", contentIndex, toolCall, partial });
            await setImmediate();
            act(`after ${toolCall.id} arrives`);
            await setImmediate();
          }
        }
        act("response ends");
        await setImmediate();
        answer?.(settings?.acknowledges ?? false);
        answer = undefined;
        stop?.();
        finishMessageStream(stream, message);
      })();
      return stream;
    },
  });
  setInternalBackgroundResults(agent, {
    take: (next) => {
      asked = next.id;
      return finished.splice(0);
    },
    onTurnAccepted: () => undefined,
  });
  agent.subscribe((event) => {
    if (event.type === "tool_execution_start" || event.type === "tool_execution_end") {
      trace.push(`${event.type} ${event.toolCallId}`);
      act(`at ${event.type} ${event.toolCallId}`);
    } else if (event.type === "message_end" && !isResult(label(event.message))) {
      trace.push(`saved ${label(event.message)}`);
    }
  });
  await agent.prompt("go").catch((error: unknown) => trace.push(`failed ${String(error)}`));
  trace.push(`left ${agent.hasQueuedMessages()}`);
  return { trace, results };
}
