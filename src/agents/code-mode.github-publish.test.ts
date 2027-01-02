import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { makeAssistantMessage } from "../../packages/agent-core/src/agent-loop.test-support.js";
import { runWithAgentToolExecutionContext } from "../../packages/agent-core/src/tool-execution-context.js";
import { setEmbeddedMode } from "../infra/embedded-mode.js";
import {
  EmbeddedPluginApprovalBroker,
  setEmbeddedPluginApprovalBroker,
} from "../infra/embedded-plugin-approval-broker.js";
import type { PluginApprovalRequest } from "../infra/plugin-approvals.js";
import {
  initializeGlobalHookRunner,
  resetGlobalHookRunner,
} from "../plugins/hook-runner-global.js";
import { createMockPluginRegistry } from "../plugins/hooks.test-fixtures.js";
import { readSessionWatchdogFailure } from "../sessions/session-controller.watchdog-error.js";
import { toToolDefinitions } from "./agent-tool-definition-adapter.js";
import { createToolTurnHandoff } from "./agent-tools.abort.js";
import { createSubscribedCodeModeHarness } from "./code-mode.bridge.lifecycle.test-support.js";
import { applyCodeModeCatalog } from "./code-mode.js";
import {
  createCodeModeHarness,
  pluginToolWithExecute,
  resetCodeModeTestState,
  resultDetails,
} from "./code-mode.test-support.js";
import { createTestCheckpoint, createEnteredGate } from "./entered-gate.test-support.js";
import { Agent } from "./runtime/index.js";
import { createSandboxTestContext } from "./sandbox/test-fixtures.js";
import { wrapToolDefinition } from "./sessions/tools/tool-definition-wrapper.js";
import { runWithToolResultDelivery } from "./tool-result-limits.js";
import { singleToolCallStreamFn, toolSearchTestModel } from "./tool-search-loop.test-support.js";
import {
  clearToolSearchCatalog,
  createToolSearchCatalogRef,
  createToolSearchTools,
  registerHeadlessToolSearchCatalog,
} from "./tool-search.js";
import { jsonResult } from "./tools/common.js";
import { withGatewayToolCallerIdentity } from "./tools/gateway-caller-context.js";
import { createGitHubPublishTool } from "./tools/github-publish-tool.js";
import * as gateway from "./tools/in-process-gateway.js";
import { handoffSessionTool } from "./tools/session-tool-handoff.js";

afterEach(async () => {
  await resetCodeModeTestState();
  vi.useRealTimers();
  vi.restoreAllMocks();
  resetGlobalHookRunner();
  setEmbeddedPluginApprovalBroker(null);
  setEmbeddedMode(false);
});

it("records the accepted nested publication without treating it as a cancelled sibling", async () => {
  const harness = createSubscribedCodeModeHarness({ name: "github-handoff", executor: "quickjs" });
  onTestFinished(harness.dispose);
  const siblingStarted = createTestCheckpoint();
  const receipt = {
    status: "started",
    async: true,
    yielded: true,
    message: "Synthetic publication accepted",
  } as const;
  const pending = pluginToolWithExecute(
    "pending_sibling",
    "Pending sibling",
    async (_id, _args, signal) => {
      siblingStarted.resolve();
      const cancelled = expectDefined(signal, "nested tool signal");
      if (!cancelled.aborted) {
        await new Promise<void>((resolve) => {
          cancelled.addEventListener("abort", () => resolve(), { once: true });
        });
      }
      return jsonResult({ status: "completed" });
    },
  );
  const publish = pluginToolWithExecute("github_publish", "Publish a draft", async (toolCallId) => {
    await siblingStarted.promise;
    harness.runAbortController.abort(createToolTurnHandoff(toolCallId, receipt));
    return jsonResult(receipt);
  });
  const surface = applyCodeModeCatalog({ ...harness, tools: [...harness.tools, pending, publish] });
  const exec = expectDefined(
    surface.tools.find((tool) => tool.name === "exec"),
    "exec",
  );
  const result = await exec.execute("publish-cell", {
    code: "return await Promise.all([pending_sibling({}), github_publish({})]);",
    awaitResults: true,
  });
  expect(resultDetails(result)).toMatchObject({ status: "completed", value: receipt });
  const readActivity = async () =>
    (await harness.readNestedActivities()).map(({ details }) => details);
  await vi.waitFor(async () => expect(await readActivity()).toHaveLength(2));
  expect(await readActivity()).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        toolName: "github_publish",
        isError: false,
        result: jsonResult(receipt),
      }),
      expect.objectContaining({ toolName: "pending_sibling", isError: true }),
    ]),
  );
});

