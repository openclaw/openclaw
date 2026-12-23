import { expect, it } from "vitest";
import { isAgentToolExecutionAvailable } from "../agent-tool-availability.js";
import { createStubTool } from "../test-helpers/agent-tool-stubs.js";
import { COMPUTER_TOOL_ACTIONS, createComputerToolSchema } from "../tools/computer-tool-schema.js";
import {
  applySessionForkRequest,
  listSessionForkTools,
  selectCompatibleSessionFork,
  type SessionForkPin,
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

it("replays the parent's request when it lacks only optional fork tools", () => {
  const parent = {
    model: "m",
    instructions: "Stable instructions",
    tools: [{ type: "function", name: "read" }],
    input: [user("Parent question")],
  };
  const fork = (optionalTools?: string[]) => {
    const payload: Record<string, unknown> = {
      model: "m",
      instructions: "Rebuilt instructions",
      tools: [{ type: "function", name: "read" }],
      input: [user("Parent question"), user("Side question")],
    };
    applySessionForkRequest(
      payload,
      { preparedRequest: parent, ownOutputLimit: false, ...(optionalTools && { optionalTools }) },
      { api: "openai-responses", allowedTools: ["read", "web_fetch"] },
    );
    return payload.instructions;
  };

  expect(fork(["web_fetch"])).toBe("Stable instructions");
  expect(fork()).toBe("Rebuilt instructions");
});

it("matches large prefix strings by value and preserves the fork's own suffix", () => {
  const large = "Fixture result with punctuation: []{} and whitespace. ".repeat(1_024);
  const nulPrefixed = "\x000";
  const inputs = [user(nulPrefixed), { ...output("call_parent"), output: large }];
  const parent = { input: inputs };
  const suffix = user("Review only");
  const makeFork = (result: string) => ({
    input: [user(nulPrefixed), { ...output("call_fork"), output: result }, suffix],
  });
  const equivalent = makeFork(Buffer.from(large).toString());
  applySessionForkRequest(
    equivalent,
    { preparedRequest: parent, ownOutputLimit: false },
    responses,
  );
  expect(JSON.stringify(equivalent)).toBe(JSON.stringify({ input: [...inputs, suffix] }));

  const changed = makeFork(`${large}.`);
  const expected = JSON.stringify(changed);
  applySessionForkRequest(changed, { preparedRequest: parent, ownOutputLimit: false }, responses);
  expect(JSON.stringify(changed)).toBe(expected);
});

it("preserves raw JSON bytes without sharing the parent's mutable containers", () => {
  if (!("rawJSON" in JSON) || typeof JSON.rawJSON !== "function") {
    return;
  }
  const raw = JSON.rawJSON("9007199254740993");
  const parent = { input: [{ role: "user", content: [raw] }], instructions: "stable" };
  const child = { input: [{ role: "user", content: [raw] }] };
  applySessionForkRequest(child, { preparedRequest: parent, ownOutputLimit: false }, responses);
  expect(JSON.stringify(child)).toBe(JSON.stringify(parent));
  expect(child.input[0]?.content).not.toBe(parent.input[0]?.content);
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
  ["azure-openai-responses", { type: "web_search" }, undefined],
] as const)("disables %s tools %j in a tool-free fork", (api, tool, failure) => {
  const payload = { tools: [tool], tool_choice: "auto" };
  const apply = () =>
    applySessionForkRequest(
      payload,
      { ownOutputLimit: false },
      { api, allowedTools: [], nativeWebSearchAllowedByToolPolicy: true },
    );
  if (failure) {
    expect(apply).toThrow(failure);
    return;
  }
  apply();
  expect(payload.tool_choice).toEqual(
    api === "anthropic-messages"
      ? { type: "none" }
      : api === "azure-openai-responses"
        ? "none"
        : "auto",
  );
});

it("replays for a fork that runs tools only when the parent lists them", () => {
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
  expect(fork([note], true)).toMatchObject({ tools: [note], max_output_tokens: 512 });
  const search = { type: "web_search" };
  expect(fork([note, search])).toEqual(own);
  expect(fork([{ type: "function", name: "other" }])).toEqual(own);
});

it.each([
  [true, true, true],
  [false, false, false],
  [undefined, false, false],
  [true, false, false],
  [false, true, false],
] as const)(
  "keeps the current Messages search grant when reusing a prepared prefix (%s, %s)",
  (admission, listed, expected) => {
    const note = { name: "note", input_schema: { type: "object" } };
    const search = { name: "web_search", type: "web_search_20250305" };
    const question = { role: "user", content: "Question" };
    const preparedRequest = { system: "Parent", messages: [question], tools: [note, search] };
    const payload = {
      system: "Current",
      messages: [question, { role: "user", content: "Review" }],
      tools: listed ? [note, search] : [note],
    };
    applySessionForkRequest(
      payload,
      { preparedRequest, ownOutputLimit: false },
      {
        api: "anthropic-messages",
        allowedTools: ["note"],
        nativeWebSearchAllowedByToolPolicy: admission,
      },
    );
    expect(payload.tools).toEqual(expected ? [note, search] : [note]);
    expect(payload.system).toBe(expected ? "Parent" : "Current");
  },
);

it.each(["openai-responses", "azure-openai-responses"] as const)(
  "reuses %s search only with the current fork's admitted tool surface",
  (api) => {
    const read = { type: "function", name: "read" };
    const hosted = { type: "web_search" };
    const parent = { input: [user("Q")], instructions: "Parent", tools: [read, hosted] };
    for (const granted of [false, true]) {
      const payload: Record<string, unknown> = {
        input: [user("Q"), user("Continue")],
        instructions: "Fresh",
        tools: [read, hosted],
        tool_choice: hosted,
      };
      applySessionForkRequest(
        payload,
        { preparedRequest: parent, ownOutputLimit: false },
        { api, allowedTools: ["read"], nativeWebSearchAllowedByToolPolicy: granted },
      );
      expect(payload.tools).toEqual(granted ? [read, hosted] : [read]);
      expect(payload.instructions).toBe(granted ? "Parent" : "Fresh");
      expect(payload.tool_choice).toBeUndefined();
    }
  },
);

it("preserves a current text-only choice when replaying an admitted Azure prefix", () => {
  const tools = [{ type: "function", name: "read" }, { type: "web_search" }];
  const parent = { input: [user("Q")], instructions: "parent", tools, tool_choice: "auto" };
  const payload = {
    ...parent,
    instructions: "fresh",
    input: [...parent.input, user("Summarize")],
    tool_choice: "none",
  };
  applySessionForkRequest(
    payload,
    { preparedRequest: parent, ownOutputLimit: false },
    {
      api: "azure-openai-responses",
      allowedTools: ["read"],
      nativeWebSearchAllowedByToolPolicy: true,
    },
  );
  expect(payload).toMatchObject({ instructions: "parent", tools, tool_choice: "none" });
});

it("keeps the fork's remaining local tool-selection constraint", () => {
  const read = { type: "function", name: "read" };
  const search = { type: "web_search" };
  const payload = {
    tools: [read, search],
    tool_choice: { type: "allowed_tools", mode: "required", tools: [read, search] },
  };
  applySessionForkRequest(
    payload,
    { ownOutputLimit: false },
    {
      api: "azure-openai-responses",
      allowedTools: ["read"],
      nativeWebSearchAllowedByToolPolicy: false,
    },
  );
  expect(payload).toEqual({
    tools: [read],
    tool_choice: { type: "allowed_tools", mode: "required", tools: [read] },
  });
});

it("keeps the fork's own search limits instead of a differently configured prefix", () => {
  const search = { type: "web_search_20250305", name: "web_search", max_uses: 1 };
  const note = { name: "note", input_schema: { type: "object" } };
  const messages = [{ role: "user", content: "Question" }];
  const preparedRequest = { system: "Parent", messages, tools: [note, { ...search, max_uses: 2 }] };
  const payload = { system: "Current", messages, tools: [note, search] };
  applySessionForkRequest(
    payload,
    { preparedRequest, ownOutputLimit: false },
    { api: "anthropic-messages", allowedTools: ["note"], nativeWebSearchAllowedByToolPolicy: true },
  );
  expect(payload).toEqual({ system: "Current", messages, tools: [note, search] });
});

it("does not reuse a Messages request after an opaque alias changes upstream", () => {
  const messages = [{ role: "user", content: "Question" }];
  const preparedRequest = { model: "target-a", system: "Saved", messages };
  const payload = { model: "target-b", system: "Fresh", messages };
  const run = { api: "anthropic-messages" as const, allowedTools: ["note"] };
  const fork = { preparedRequest, ownOutputLimit: false };
  applySessionForkRequest(payload, fork, { ...run, allowedTools: [] });
  expect(payload).toEqual({ model: "target-b", system: "Fresh", messages });
  for (const mode of ["cachePrewarm", "cachedReply"] as const) {
    expect(() => applySessionForkRequest(payload, { ...fork, [mode]: true }, run)).toThrow(
      /model/i,
    );
  }
});

it("keeps the session's tool choice in a cache prewarm", () => {
  const request = () => ({
    model: "m",
    tools: [{ type: "function", name: "lookup" }],
    prompt_cache_options: { prewarm: true },
    input: [user("Parent question"), user(".")],
  });
  const payload: Record<string, unknown> = request();
  applySessionForkRequest(payload, { ownOutputLimit: false, cachePrewarm: true }, responses);
  expect(payload).toEqual(request());
});

it("retains pinned schema bytes when an equivalent rebuilt tool orders its fields differently", () => {
  const tool = { ...createStubTool("write"), parameters: { type: "object", properties: {} } };
  const pin = {
    prefix: "System",
    tools: [
      { ...describeSessionToolDefinition(tool), parameters: { properties: {}, type: "object" } },
    ],
  };
  const [listed] = listSessionForkTools(pin, [tool]);
  expect(JSON.stringify(listed!.parameters)).toBe(JSON.stringify(pin.tools[0]!.parameters));
  expect(listed!.execute).toBe(tool.execute);
});

it("replays only the source tool definitions when discovery changes before a cache prewarm", () => {
  const computer = {
    ...createStubTool("computer"),
    parameters: createComputerToolSchema(COMPUTER_TOOL_ACTIONS),
  };
  const updated = {
    ...computer,
    parameters: createComputerToolSchema([...COMPUTER_TOOL_ACTIONS, "get_browser_state"]),
  };
  const missing = createStubTool("source_only");
  const extra = createStubTool("fork_only");
  const pin = { prefix: "System", tools: [missing, computer].map(describeSessionToolDefinition) };
  const rebuilt = [extra, updated];

  const prewarm = listSessionForkTools(pin, rebuilt, { cachePrewarm: true });
  expect(prewarm.map(describeSessionToolDefinition)).toEqual(pin.tools);
  expect(prewarm.some(isAgentToolExecutionAvailable)).toBe(false);

  const ordinary = listSessionForkTools(pin, rebuilt);
  expect(ordinary.map(describeSessionToolDefinition)).toEqual(
    [missing, updated, extra].map(describeSessionToolDefinition),
  );
  expect(ordinary.map(isAgentToolExecutionAvailable)).toEqual([false, true, true]);
});

it("keeps tool_choice and service_tier intact on cachePrewarm", () => {
  const payload: Record<string, unknown> = {
    model: "gpt-5.6",
    service_tier: "priority",
    tools: [{ type: "function", name: "exec" }],
    tool_choice: "auto",
    input: [user("hello")],
  };
  const pin: SessionForkPin = { prefix: "System", tools: [] };
  applySessionForkRequest(payload, { pin, ownOutputLimit: false, cachePrewarm: true }, responses);
  expect(payload.tool_choice).toBe("auto");
  expect(payload.service_tier).toBe("priority");
});

it("keeps a compatible fork intact and drops both saved inputs when model tools disappear", () => {
  const preparedRequest = {
    instructions: "Parent",
    input: [user("Question")],
    tools: [{ type: "function", name: "read" }],
  };
  const pin = { prefix: "Parent", tools: [describeSessionToolDefinition(createStubTool("read"))] };
  const fork = { ownOutputLimit: true, pin, preparedRequest, toolRefusalNote: "Read only." };
  const unavailable = { compat: { supportsTools: false } };
  expect(selectCompatibleSessionFork(fork, {})).toBe(fork);
  const fresh = selectCompatibleSessionFork(fork, unavailable);
  expect(fresh).toEqual({ ownOutputLimit: true, toolRefusalNote: "Read only." });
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
  expect(selectCompatibleSessionFork(fork, { compat: { supportsTools: false } })).toEqual({
    ownOutputLimit: false,
  });
  expect(
    selectCompatibleSessionFork(
      { ...fork, preparedModelToolsEnabled: false, preparedRequest: {} },
      {},
    ),
  ).toEqual({ ownOutputLimit: false });
});

it.each(["cachedReply", "cachePrewarm"] as const)("requires a compatible prompt for %s", (mode) => {
  const pin = { prefix: "No tools", tools: [], modelToolsEnabled: false };
  const fork = { ownOutputLimit: false, [mode]: true as const, pin };
  expect(selectCompatibleSessionFork(fork, { compat: { supportsTools: false } })).toBe(fork);
  expect(() => selectCompatibleSessionFork(fork, {})).toThrow(
    mode === "cachePrewarm"
      ? "Cache prewarm is not available with changed tool support"
      : "Model tool support changed",
  );
  expect(selectCompatibleSessionFork({ ownOutputLimit: false, pin }, {})).toEqual({
    ownOutputLimit: false,
  });
});

it.each(["pinned", "live"] as const)("binds a %s fork to the original model route", (kind) => {
  const target = { id: "wire-a", api: "openai-responses", baseUrl: "https://router.example/v1" };
  const fork = {
    ownOutputLimit: true,
    preparedRequest: { instructions: "wire-a" },
    ...(kind === "pinned"
      ? { pin: { prefix: "first", tools: [], target } }
      : { liveTarget: target, livePromptCacheKey: "parent" }),
  };
  expect(selectCompatibleSessionFork(fork, target)).toBe(fork);
  const alias = { ...target, id: "public-alias", wireModelId: target.id };
  expect(selectCompatibleSessionFork(fork, alias)).toBe(fork);
  expect(selectCompatibleSessionFork(fork, { ...alias, wireModelId: "wire-b" })).toEqual({
    ownOutputLimit: true,
  });
  for (const next of [
    { ...target, baseUrl: "https://second.example/v1" },
    { ...target, api: "openai-completions" },
    { ...target, id: "wire-b" },
  ]) {
    expect(selectCompatibleSessionFork(fork, next)).toEqual({ ownOutputLimit: true });
    expect(() => selectCompatibleSessionFork({ ...fork, cachedReply: true }, next)).toThrow(
      "Session model changed",
    );
    expect(() => selectCompatibleSessionFork({ ...fork, cachePrewarm: true }, next)).toThrow(
      "Cache prewarm is not available with",
    );
  }
});

it("drops a live cache key before the parent has sent a request when its target changes", () => {
  const fork = {
    ownOutputLimit: false,
    liveTarget: { id: "wire-a" },
    livePromptCacheKey: "parent",
  };
  expect(selectCompatibleSessionFork(fork, { id: "wire-a" })).toBe(fork);
  expect(selectCompatibleSessionFork(fork, { id: "wire-b" })).toEqual({ ownOutputLimit: false });
});
