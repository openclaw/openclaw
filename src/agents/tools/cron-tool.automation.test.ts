import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { Agent } from "../../../packages/agent-core/src/agent.js";
import { resolveCronPayloadOutcome } from "../../cron/isolated-agent/helpers.js";
import {
  claimAgentRunContext,
  clearAgentRunContext,
  getAgentRunContext,
  registerAgentRunContext,
  releaseAgentRunContext,
} from "../../infra/agent-run-registry.js";
import type { AgentRunContext } from "../../infra/agent-run-registry.types.js";
import { createAssistantMessageEventStream } from "../../llm/utils/event-stream.js";
import { createCatalogCodeModeHarness, resetCodeModeTestState } from "../code-mode.test-support.js";
import { buildPayloads } from "../embedded-agent-runner/run/payloads.test-helpers.js";
import { createSubscribedSessionHarness } from "../embedded-agent-subscribe.e2e-harness.js";
import { makeAgentAssistantMessage } from "../test-helpers/agent-message-fixtures.js";
import { toolSearchTestModel } from "../tool-search-loop.test-support.js";
import {
  createToolSearchCatalogRef,
  createToolSearchTools,
  registerHeadlessToolSearchCatalog,
  TOOL_CALL_RAW_TOOL_NAME,
} from "../tool-search.js";
import {
  callGatewayMock,
  createTestCronTool,
  installCronToolTestFixture,
  readGatewayCall,
} from "./cron-tool.test-support.js";
import { getGatewayToolCallerIdentity } from "./gateway-caller-context.js";

const runId = "automation-result-run";
const jobId = "automation-result-job";
const sessionKey = "agent:main:cron:automation-result-job";
let ownedClaim: string | undefined;
const makeToolCall = (id: string, name: string, args: Record<string, unknown>) => ({
  type: "toolCall" as const,
  id,
  name,
  arguments: args,
});
type Invocation =
  NonNullable<AgentRunContext["cronRunsByJobId"]> extends Map<string, infer T> ? T : never;

function createInvocation(nextCheckEnabled = false, getToolResultMaxBytes?: () => number) {
  const invocation: Invocation = { nextCheckEnabled, assertCurrent: () => {} };
  ownedClaim = claimAgentRunContext(
    runId,
    {
      sessionKey,
      cronRunsByJobId: new Map([[jobId, invocation]]),
    },
    { trackOwner: true, ownsContext: true },
  );
  return {
    invocation,
    tool: createTestCronTool({
      runId,
      getToolResultMaxBytes,
      selfRemoveOnlyJobId: jobId,
      agentSessionKey: sessionKey,
    }),
  };
}