it.each(["node", "quickjs"] as const)(
  "%s returns a catchable publication timeout instead of an unbounded bridge wait",
  async (executor) => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const harness = createSubscribedCodeModeHarness({ name: "github-deadline", executor });
    const gate = createEnteredGate();
    const request = vi.spyOn(gateway, "callInProcessGatewayTool").mockImplementation(async () => {
      await gate.hold();
      return { status: "requested", requestId: "synthetic-publication" };
    });
    const target = createGitHubPublishTool({
      sandbox: createSandboxTestContext({ overrides: { workspaceSource: "managed-worktree" } }),
    });
    const surface = applyCodeModeCatalog({
      ...harness,
      tools: [...harness.tools, target],
      toolHookContext: {
        runId: harness.runId,
        watchdogAttempt: harness.replyOperation.watchdog.attachAttempt({ assertCurrent() {} }),
      },
    });
    const exec = expectDefined(
      surface.tools.find((tool) => tool.name === "exec"),
      "exec",
    );
    const execution = withGatewayToolCallerIdentity(
      { agentId: "main", sessionKey: harness.sessionKey },
      () =>
        exec.execute("publish-cell", {
          code: "try { return await github_publish({}); } catch (error) { return error.message; }",
          awaitResults: true,
        }),
    );
    try {
      await gate.entered;
      await vi.waitFor(() =>
        expect(
          readSessionWatchdogFailure(
            harness.replyOperation.watchdog.describeStop().error,
          )?.pendingTools.find((tool) => tool.toolName === "exec")?.awaiting,
        ).toHaveLength(1),
      );
      await vi.advanceTimersByTimeAsync(600_001);
      expect(resultDetails(await execution)).toMatchObject({
        status: "completed",
        value: expect.stringContaining("gateway request timeout for sessions.github.publish"),
      });
      expect(request).toHaveBeenCalledOnce();
    } finally {
      gate.release();
      await execution;
      harness.dispose();
    }
  },
);

it("returns github_publish result guidance to Code Mode guest code", async () => {
  const harness = createSubscribedCodeModeHarness({ name: "github-guidance", executor: "quickjs" });
  onTestFinished(harness.dispose);
  const receipt = { status: "requested", requestId: "synthetic-publication" };
  vi.spyOn(gateway, "callInProcessGatewayTool").mockResolvedValue(receipt);
  const sandbox = createSandboxTestContext({ overrides: { workspaceSource: "managed-worktree" } });
  const tools = [...harness.tools, createGitHubPublishTool({ sandbox })];
  const exec = applyCodeModeCatalog({ ...harness, tools }).tools.find((t) => t.name === "exec")!;
  const result = await withGatewayToolCallerIdentity(
    { agentId: "main", sessionKey: harness.sessionKey },
    () => exec.execute("publish", { code: "return await github_publish({});", awaitResults: true }),
  );
  expect(resultDetails(result)).toMatchObject({
    status: "completed",
    value: { ...receipt, next: expect.stringContaining("retain requestId, finish the turn") },
  });
});

it("dispatches a real GitHub tool only after its target hook approval", async () => {
  const input = { action: "create_issue", title: "Synthetic approved issue", body: "Test fixture" };
  const request = vi.spyOn(gateway, "callInProcessGatewayTool").mockResolvedValue({
    status: "created",
    url: "https://github.com/example/repo/issues/7",
    number: 7,
  });
  const hook = vi.fn(async (event: { toolName: string }) =>
    event.toolName === "github_publish"
      ? {
          requireApproval: {
            title: "Approve synthetic GitHub issue",
            description: "Create the synthetic test issue",
          },
        }
      : undefined,
  );
  initializeGlobalHookRunner(
    createMockPluginRegistry([
      { hookName: "before_tool_call", handler: hook as (...args: unknown[]) => unknown },
    ]),
  );
  const requested = createTestCheckpoint<PluginApprovalRequest>();
  const broker = new EmbeddedPluginApprovalBroker((event) => {
    if (event.event === "plugin.approval.requested") {
      requested.resolve(event.payload);
    }
  });
  setEmbeddedMode(true);
  setEmbeddedPluginApprovalBroker(broker);
  const catalogRef = createToolSearchCatalogRef();
  const ctx = { catalogRef, runId: "github-dispatch-approval" };
  registerHeadlessToolSearchCatalog({
    catalogRef,
    tools: [createGitHubPublishTool()],
    hookContext: { runId: ctx.runId },
  });
  const dispatch = expectDefined(
    createToolSearchTools(ctx).find((tool) => tool.name === "dispatch_action"),
    "dispatch_action",
  );
  const agent = new Agent({
    initialState: {
      model: toolSearchTestModel,
      tools: toToolDefinitions([dispatch], { runId: ctx.runId }).map((definition) =>
        wrapToolDefinition(definition),
      ),
    },
    streamFn: singleToolCallStreamFn({
      id: "dispatch-issue",
      name: "dispatch_action",
      arguments: { id: "github_publish", args: input },
    }),
  });
  const lifecycle: string[] = [];
  agent.subscribe((event) => {
    if (event.type === "tool_execution_start" || event.type === "tool_execution_end") {
      lifecycle.push(`${event.type}:${event.toolName}:${event.toolCallId}`);
    }
  });
  const execution = withGatewayToolCallerIdentity(
    { agentId: "main", sessionKey: "agent:main:github-dispatch-approval" },
    () => agent.prompt("Create the approved synthetic issue."),
  );
  try {
    const approval = await requested.waitBefore(
      execution,
      "GitHub dispatch must wait for its target tool approval.",
    );
    expect(hook).toHaveBeenCalledWith(
      expect.objectContaining({ toolName: "github_publish", params: input }),
      expect.anything(),
    );
    expect(approval.request).toMatchObject({ toolName: "github_publish" });
    expect(request).not.toHaveBeenCalled();
    expect(broker.resolve(approval.id, "allow-once")).toBe(true);
    await execution;
    expect(agent.state.messages.find((message) => message.role === "toolResult")).toMatchObject({
      toolName: "dispatch_action",
      toolCallId: "dispatch-issue",
      details: {
        tool: { name: "github_publish" },
        result: { details: { status: "created", number: 7 } },
      },
      isError: false,
    });
    expect(request).toHaveBeenCalledOnce();
    expect(hook.mock.calls.map(([event]) => event.toolName)).toEqual([
      "dispatch_action",
      "github_publish",
    ]);
    expect(lifecycle).toEqual([
      "tool_execution_start:dispatch_action:dispatch-issue",
      "tool_execution_end:dispatch_action:dispatch-issue",
    ]);
  } finally {
    broker.stop();
    await execution;
    clearToolSearchCatalog(ctx);
  }
});

