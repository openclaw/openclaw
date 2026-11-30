import { setTimeout as delay } from "node:timers/promises";
import type { StreamFn } from "openclaw/plugin-sdk/agent-core";
import { createAssistantMessageEventStream, type AssistantMessage } from "openclaw/plugin-sdk/llm";
import { expect, it, vi } from "vitest";
import { makeProviderModel } from "../../../packages/ai/src/providers/provider-model.test-support.js";
import { createFoundryLocalStream } from "./stream.js";

const model = makeProviderModel("openai-completions", "foundry-local", "phi:1", {
  reasoning: false,
});

function harness() {
  const release = vi.fn();
  const ensure = vi.fn(async () => ({ baseUrl: "http://127.0.0.1:4100", release }));
  const inner = createAssistantMessageEventStream();
  const underlying = vi.fn<StreamFn>(async () => inner);
  const finish = (stopReason: AssistantMessage["stopReason"]) => {
    const message = {
      role: "assistant",
      content: [],
      api: model.api,
      provider: model.provider,
      model: model.id,
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason,
      timestamp: Date.now(),
    } as AssistantMessage;
    inner.push(
      stopReason === "stop" || stopReason === "length"
        ? { type: "done", reason: stopReason, message }
        : { type: "error", reason: stopReason as "aborted", error: message },
    );
    inner.end(message);
  };
  return {
    release,
    ensure,
    underlying,
    finish,
    run: createFoundryLocalStream({ ensure }, underlying),
  };
}

it.each([
  ["stop", "complete"],
  ["length", "complete"],
  ["aborted", "abandoned"],
  ["error", "abandoned"],
] as const)(
  "holds the model lease until a %s generation settles, then releases it %s",
  async (stopReason, outcome) => {
    const { release, ensure, underlying, finish, run } = harness();
    const controller = new AbortController();
    const stream = await run(model, { messages: [] }, { signal: controller.signal });
    expect(ensure).toHaveBeenCalledExactlyOnceWith("phi:1", controller.signal);
    expect(underlying.mock.calls[0]?.[0]).toMatchObject({ baseUrl: "http://127.0.0.1:4100/v1" });
    await delay(10);
    expect(release).not.toHaveBeenCalled();
    finish(stopReason);
    await stream.result();
    await vi.waitFor(() => expect(release).toHaveBeenCalledExactlyOnceWith(outcome));
  },
);

it("releases the lease when the transport fails to start", async () => {
  const { release, underlying, run } = harness();
  underlying.mockRejectedValueOnce(new Error("connect refused"));
  await expect(run(model, { messages: [] })).rejects.toThrow("connect refused");
  expect(release).toHaveBeenCalledExactlyOnceWith("complete");
});

it("rejects other providers and tool-bearing turns before loading a model", async () => {
  const { ensure, run } = harness();
  await expect(run({ ...model, provider: "openai" }, { messages: [] })).rejects.toThrow(
    "cannot serve provider openai",
  );
  const tools = [{ name: "exec", description: "", parameters: { type: "object" } }];
  await expect(run(model, { messages: [], tools } as never)).rejects.toThrow("text-only");
  expect(ensure).not.toHaveBeenCalled();
});
