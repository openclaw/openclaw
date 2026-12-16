import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { isCronNextCheckProposalAvailable } from "../../infra/agent-run-registry.automation.js";
import {
  claimAgentRunContext,
  clearAgentRunContext,
  getAgentRunContext,
  registerAgentRunContext,
  releaseAgentRunContext,
} from "../../infra/agent-run-registry.js";
import type { AgentRunContext } from "../../infra/agent-run-registry.types.js";
import { createCatalogCodeModeHarness, resetCodeModeTestState } from "../code-mode.test-support.js";
import {
  createToolSearchCatalogRef,
  createToolSearchTools,
  registerHeadlessToolSearchCatalog,
  TOOL_CALL_RAW_TOOL_NAME,
  TOOL_DESCRIBE_RAW_TOOL_NAME,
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
type Invocation =
  NonNullable<AgentRunContext["cronRunsByJobId"]> extends Map<string, infer T> ? T : never;

function createInvocation(
  nextCheckEnabled = false,
  getToolResultMaxBytes?: () => number,
  agentSessionKey = sessionKey,
) {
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
      agentSessionKey,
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
      expect(
        tool.description.includes(
          "Reserve blocked and needs_attention for problems the Gateway operator must act on",
        ),
      ).toBe(state !== "inactive");
      expect(
        tool.description.includes(
          "stay flagged in Automations across quiet no_change checks until a later run records progress or done",
        ),
      ).toBe(state !== "inactive");
      expect(
        tool.description.includes(
          "a delivered report or alert that only asks recipients to act records done or progress",
        ),
      ).toBe(state !== "inactive");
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
    ).rejects.toThrow("record_result already accepted");
    expect(callGatewayMock).not.toHaveBeenCalled();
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

  it("returns the same whole scratch through dispatch_action as a direct call at 128 tokens", async () => {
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
    const call = await dispatch.execute("dispatched", { id: tool.name, args: first });
    expect(call.content).toEqual(direct.content);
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

  it.each([
    ["jobId", { jobId: "other-job" }],
    ["id", { id: "other-job" }],
    ["job_id", { job_id: "other-job" }],
    ["matching jobId with different job_id", { jobId, job_id: "other-job" }],
    ["matching job_id with different jobId", { job_id: jobId, jobId: "other-job" }],
  ] as const)(
    "withholds in-run recovery for a cross-job %s selector through the real dispatcher",
    async (_label, selector) => {
      const { tool } = createInvocation(false);
      const catalogRef = createToolSearchCatalogRef();
      registerHeadlessToolSearchCatalog({ catalogRef, tools: [tool] });
      const dispatch = expectDefined(
        createToolSearchTools({ catalogRef }).find((t) => t.name === TOOL_CALL_RAW_TOOL_NAME),
        "dispatch",
      );
      await expect(
        dispatch.execute("proof", {
          id: "record_result",
          args: { ...selector, outcome: "done", summary: "Check completed" },
        }),
      ).rejects.toThrow(/Unknown tool id: record_result/);
      const err = await dispatch
        .execute("proof", {
          id: "record_result",
          args: { ...selector, outcome: "done", summary: "Check completed" },
        })
        .catch((e) => e as Error);
      expect(err.message).not.toContain("args.action");
      expect(err.message).toContain("Use tool_search to find a tool");
    },
  );

  it("gives in-run recovery through the real dispatcher when no selector is present", async () => {
    const { tool } = createInvocation(false);
    const catalogRef = createToolSearchCatalogRef();
    registerHeadlessToolSearchCatalog({ catalogRef, tools: [tool] });
    const dispatch = expectDefined(
      createToolSearchTools({ catalogRef }).find((t) => t.name === TOOL_CALL_RAW_TOOL_NAME),
      "dispatch",
    );
    const err = await dispatch
      .execute("proof", {
        id: "record_result",
        args: { outcome: "done", summary: "Check completed" },
      })
      .catch((e) => e as Error);
    expect(err.message).toContain("Unknown tool id: record_result");
    expect(err.message).toContain("args.action");
    expect(err.message).toContain("record_result");
    expect(err.message).toContain("move your existing arguments into args");
  });

  it.each([
    ["jobId", { jobId: "automation-result-job" }],
    ["id", { id: "automation-result-job" }],
    ["job_id", { job_id: "automation-result-job" }],
  ] as const)(
    "gives in-run recovery through the real dispatcher for a matching %s selector",
    async (_label, selector) => {
      const { tool } = createInvocation(false);
      const catalogRef = createToolSearchCatalogRef();
      registerHeadlessToolSearchCatalog({ catalogRef, tools: [tool] });
      const dispatch = expectDefined(
        createToolSearchTools({ catalogRef }).find((t) => t.name === TOOL_CALL_RAW_TOOL_NAME),
        "dispatch",
      );
      const err = await dispatch
        .execute("proof", {
          id: "record_result",
          args: { ...selector, outcome: "done", summary: "Check completed" },
        })
        .catch((e) => e as Error);
      expect(err.message).toContain("Unknown tool id: record_result");
      expect(err.message).toContain("args.action");
    },
  );

  it("keeps jobId precedence for accepted calls when a legacy id alias disagrees", async () => {
    // Execution keeps main's canonical selector precedence: `jobId` is read
    // before the `id` fallback, so {jobId: current, id: "old"} is accepted.
    // Only the recovery-side predicate uses `every`; execution does not.
    const { invocation, tool } = createInvocation();
    await expect(
      tool.execute("legacy", {
        action: "record_result",
        jobId,
        id: "old-job",
        outcome: "done",
        summary: "Check completed",
      }),
    ).resolves.toMatchObject({
      details: { ok: true, outcome: "done", summary: "Check completed" },
    });
    expect(invocation.result).toEqual({ outcome: "done", summary: "Check completed" });
  });

  it("points tool_describe at the owning schema after a result was accepted through the real dispatcher", async () => {
    // After record_result is accepted, a write retry (dispatch_action) gets
    // generic discovery (record_result dropped from readAvailableActions). But
    // tool_describe (inspection) must still point to the owning schema because
    // readVisibleActions keeps record_result in the visible contract.
    const { tool } = createInvocation();
    // First, accept a result so readAvailableActions drops record_result.
    await tool.execute("accept", {
      action: "record_result",
      outcome: "done",
      summary: "Check completed",
    });
    const catalogRef = createToolSearchCatalogRef();
    registerHeadlessToolSearchCatalog({ catalogRef, tools: [tool] });
    const tools = createToolSearchTools({ catalogRef });
    const describeTool = expectDefined(
      tools.find((t) => t.name === TOOL_DESCRIBE_RAW_TOOL_NAME),
      "describeTool",
    );
    const dispatch = expectDefined(
      tools.find((t) => t.name === TOOL_CALL_RAW_TOOL_NAME),
      "dispatch",
    );
    // tool_describe with id=record_result → inspection path → schema guidance.
    const describeErr = await describeTool
      .execute("describe", { id: "record_result" })
      .catch((e) => e as Error);
    expect(describeErr.message).toContain("Unknown tool id: record_result");
    expect(describeErr.message).toContain("tool_describe");
    expect(describeErr.message).not.toContain("dispatch_action");
    // dispatch_action with id=record_result → retry path → generic discovery
    // (write retry refused after acceptance).
    const dispatchErr = await dispatch
      .execute("retry", { id: "record_result", args: { outcome: "done" } })
      .catch((e) => e as Error);
    expect(dispatchErr.message).not.toContain("args.action");
    expect(dispatchErr.message).toContain("Use tool_search to find a tool");
  });

  it.each([
    ["a cron session key", sessionKey],
    ["an omitted session key", undefined],
    ["a blank session key", "   "],
  ] as const)(
    "does not point tool_describe at next_check when the bound schema omits it (%s)",
    async (_label, agentSessionKey) => {
      // A self-remove-only listing — a cron session key, or an omitted/blank
      // one, per `resolveCronToolListing` — gets the narrow `automations`
      // schema, which never lists `next_check` (`cron-tool-schema.ts:514`).
      // Pointing inspection there would open a schema without the action.
      const { tool } = createInvocation(false, undefined, agentSessionKey);
      const catalogRef = createToolSearchCatalogRef();
      registerHeadlessToolSearchCatalog({ catalogRef, tools: [tool] });
      const tools = createToolSearchTools({ catalogRef });
      const describeTool = expectDefined(
        tools.find((t) => t.name === TOOL_DESCRIBE_RAW_TOOL_NAME),
        "describeTool",
      );
      const describeErr = await describeTool
        .execute("describe", { id: "next_check" })
        .catch((e) => e as Error);
      expect(describeErr.message).toContain("Unknown tool id: next_check");
      // Generic discovery may still mention dispatch_action; what must not
      // happen is pointing at an action the bound schema does not advertise.
      expect(describeErr.message).not.toContain("It is an action of the");
      expect(describeErr.message).not.toContain('args.action "next_check"');
    },
  );

  it("points tool_describe at the next_check schema when the bound schema advertises it", async () => {
    // A scheduled job targeting an existing non-cron conversation keeps the
    // full action enum (`resolveCronToolListing` only narrows cron session
    // keys), so the schema lists `next_check` even though this run is unpaced.
    // Inspection must point there; only the write path consults pacing.
    const { tool } = createInvocation(false, undefined, "agent:main:main");
    const catalogRef = createToolSearchCatalogRef();
    registerHeadlessToolSearchCatalog({ catalogRef, tools: [tool] });
    const tools = createToolSearchTools({ catalogRef });
    const describeTool = expectDefined(
      tools.find((t) => t.name === TOOL_DESCRIBE_RAW_TOOL_NAME),
      "describeTool",
    );
    const dispatch = expectDefined(
      tools.find((t) => t.name === TOOL_CALL_RAW_TOOL_NAME),
      "dispatch",
    );
    const describeErr = await describeTool
      .execute("describe", { id: "next_check" })
      .catch((e) => e as Error);
    expect(describeErr.message).toContain("Unknown tool id: next_check");
    expect(describeErr.message).toContain("tool_describe");
    expect(describeErr.message).not.toContain("dispatch_action");
    // The write path still refuses: no retry advice without pacing.
    const dispatchErr = await dispatch
      .execute("retry", { id: "next_check" })
      .catch((e) => e as Error);
    expect(dispatchErr.message).not.toContain('args.action "next_check"');
  });

  it.each([
    { paced: false, offersRetry: false },
    { paced: true, offersRetry: true },
  ])(
    "offers next_check recovery only when the proposal owner would accept the proposal (paced=$paced)",
    async ({ paced, offersRetry }) => {
      // Distinguishing case from the review: a paced run offers the retry and an
      // unpaced run falls back to generic discovery. Both answer through the
      // proposal owner's read-only decision, not a construction-time snapshot.
      const { tool } = createInvocation(paced);
      const catalogRef = createToolSearchCatalogRef();
      registerHeadlessToolSearchCatalog({ catalogRef, tools: [tool] });
      const dispatch = expectDefined(
        createToolSearchTools({ catalogRef }).find((t) => t.name === TOOL_CALL_RAW_TOOL_NAME),
        "dispatch",
      );
      expect(isCronNextCheckProposalAvailable(runId, jobId)).toBe(offersRetry);
      const err = await dispatch.execute("retry", { id: "next_check" }).catch((e) => e as Error);
      expect(err.message).toContain("Unknown tool id: next_check");
      expect(err.message.includes("args.action")).toBe(offersRetry);
      if (!offersRetry) {
        expect(err.message).toContain("Use tool_search to find a tool");
      }
    },
  );

  it("does not promise next_check retries the bound schema cannot accept", async () => {
    // The bound schema fixes the `action` enum at construction
    // (`cron-tool-schema.ts:525`), so a run that starts unpaced can never accept
    // `{ action: "next_check" }` later: the dispatcher rejects it on input
    // validation before the proposal owner's pacing check runs. Recovery must
    // therefore stay silent even if the runtime pacing flag flips, otherwise it
    // advises a retry that cannot succeed.
    const { invocation, tool } = createInvocation(false); // unpaced at construction
    const catalogRef = createToolSearchCatalogRef();
    registerHeadlessToolSearchCatalog({ catalogRef, tools: [tool] });
    const dispatch = expectDefined(
      createToolSearchTools({ catalogRef }).find((t) => t.name === TOOL_CALL_RAW_TOOL_NAME),
      "dispatch",
    );
    invocation.nextCheckEnabled = true;
    // The proposal owner would now accept a write...
    expect(isCronNextCheckProposalAvailable(runId, jobId)).toBe(true);
    // ...but the tool's schema still rejects the action, so no retry is advised.
    const err = await dispatch.execute("retry", { id: "next_check" }).catch((e) => e as Error);
    expect(err.message).toContain("Unknown tool id: next_check");
    expect(err.message).not.toContain("args.action");
  });
});
