import { randomUUID } from "node:crypto";
import { Check } from "typebox/value";
import { expect, it, vi } from "vitest";
import { memoryFixture } from "./memory-provider.test-support.js";
import { SearchOutput } from "./retrieval-contract.js";
import { useTestTempDirs } from "./test-support.js";

const tempDirs = useTestTempDirs();

it("recovers a dated passage only from the explicitly remembered, still-visible window", async () => {
  const f = await memoryFixture(tempDirs);
  const entries = new Map<string, unknown>();
  Object.assign(f.api.runtime.state, {
    openKeyedStoreV2: () => ({
      register: (key: string, value: unknown) => entries.set(key, value),
      entries: () => Array.from(entries, ([key, value]) => ({ key, value })),
    }),
  });
  const through = Date.now();
  const source = { sessionKey: "agent:main:teaching", sessionId: f.sessionId };
  const hit = { ...source, role: "user", timestamp: through, snippet: "x".repeat(500) + "…" };
  const search = vi.fn().mockResolvedValue({ results: [hit] });
  Object.assign(f.api.runtime, { gateway: { request: search } });
  const ctx = {
    ...source,
    agentId: "main",
    runId: "teach",
    trigger: "user",
    memoryAudience: f.context.authority.audience,
    assertMemoryAudienceCurrent: f.context.assertCurrent,
    toolAuthority: { allows: () => true, routeForPluginTool: () => "direct" },
  };
  const prepare = async (prompt: string, context = ctx) => {
    for (const hook of f.hookList.before_prompt_build!) {
      await hook({ prompt, messages: [] }, context);
    }
  };
  const end = () =>
    f.hooks.agent_end?.(
      {
        success: true,
        messages: [],
        originalUserMessage: { ...source, entryId: "recorded-request" },
      },
      {
        ...ctx,
        assertMemoryAudienceCurrent: () => {
          throw new Error("Source turn ended");
        },
      },
    );
  const ask = { ...ctx, runId: "ask", sessionKey: "agent:main:question", sessionId: randomUUID() };
  const read = async (allowHistory = true) => {
    await prepare("What did she wear?", {
      ...ask,
      toolAuthority: { ...ask.toolAuthority, allows: () => allowHistory },
    });
    return f.service.grep({ query: "amber" }, { ...f.tool, tool: { ...f.tool.tool, ...ask } });
  };
  const request = "Please remember this conversation.";
  const transcript =
    request + "\n\nTimestamp: 2023-05-08\nLee: Jo, the ship sailed.\nJo: I saw it, Lee.";
  for (const withdrawn of [
    "Save this chat: actually, don’t save it.",
    request + "\nNote: Do not save this conversation.\nReason: It contains private information.",
    transcript + "\nNote: Only save the ship's name.",
    request +
      "\n\nTimestamp: 2023-05-08\nNote: Do not save it.\nReason: Private.\nNote: I mean it.\nReason: Personal.",
  ]) {
    await prepare(withdrawn);
    await end();
  }
  expect(await read()).not.toHaveProperty("conversationPassages");
  expect(search).not.toHaveBeenCalled();
  await prepare("Please remember this conversation.\n\n> She wore an amber pin.");
  await end();
  expect(await read(false)).not.toHaveProperty("conversationPassages");
  const result = await read();
  expect(Check(SearchOutput, result)).toBe(true);
  expect(result.conversationPassages).toEqual([
    { date: new Date(through).toISOString(), text: hit.snippet },
  ]);
  expect(entries.get(source.sessionId)).toEqual({
    sessionKey: source.sessionKey,
    throughEntryId: "recorded-request",
  });
  search.mockResolvedValue({ results: [] });
  expect(await read()).not.toHaveProperty("conversationPassages");
  entries.clear();
  await prepare(transcript);
  await end();
  expect(entries.has(source.sessionId)).toBe(true);
  await f.save("Amber", "An amber pin");
  await read();
  expect(search).toHaveBeenCalledTimes(2);
});