describe("automation invocation tools", () => {
  installCronToolTestFixture();
  afterEach(() => {
    releaseAgentRunContext(runId, ownedClaim);
    clearAgentRunContext(runId);
    ownedClaim = undefined;
  });

  it.each(["inactive", "active", "paced"] as const)(
    "describes available invocation actions for a %s automation",
    (state) => {
      const invocation = state === "inactive" ? undefined : createInvocation(state === "paced");
      const tool = invocation?.tool ?? createTestCronTool({ runId, selfRemoveOnlyJobId: jobId });
      expect(tool.description.includes("scratch_get")).toBe(state !== "inactive");
      expect(tool.description.includes("record_result")).toBe(state !== "inactive");
      expect(tool.description.includes("next_check")).toBe(state === "paced");
      const conversation = { agentSessionKey: "agent:main:main" };
      const user = createTestCronTool(conversation);
      const scheduled = createTestCronTool({ ...conversation, runId, selfRemoveOnlyJobId: jobId });
      expect(scheduled.description).toBe(user.description);
      expect(scheduled.parameters).toEqual(user.parameters);
    },
  );

  it.each([
    {
      input: {},
      error: {
        name: "ToolInputError",
        status: 400,
        message: 'Set `in` to a non-empty duration string, for example `"5m"`.',
      },
    },
    ...["later", "0m"].map((value) => ({
      input: { in: value },
      error: {
        name: "Error",
        message: 'Set `in` to a duration greater than zero, for example `"5m"`.',
      },
    })),
  ])("explains how to fix a next check delay with input $input", async ({ input, error }) => {
    const { invocation, tool } = createInvocation(true);
    await expect(tool.execute("invalid", { action: "next_check", ...input })).rejects.toMatchObject(
      error,
    );
    expect(invocation.nextCheckMs).toBeUndefined();

    await expect(tool.execute("retry", { action: "next_check", in: "5m" })).resolves.toMatchObject({
      details: { ok: true, delayMs: 300_000 },
    });
    expect(invocation.nextCheckMs).toBe(300_000);
    expect(callGatewayMock).not.toHaveBeenCalled();
  });

  it("accepts one concise structured result without dispatching another turn", async () => {
    const { invocation, tool } = createInvocation();
    await expect(
      tool.execute("result", {
        action: "record_result",
        outcome: "no_change",
        summary: "  Nothing new.  ",
      }),
    ).resolves.toMatchObject({
      details: { ok: true, outcome: "no_change", summary: "Nothing new." },
    });
    expect(invocation.result).toEqual({ outcome: "no_change", summary: "Nothing new." });
    await expect(
      tool.execute("repeat", {
        action: "record_result",
        outcome: "no_change",
        summary: "Nothing new.",
      }),
    ).resolves.toMatchObject({
      details: { ok: true, outcome: "no_change", summary: "Nothing new." },
    });
    await expect(
      tool.execute("duplicate", {
        action: "record_result",
        outcome: "done",
        summary: "Changed my mind.",
      }),
    ).resolves.toMatchObject({
      details: {
        ok: true,
        outcome: "no_change",
        summary: "Nothing new.",
        warning: expect.stringContaining("record_result already accepted"),
      },
    });
    expect(invocation.result).toEqual({ outcome: "no_change", summary: "Nothing new." });
    expect(callGatewayMock).not.toHaveBeenCalled();
  });

  it("keeps a quiet scheduled run green when the model revises its accepted result", async () => {
    const { invocation, tool } = createInvocation();
    const accepted = "Nothing new since the 22:35 check; marker 15:08 UTC.";
    const turns = [
      [
        makeToolCall("first", tool.name, {
          action: "record_result",
          outcome: "no_change",
          summary: accepted,
        }),
      ],
      [
        makeToolCall("revised", tool.name, {
          action: "record_result",
          outcome: "no_change",
          summary: "Nothing new since the 22:35 check; marker 15:07 UTC.",
        }),
      ],
      [{ type: "text" as const, text: "NO_REPLY" }],
    ];
    const { emit, subscription } = createSubscribedSessionHarness({ runId: "revised-result" });
    const agent = new Agent({
      initialState: { model: toolSearchTestModel, tools: [tool] },
      streamFn: () => {
        const content = turns.shift() ?? [];
        const message = makeAgentAssistantMessage({
          content,
          stopReason: content.some((block) => block.type === "toolCall") ? "toolUse" : "stop",
        });
        const stream = createAssistantMessageEventStream();
        stream.push({
          type: "done",
          reason: message.stopReason === "toolUse" ? "toolUse" : "stop",
          message,
        });
        stream.end();
        return stream;
      },
    });
    const unsubscribe = agent.subscribe(emit);
    try {
      await agent.prompt("Run the scheduled check.");
      await subscription.waitForPendingEvents();
      const payloads = buildPayloads({
        isCronTrigger: true,
        assistantTexts: subscription.assistantTexts,
        lastAssistant: subscription.getCurrentAttemptAssistant(),
        lastToolError: subscription.getLastToolError(),
      });
      expect(invocation.result).toEqual({ outcome: "no_change", summary: accepted });
      expect(resolveCronPayloadOutcome({ payloads }).hasFatalErrorPayload).toBe(false);
    } finally {
      unsubscribe();
      subscription.unsubscribe();
    }
  });

  it("completes a Code Mode cell that revises the accepted result", async () => {
    const { invocation, tool } = createInvocation();
    onTestFinished(resetCodeModeTestState);
    const { complete } = createCatalogCodeModeHarness([tool]);
    const record = (summary: string) =>
      complete(
        `return await automations(${JSON.stringify({ action: "record_result", outcome: "no_change", summary })});`,
      );
    expect((await record("Marker 15:08 UTC.")).status).toBe("completed");
    expect(await record("Marker 15:07 UTC.")).toMatchObject({ status: "completed" });
    expect(invocation.result).toEqual({ outcome: "no_change", summary: "Marker 15:08 UTC." });
  });

  it("reports a missing outcome through Code Mode and accepts a corrected call", async () => {
    const { invocation, tool } = createInvocation();
    const execute = vi.spyOn(tool, "execute");
    onTestFinished(resetCodeModeTestState);
    const { complete } = createCatalogCodeModeHarness([tool]);
    for (const extra of [{ result: "no_change" }, { status: "no_change" }, {}]) {
      const input = JSON.stringify({ action: "record_result", ...extra });
      const failure = await complete(`return await automations(${input});`);
      expect(failure).toMatchObject({
        status: "failed",
        failurePhase: "bridge",
        code: "invalid_input",
        error: expect.stringContaining("outcome"),
      });
      expect(invocation.result).toBeUndefined();
    }
    expect(execute).toHaveBeenCalledTimes(3);
    const corrected = await complete(
      'return await automations({action:"record_result",outcome:"no_change"});',
    );
    expect(corrected.status).toBe("completed");
    expect(invocation.result).toEqual({ outcome: "no_change" });
  });

  it("accepts no_change without boilerplate and rejects invalid meaningful summaries", async () => {
    const { invocation, tool } = createInvocation();
    for (const summary of [undefined, "   ", "x".repeat(2001)]) {
      await expect(
        tool.execute("invalid", { action: "record_result", outcome: "progress", summary }),
      ).rejects.toThrow();
      expect(invocation.result).toBeUndefined();
    }
    await expect(
      tool.execute("quiet", { action: "record_result", outcome: "no_change" }),
    ).resolves.toMatchObject({ details: { ok: true, outcome: "no_change" } });
    expect(invocation.result).toEqual({ outcome: "no_change" });
  });

  it.each(["closed", "replacement", "released"] as const)(
    "retires retained result and scratch tools when the invocation is %s",
    async (reason) => {
      const { invocation, tool } = createInvocation();
      if (reason === "closed") {
        invocation.closed = true;
      } else if (reason === "replacement") {
        registerAgentRunContext(runId, {
          cronRunsByJobId: new Map([[jobId, { ...invocation }]]),
        });
      } else {
        releaseAgentRunContext(runId, ownedClaim);
      }
      await expect(
        tool.execute("stale-result", {
          action: "record_result",
          outcome: "done",
          summary: "Stale result.",
        }),
      ).rejects.toThrow("Automation invocation is no longer active");
      await expect(
        tool.execute("stale-scratch", {
          action: "scratch_set",
          content: "Stale checklist.",
          expectedRevision: 3,
        }),
      ).rejects.toThrow("Automation invocation is no longer active");
      expect(getAgentRunContext(runId)?.cronRunsByJobId?.get(jobId)?.result).toBeUndefined();
      expect(callGatewayMock).not.toHaveBeenCalled();
    },
  );

  it("reads every character of a large checkpoint at one revision through the bounded tool response", async () => {
    const { tool } = createInvocation();
    const content = JSON.stringify({ items: '"🐾\u0000界'.repeat(8000), hold: true });
    const snapshot = {
      scratch: { content, revision: 3, updatedAtMs: 1 },
      currentRevision: 3,
      maxBytes: 262144,
    };
    callGatewayMock.mockResolvedValue(snapshot);
    const { boundToolResult } = await import("../embedded-agent-runner/tool-result-bound.js");
    async function readPage(offset?: number) {
      const result = await tool.execute("read", {
        action: "scratch_get",
        ...(offset === undefined ? {} : { offset, expectedRevision: 3 }),
      });
      const bounded = await boundToolResult(result, undefined, false);
      const [block] = bounded.content;
      if (block?.type !== "text") {
        throw new Error("Expected a scratch page");
      }
      return JSON.parse(block.text) as {
        scratch: { content: string };
        nextOffset: number | null;
        currentRevision: number;
      };
    }
    let page = await readPage();
    let received = page.scratch.content;
    while (page.nextOffset !== null) {
      expect(page.nextOffset).toBe(received.length);
      expect(page.currentRevision).toBe(3);
      page = await readPage(page.nextOffset);
      expect(page.scratch.content.length).toBeGreaterThan(0);
      received += page.scratch.content;
    }
    expect(received === content).toBe(true);
    callGatewayMock.mockResolvedValue({ ...snapshot, currentRevision: 4 });
    await expect(readPage(100)).rejects.toThrow(/discard earlier pages/i);
  });

  it("keeps a fitting checkpoint whole and fits every continuation to the active reader", async () => {
    let maxBytes = 16_000;
    const { tool } = createInvocation(false, () => maxBytes);
    const content = "x".repeat(12000);
    const snapshot = {
      scratch: { content, revision: 1, updatedAtMs: 1 },
      currentRevision: 1,
      maxBytes: 262144,
    };
    callGatewayMock.mockResolvedValue(snapshot);
    const read = async (params: Record<string, unknown>) => {
      const result = await tool.execute("read", { action: "scratch_get", ...params });
      const block = result.content[0];
      if (block?.type !== "text") {
        throw new Error("Expected scratch text");
      }
      expect(Buffer.byteLength(block.text)).toBeLessThanOrEqual(maxBytes);
      return JSON.parse(block.text) as {
        scratch: { content: string };
        totalChars: number;
        nextRead?: { offset: number; expectedRevision: number };
      };
    };
    const whole = await read({});
    expect(whole.nextRead).toBeUndefined();
    expect(whole.scratch.content).toBe(content);
    // If only the length field overflows, prefer a verifiable page to an unmarked full reply.
    maxBytes = Buffer.byteLength(JSON.stringify(snapshot));
    expect(await read({})).toMatchObject({
      totalChars: content.length,
      nextRead: { expectedRevision: 1 },
    });
    maxBytes = 4096;
    let page = await read({});
    let received = page.scratch.content;
    while (page.nextRead) {
      expect(page.nextRead.offset).toBe(received.length);
      page = await read(page.nextRead);
      received += page.scratch.content;
    }
    expect(received.length).toBe(page.totalChars);
    expect(received === content).toBe(true);
    const retry = await read({ offset: 0, expectedRevision: 1, maxChars: 128 });
    expect(retry.nextRead).toMatchObject({ offset: 128, expectedRevision: 1, maxChars: 128 });
    expect((await read(retry.nextRead ?? {})).scratch.content.length).toBe(128);
  });

  it.each([
    { tokens: 32, content: '{"hold":true}', first: '{"hold":true}' },
    { tokens: 55, content: "🐾界" + "a".repeat(112), first: "🐾" },
    { tokens: 128, content: "A🐾B", first: "A", maxChars: 1 },
  ])(
    "reads the complete checkpoint within $tokens tokens",
    async ({ tokens, content, first, maxChars }) => {
      const { tool } = createInvocation(false, () => tokens * 4);
      callGatewayMock.mockResolvedValue({
        scratch: { content, revision: 1, updatedAtMs: 1796022360000 },
        currentRevision: 1,
        maxBytes: 262144,
      });
      let args: Record<string, unknown> | undefined = { action: "scratch_get", maxChars };
      let received = "";
      while (args) {
        const result = await tool.execute("read", args);
        const [block] = result.content;
        if (block?.type !== "text") {
          throw new Error("Expected scratch text");
        }
        expect(Buffer.byteLength(block.text)).toBeLessThanOrEqual(tokens * 4);
        const page = JSON.parse(block.text);
        const part: string = page.scratch.content;
        if (!received) {
          expect(part).toBe(first);
        }
        expect(part.length).toBeGreaterThan(0);
        expect(part.isWellFormed()).toBe(true);
        received += part;
        expect(content.startsWith(received)).toBe(true);
        args = page.nextRead;
        if (args) {
          expect(args).toMatchObject({ offset: received.length, expectedRevision: 1 });
        }
      }
      expect(received).toBe(content);
    },
  );

  it("fits the actual direct or dispatched scratch envelope at 128 tokens", async () => {
    const budget = 128 * 4;
    const { tool } = createInvocation(false, () => budget);
    const content = '"'.repeat(150);
    callGatewayMock.mockResolvedValue({
      scratch: { content, revision: 1, updatedAtMs: 1 },
      currentRevision: 1,
      maxBytes: 262144,
    });
    const first = { action: "scratch_get" };
    const direct = await tool.execute("direct", first);
    const block = direct.content[0];
    if (block?.type !== "text") {
      throw new Error("Expected direct scratch");
    }
    expect(Buffer.byteLength(block.text)).toBeLessThanOrEqual(budget);
    expect(JSON.parse(block.text).scratch.content).toBe(content);
    const catalogRef = createToolSearchCatalogRef();
    registerHeadlessToolSearchCatalog({ catalogRef, tools: [tool] });
    const dispatch = expectDefined(
      createToolSearchTools({ catalogRef }).find((t) => t.name === TOOL_CALL_RAW_TOOL_NAME),
      "dispatch",
    );
    let args: Record<string, unknown> | undefined = first;
    let received = "";
    let pages = 0;
    while (args) {
      const call = await dispatch.execute("page-" + pages, { id: tool.name, args });
      const envelope = call.content[0];
      if (envelope?.type !== "text") {
        throw new Error("Expected dispatched scratch");
      }
      expect(Buffer.byteLength(envelope.text)).toBeLessThanOrEqual(budget);
      const page = JSON.parse(JSON.parse(envelope.text).result.content[0].text);
      expect(page.offset).toBe(received.length);
      expect(page.scratch.content.length).toBeGreaterThan(0);
      received += page.scratch.content;
      args = page.nextRead;
      pages++;
    }
    expect(pages).toBeGreaterThan(1);
    expect(received).toBe(content);
  });

  it("carries the exact invocation fence and caller revision to the scratch owner", async () => {
    const { invocation, tool } = createInvocation();
    let receiptAuthority: (() => void) | undefined;
    callGatewayMock.mockImplementationOnce(async () => {
      receiptAuthority = getGatewayToolCallerIdentity()?.receiptAuthority;
      expect(receiptAuthority).not.toThrow();
      return { ok: false, reason: "revision-conflict", currentRevision: 4 };
    });
    await expect(
      tool.execute("scratch", {
        action: "scratch_set",
        content: null,
        expectedRevision: 3,
      }),
    ).resolves.toMatchObject({
      details: { ok: false, reason: "revision-conflict", currentRevision: 4 },
    });
    expect(readGatewayCall()).toEqual({
      method: "cron.scratch.set",
      params: { id: jobId, content: null, expectedRevision: 3 },
    });
    expect(receiptAuthority).toBeDefined();
    invocation.closed = true;
    expect(receiptAuthority).toThrow("Automation invocation is no longer active");
  });
});
