import { CliBackendWorktreeRefusalError } from "openclaw/plugin-sdk/cli-backend";
import { afterEach, expect, it, vi } from "vitest";
import {
  collectClaudeCli,
  createCliTestHarness,
  resultDetail,
} from "./cli-runtime.test-support.js";

const harness = createCliTestHarness();
afterEach(() => harness.cleanup());
const fixture = String.raw`
import assert from "node:assert/strict";
import { createInterface } from "node:readline";
const send = (record) => process.stdout.write(JSON.stringify(record) + "\n");
const hook = (name, input) => send({ type: "control_request", request_id: name, request: {
  subtype: "hook_callback", callback_id: hooks[name][0].hookCallbackIds[0],
  input: { hook_event_name: name, cwd: process.cwd(), ...input },
} });
const workflow = process.env.WORKTREE_AFTER_INTERIM === "1";
const cancel = process.env.WORKTREE_CANCEL === "1";
const task = { task_id: "worktree-workflow", run_id: "worktree-workflow-run", task_type: "local_workflow" };
const finish = (result, origin) => send({ type: "result", subtype: "success", is_error: false,
  session_id: "native-worktree-fixture", result: JSON.stringify({ ...result, pid: process.pid }), ...(origin ? { origin } : {}) });
let hooks, created, bound, turns = 0;
for await (const line of createInterface({ input: process.stdin })) {
  const message = JSON.parse(line);
  if (message.type === "control_request") {
    hooks = message.request.hooks;
    assert.ok(hooks.WorktreeCreate?.[0]?.hookCallbackIds?.[0]);
    assert.ok(hooks.WorktreeRemove?.[0]?.hookCallbackIds?.[0]);
    send({ type: "control_response", response: { subtype: "success", request_id: message.request_id, response: {} } });
  } else if (message.type === "user") {
    if (cancel && ++turns > 1) {
      finish({ reused: true });
      continue;
    }
    if (workflow) {
      send({ type: "system", subtype: "background_tasks_changed", tasks: [task] });
      send({ type: "system", subtype: "task_started", ...task, is_backgrounded: true });
      finish({ launched: true });
    }
    hook("WorktreeCreate", { name: "native-task" });
    if (cancel) send({ type: "control_cancel_request", request_id: "WorktreeCreate" });
  } else if (message.response.request_id === "WorktreeCreate") {
    created = message.response;
    if (created.subtype === "error") finish({ created });
    else hook("PreToolUse", { cwd: created.response.hookSpecificOutput.worktreePath,
      tool_name: "mcp__openclaw__write", tool_input: { path: "relative.txt", content: "child" } });
  } else if (message.response.request_id === "PreToolUse") {
    bound = message.response;
    hook("WorktreeRemove", { worktree_path: created.response.hookSpecificOutput.worktreePath });
  } else if (message.response.request_id === "WorktreeRemove") {
    if (workflow) send({ type: "system", subtype: "task_notification", task_id: task.task_id, run_id: task.run_id, status: "completed" });
    finish({ created, bound, removed: message.response }, workflow ? { kind: "task-notification", runId: task.run_id } : undefined);
  }
}
`;

it("returns the host-created path and delegates lossless removal", async () => {
  const create = vi.fn(async () => ({ path: "/host-approved/native-task" }));
  const remove = vi.fn(async () => ({ removed: false }));
  const bindMcpToolCall = vi.fn(async ({ input }: { input: Record<string, unknown> }) => ({
    ...input,
    __openclaw_workspace_binding: "host-binding",
  }));
  const context = await harness.context(fixture, {
    worktrees: { create, remove, bindMcpToolCall },
  });
  const detail = resultDetail(await collectClaudeCli(context));
  expect(detail.created).toMatchObject({
    subtype: "success",
    response: {
      hookSpecificOutput: {
        hookEventName: "WorktreeCreate",
        worktreePath: "/host-approved/native-task",
      },
    },
  });
  expect(create).toHaveBeenCalledWith(
    expect.objectContaining({ name: "native-task", repository: context.cwd }),
  );
  expect(remove).toHaveBeenCalledWith(
    expect.objectContaining({ path: "/host-approved/native-task" }),
  );
  expect(bindMcpToolCall).toHaveBeenCalledWith({
    cwd: "/host-approved/native-task",
    input: { path: "relative.txt", content: "child" },
  });
  expect(detail.bound).toMatchObject({
    subtype: "success",
    response: {
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        updatedInput: { path: "relative.txt", __openclaw_workspace_binding: "host-binding" },
      },
    },
  });
  expect(detail.removed).toMatchObject({ subtype: "success" });
});

