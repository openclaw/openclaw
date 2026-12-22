import { expect, it } from "vitest";
import { createStubTool } from "../test-helpers/agent-tool-stubs.js";
import {
  applySessionForkRequest,
  selectCompatibleSessionFork,
  selectSessionForkToolSupport,
} from "./session-fork-request.js";
import { describeSessionToolDefinition } from "./session-tool-definition.js";

const responses = { api: "openai-responses" as const, allowedTools: [] };
const user = (text: string) => ({ role: "user", content: [{ type: "input_text", text }] });
const call = (id: string) => ({ type: "function_call", call_id: id, name: "lookup" });
const output = (id: string) => ({ type: "function_call_output", call_id: id, output: "1" });

it("sends the parent's request, then only the fork's own items, in the parent's ID spelling", () => {
  const parent = {
    model: "m",
    instructions: "Stable instructions",
    tools: [{ type: "function", name: "lookup" }],
    reasoning: { effort: "high" },
    input: [user("Parent question"), user("Runtime note"), call("call_sent"), output("call_sent")],
  };
  // Rebuilt history orders the note first and keeps the ID the parent's stream rewrote.
  const payload: Record<string, unknown> = {
    model: "m",
    instructions: "Rebuilt instructions",
    input: [
      user("Runtime note"),
      user("Parent question"),
      call("call_raw"),
      output("call_raw"),
      user("Review only"),
    ],
  };
  applySessionForkRequest(payload, { preparedRequest: parent, ownOutputLimit: false }, responses);
  expect(payload).toEqual({
    ...parent,
    input: [...parent.input, user("Review only")],
    tool_choice: "none",
  });
});

it("keeps the fork's own transport handles and rebuilt continuation requests", () => {
  const signal = new AbortController().signal;
  const contents = [{ role: "model", parts: [{ functionCall: { args: { value: null } } }] }];
  const payload = { contents: [...contents], config: { abortSignal: signal } };
  const preparedRequest = { contents, config: { abortSignal: AbortSignal.abort(), top_k: 4 } };
  applySessionForkRequest(
    payload,
    { preparedRequest, ownOutputLimit: false },
    { api: "google-generative-ai", allowedTools: [] },
  );
  expect(payload).toEqual({ contents, config: { abortSignal: signal, top_k: 4 } });
  expect(payload.config.abortSignal).toBe(signal);

  // A continuation carries only its delta; the fork sends its full rebuilt history instead.
  const rebuilt = { input: [user("Parent question"), user("Review only")] };
  applySessionForkRequest(
    rebuilt,
    {
      preparedRequest: { previous_response_id: "resp_1", input: [user("Continue")] },
      ownOutputLimit: false,
    },
    responses,
  );
  expect(rebuilt).toEqual({ input: [user("Parent question"), user("Review only")] });
});

it.each([
  ["ollama", { type: "function", name: "exec" }, undefined],
  ["ollama", { type: "google_search" }, "cannot disable provider-hosted tools"],
  ["anthropic-messages", { type: "web_search_20250305", name: "web_search" }, undefined],
] as const)("disables %s tools %j in a tool-free fork", (api, tool, failure) => {
  const payload = { tools: [tool], tool_choice: "auto" };
  const apply = () =>
    applySessionForkRequest(payload, { ownOutputLimit: false }, { api, allowedTools: [] });
  if (failure) {
    expect(apply).toThrow(failure);
    return;
  }
  apply();
  expect(payload.tool_choice).toEqual(api === "anthropic-messages" ? { type: "none" } : "auto");
});

it("replays for a fork that runs tools only when the parent lists them and no hosted tool", () => {
  const own = { input: [user("Q"), user("Review")], max_output_tokens: 512 };
  const parent = (tools: unknown[]) => ({
    tools,
    max_output_tokens: 32_000,
    input: [user("Q")],
  });
  const fork = (tools: unknown[], ownOutputLimit = false) => {
    const payload = structuredClone(own);
    applySessionForkRequest(
      payload,
      { preparedRequest: parent(tools), ownOutputLimit },
      { api: "openai-responses", allowedTools: ["note"] },
    );
    return payload;
  };
  const note = { type: "function", name: "note" };
  expect(fork([note])).toEqual({ ...parent([note]), input: own.input });
  // The caller's own output limit survives the replay.
  expect(fork([note], true)).toMatchObject({ tools: [note], max_output_tokens: 512 });
  // The parent never listed the fork's tool, or listed one the provider runs itself.
  expect(fork([{ type: "function", name: "other" }])).toEqual(own);
  expect(fork([note, { type: "web_search" }])).toEqual(own);
});

it("drops stale fork tools, cache key and request together on wire route changes", () => {
  const target = { id: "original", api: "openai-responses", baseUrl: "https://one.example" };
  const fork = {
    pin: { target, prefix: "old", tools: [] },
    preparedRequest: { model: "original" },
    livePromptCacheKey: "key",
    liveTarget: target,
    ownOutputLimit: true,
  };
  expect(selectCompatibleSessionFork(fork, target)).toBe(fork);
  for (const enabled of [true, false]) {
    const model = { ...target, compat: { supportsTools: enabled } };
    for (const saved of [
      { pin: { ...fork.pin, modelToolsEnabled: !enabled } },
      { preparedModelToolsEnabled: !enabled },
    ]) {
      expect(selectCompatibleSessionFork({ ...fork, ...saved }, model)).toEqual({
        ownOutputLimit: true,
      });
    }
  }
  for (const change of [{ id: "new" }, { api: "other" }, { baseUrl: "https://two.example" }]) {
    expect(selectCompatibleSessionFork(fork, { ...target, ...change })).toEqual({
      ownOutputLimit: true,
    });
  }
});

it("keeps a compatible fork intact and drops both saved inputs when model tools disappear", () => {
  const preparedRequest = {
    instructions: "Parent",
    input: [user("Question")],
    tools: [{ type: "function", name: "read" }],
  };
  const pin = { prefix: "Parent", tools: [describeSessionToolDefinition(createStubTool("read"))] };
  const fork = { ownOutputLimit: true, pin, preparedRequest };
  const unavailable = { compat: { supportsTools: false } };
  expect(selectSessionForkToolSupport(fork, {})).toBe(fork);
  const fresh = selectSessionForkToolSupport(fork, unavailable);
  expect(fresh).toEqual({ ownOutputLimit: true });
  const payload = { instructions: "Current", input: [user("Question"), user("Follow-up")] };
  applySessionForkRequest(payload, fresh, responses);
  expect(payload).toEqual({
    instructions: "Current",
    input: [user("Question"), user("Follow-up")],
  });
  expect(fork.preparedRequest).toBe(preparedRequest);
  expect(fork.pin).toBe(pin);
});

it("checks the live body even before a fork has a persisted pin", () => {
  const preparedRequest = { config: { tools: [{ functionDeclarations: [{ name: "read" }] }] } };
  const fork = { ownOutputLimit: false, preparedRequest };
  expect(selectSessionForkToolSupport(fork, { compat: { supportsTools: false } })).toEqual({
    ownOutputLimit: false,
  });
  expect(
    selectSessionForkToolSupport(
      { ...fork, preparedModelToolsEnabled: false, preparedRequest: {} },
      {},
    ),
  ).toEqual({ ownOutputLimit: false });
});