it.each([{}, { yield: "conditional" as const }, { yield: "after_turn" as const }])(
  "defers handoff with unread async results for %j",
  async (mode) => {
    const run = vi.fn(async () => ({ ok: true }));
    const onYield = vi.fn();
    const result = await runWithAgentToolExecutionContext(
      {
        assistantMessage: makeAssistantMessage([]),
        toolCall: { type: "toolCall", name: "github_publish", id: "unread", arguments: {} },
        hasUnobservedAsyncToolResults: true,
      },
      () =>
        runWithToolResultDelivery("value", () =>
          handoffSessionTool({
            ...mode,
            name: "PR preparation",
            run,
            onYield,
            formatResult: JSON.stringify,
          }),
        ),
    );
    expect(result.details).toEqual({
      status: "deferred",
      message: "Read earlier async results before handing off PR preparation.",
    });
    expect(onYield).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  },
);

it.each(["direct", "dispatch_action", "exec"] as const)(
  "does not start a real GitHub handoff through %s with unread async results",
  async (delivery) => {
    const harness = createCodeModeHarness({ codeMode: { executor: "quickjs" } });
    onTestFinished(() => clearToolSearchCatalog(harness.ctx));
    const onYield = vi.fn();
    const target = createGitHubPublishTool({ onYield });
    const input = {
      action: "publish",
      workspacePath: "/tmp/synthetic-github-unread",
      title: "Synthetic unread-result publication",
    };
    const invoke = async () => {
      if (delivery === "direct") {
        return (await target.execute("unread", input)).details;
      }
      if (delivery === "dispatch_action") {
        registerHeadlessToolSearchCatalog({ catalogRef: harness.catalogRef, tools: [target] });
        const dispatch = expectDefined(
          createToolSearchTools(harness.ctx).find((tool) => tool.name === "dispatch_action"),
          "dispatch_action",
        );
        const result = await dispatch.execute("unread", { id: "github_publish", args: input });
        expect(result.details).toMatchObject({ result: { details: { status: "deferred" } } });
        return { status: "deferred" };
      }
      const surface = applyCodeModeCatalog({ ...harness.ctx, tools: [...harness.tools, target] });
      const exec = expectDefined(
        surface.tools.find((tool) => tool.name === "exec"),
        "exec",
      );
      const result = await exec.execute("unread", {
        code: `return await github_publish(${JSON.stringify(input)});`,
        awaitResults: true,
      });
      expect(resultDetails(result)).toMatchObject({
        status: "completed",
        value: { status: "deferred" },
      });
      return { status: "deferred" };
    };
    const result = await runWithAgentToolExecutionContext(
      {
        assistantMessage: makeAssistantMessage([]),
        toolCall: { type: "toolCall", name: delivery, id: "unread", arguments: {} },
        hasUnobservedAsyncToolResults: true,
      },
      () =>
        withGatewayToolCallerIdentity(
          { agentId: "main", sessionKey: "agent:main:github-unread" },
          invoke,
        ),
    );
    if (delivery === "direct") {
      expect(result).toMatchObject({ status: "deferred" });
    }
    expect(onYield).not.toHaveBeenCalled();
  },
);