it.each(["resolve", "reject"])(
  "settles a cancelled worktree reply (%s) without evicting the warm process",
  async (settlement) => {
    const liveSession = harness.liveSession();
    const create = vi.fn(
      ({ signal }: { signal?: AbortSignal }) =>
        new Promise<{ path: string }>((resolve, reject) => {
          const complete = () =>
            settlement === "reject"
              ? reject(new Error("Worktree request aborted.", { cause: signal?.reason }))
              : resolve({ path: "/host-approved/cancelled-task" });
          if (signal?.aborted) {
            complete();
          } else {
            signal?.addEventListener("abort", complete, { once: true });
          }
        }),
    );
    const context = await harness.context(
      fixture,
      {
        liveSession,
        worktrees: {
          create,
          remove: async () => ({ removed: false }),
          bindMcpToolCall: async ({ input }) => input,
        },
      },
      { WORKTREE_CANCEL: "1" },
    );
    const first = resultDetail(await collectClaudeCli(context));
    expect(first.created).toMatchObject({
      subtype: "error",
      error: new CliBackendWorktreeRefusalError("inactive-run").message,
    });
    const handle = liveSession.current();
    expect(handle?.isIdle()).toBe(true);
    const next = resultDetail(
      await collectClaudeCli({ ...context, useResume: true, prompt: "next" }),
    );
    expect(next).toMatchObject({ reused: true, pid: first.pid });
    expect(liveSession.current()).toBe(handle);
    expect(create).toHaveBeenCalledTimes(1);
  },
);

it("propagates host refusal without supplying a worktree path", async () => {
  const remove = vi.fn(async () => ({ removed: false }));
  const context = await harness.context(fixture, {
    worktrees: {
      bindMcpToolCall: async ({ input }) => input,
      create: async () => {
        throw new Error("Host worktree approval denied.");
      },
      remove,
    },
  });
  const detail = resultDetail(await collectClaudeCli(context));
  expect(detail.created).toMatchObject({
    subtype: "error",
    error: expect.stringContaining("inspect the retained worktree"),
  });
  expect(remove).not.toHaveBeenCalled();
});

it.each(["permission-denied", "repository-unavailable", "workspace-unavailable"] as const)(
  "preserves the safe next step for %s",
  async (reason) => {
    const refusal = new CliBackendWorktreeRefusalError(reason, {
      cause: new Error("private repository diagnostics"),
    });
    const context = await harness.context(fixture, {
      worktrees: {
        create: async () => {
          throw refusal;
        },
        remove: async () => ({ removed: false }),
        bindMcpToolCall: async ({ input }) => input,
      },
    });
    const detail = resultDetail(await collectClaudeCli(context));
    expect(detail.created).toEqual({
      subtype: "error",
      request_id: "WorktreeCreate",
      error: refusal.message,
    });
    expect(JSON.stringify(detail)).not.toContain("private repository diagnostics");
  },
);

it.each([
  new Error("private workspace diagnostics"),
  new CliBackendWorktreeRefusalError("workspace-unavailable"),
  undefined,
])("explicitly denies an MCP tool call when host binding fails: %s", async (failure) => {
  const context = await harness.context(fixture, {
    worktrees: {
      create: async () => ({ path: "/host-approved/native-task" }),
      remove: async () => ({ removed: false }),
      bindMcpToolCall: vi.fn<() => Promise<Record<string, unknown>>>().mockRejectedValue(failure),
    },
  });
  const detail = resultDetail(await collectClaudeCli(context));
  expect(detail.bound).toMatchObject({
    subtype: "success",
    response: {
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason:
          failure instanceof CliBackendWorktreeRefusalError
            ? failure.message
            : "OpenClaw couldn’t bind this tool call to the task’s workspace. Start a new turn.",
      },
    },
  });
  expect(JSON.stringify(detail)).not.toContain("private workspace diagnostics");
});

it("keeps the worktree capability active after a workflow's launch result", async () => {
  const create = vi.fn(async () => ({ path: "/host-approved/workflow-task" }));
  const remove = vi.fn(async () => ({ removed: true }));
  const bindMcpToolCall = vi.fn(async ({ input }: { input: Record<string, unknown> }) => input);
  const context = await harness.context(
    fixture,
    { worktrees: { create, remove, bindMcpToolCall } },
    { WORKTREE_AFTER_INTERIM: "1" },
  );
  const results = (await collectClaudeCli(context)).filter((record) => record.type === "result");
  expect(results).toHaveLength(2);
  expect(results[0]).toMatchObject({ openclaw_interim_result: true });
  expect(results[1]).not.toHaveProperty("openclaw_interim_result");
  expect(create).toHaveBeenCalledOnce();
  expect(bindMcpToolCall).toHaveBeenCalledWith(
    expect.objectContaining({ cwd: "/host-approved/workflow-task" }),
  );
  expect(remove).toHaveBeenCalledWith(
    expect.objectContaining({ path: "/host-approved/workflow-task" }),
  );
});
