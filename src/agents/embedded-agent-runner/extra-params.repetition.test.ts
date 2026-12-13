import { setImmediate } from "node:timers/promises";
import { createAssistantMessageEventStream } from "@openclaw/ai/event-stream";
import type { AssistantMessage, Message } from "@openclaw/llm-core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  finishMessageStream,
  makeAssistantMessage,
  model,
  reply,
} from "../../../packages/agent-core/src/agent-loop.test-support.js";
import { Agent } from "../../../packages/agent-core/src/agent.js";
import { irregularPhraseLoop } from "../../../packages/agent-core/src/repetition-guard.test-fixtures.js";
import type { StreamFn } from "../../../packages/agent-core/src/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { applyExtraParamsToAgent, resolvePreparedExtraParams } from "./extra-params.js";
import { testing } from "./extra-params.test-support.js";

beforeEach(() => testing.setProviderRuntimeDepsForTest());
afterEach(() => testing.resetProviderRuntimeDepsForTest());

const modelRef = `${model.provider}/${model.id}`;
const marker = "[Repetitive output stopped]";
const config: OpenClawConfig = {
  agents: { defaults: { models: { [modelRef]: { params: { repetitionGuard: "aggressive" } } } } },
};

async function runConfiguredResponse(
  cfg: OpenClawConfig,
  kind: "text" | "thinking" | "terminal" | "prepared" = "text",
  agentId?: string,
) {
  const requests: Message[][] = [];
  const observed = { sent: 0, aborted: false };
  let producer = Promise.resolve();
  const streamFn: StreamFn = (_model, context, options) => {
    requests.push(structuredClone(context.messages));
    if (requests.length > 1) {
      return reply(makeAssistantMessage([{ type: "text", text: "Recovered." }]));
    }
    const stream = createAssistantMessageEventStream();
    const block: AssistantMessage["content"][number] =
      kind === "thinking" ? { type: "thinking", thinking: "" } : { type: "text", text: "" };
    const message = makeAssistantMessage([
      { type: "text", text: "Earlier answer stays intact." },
      block,
    ]);
    message.providerReplay = {
      v: 1,
      type: "test-checkpoint",
      data: "opaque state containing discarded output",
      api: model.api,
      provider: model.provider,
      model: model.id,
    };
    options?.signal?.addEventListener(
      "abort",
      () => {
        observed.aborted = true;
      },
      { once: true },
    );
    producer = (async () => {
      stream.push({ type: "start", partial: makeAssistantMessage([]) });
      for (let offset = 0; offset < irregularPhraseLoop.length; offset += 1024) {
        if (options?.signal?.aborted) {
          break;
        }
        const delta = irregularPhraseLoop.slice(offset, offset + 1024);
        observed.sent += delta.length;
        if (block.type === "thinking") {
          block.thinking += delta;
          stream.push({ type: "thinking_delta", contentIndex: 1, delta, partial: message });
        } else {
          block.text += delta;
          if (kind !== "terminal") {
            stream.push({ type: "text_delta", contentIndex: 1, delta, partial: message });
          }
        }
        if (kind !== "terminal") {
          await setImmediate();
        }
      }
      finishMessageStream(stream, message);
    })();
    return stream;
  };
  const agent = new Agent({ initialState: { model }, streamFn });
  const preparedExtraParams =
    kind === "prepared"
      ? resolvePreparedExtraParams({ cfg, provider: model.provider, modelId: model.id, agentId })
      : undefined;
  applyExtraParamsToAgent(
    agent,
    kind === "prepared" ? {} : cfg,
    model.provider,
    model.id,
    undefined,
    undefined,
    agentId,
    undefined,
    undefined,
    undefined,
    undefined,
    kind === "prepared" ? { preparedExtraParams } : undefined,
  );
  await agent.prompt("Give me an answer.");
  await producer;
  return { agent, requests, observed };
}

describe("configured repetition protection", () => {
  it.each(["text", "thinking", "terminal", "prepared"] as const)(
    "quarantines an opted-in irregular %s loop before the next request",
    async (kind) => {
      const { agent, requests, observed } = await runConfiguredResponse(config, kind);
      expect(requests).toHaveLength(1);
      expect(agent.state.messages.at(-1)).toMatchObject({
        stopReason: "error",
        errorCode: "openclaw_repetitive_output",
        providerReplay: undefined,
        content: [
          { type: "text", text: "Earlier answer stays intact." },
          { type: "text", text: marker },
        ],
      });
      if (kind !== "terminal") {
        expect(observed.aborted).toBe(true);
        expect(observed.sent).toBeLessThan(32_000);
      }
      await agent.prompt("Try a shorter answer.");
      expect(requests).toHaveLength(2);
      expect(JSON.stringify(requests[1])).toContain(marker);
      expect(JSON.stringify(requests[1])).not.toContain("Let me");
      expect(JSON.stringify(requests[1])).not.toContain("opaque state");
    },
  );

  it.each([undefined, "standard", "invalid", true])(
    "preserves the existing detector without an exact opt-in: %s",
    async (repetitionGuard) => {
      const cfg = {
        agents: { defaults: { models: { [modelRef]: { params: { repetitionGuard } } } } },
      };
      const { agent, observed } = await runConfiguredResponse(cfg);
      expect(observed.sent).toBe(irregularPhraseLoop.length);
      expect(agent.state.messages.at(-1)).toMatchObject({
        stopReason: "stop",
        content: [
          { type: "text", text: "Earlier answer stays intact." },
          { type: "text", text: irregularPhraseLoop },
        ],
      });
    },
  );

  it("lets an agent override the shared opt-in and clears it for another model", async () => {
    const { agent } = await runConfiguredResponse(
      {
        agents: {
          ...config.agents,
          entries: {
            careful: { models: { [modelRef]: { params: { repetitionGuard: "standard" } } } },
          },
        },
      },
      "text",
      "careful",
    );
    expect(agent.state.messages.at(-1)).toMatchObject({ stopReason: "stop" });
    applyExtraParamsToAgent(agent, config, model.provider, model.id);
    const response = makeAssistantMessage([{ type: "text", text: irregularPhraseLoop }]);
    agent.streamFn = (selectedModel) => reply({ ...response, model: selectedModel.id });
    await agent.prompt("Repeat the test.");
    expect(agent.state.messages.at(-1)).toMatchObject({ errorCode: "openclaw_repetitive_output" });
    agent.state.model = { ...model, id: "another-model" };
    applyExtraParamsToAgent(agent, config, model.provider, agent.state.model.id);
    await agent.prompt("Deliver the data.");
    expect(agent.state.messages.at(-1)).toMatchObject({
      stopReason: "stop",
      model: "another-model",
      content: response.content,
    });
  });
});
