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
const task = { task_id: "worktree-workflow", run_id: "worktree-workflow-run", task_type: "local_workflow" };
const finish = (result, origin) => send({ type: "result", subtype: "success", is_error: false,
  session_id: "native-worktree-fixture", result: JSON.stringify(result), ...(origin ? { origin } : {}) });
let hooks, created, bound;
for await (const line of createInterface({ input: process.stdin })) {
  const message = JSON.parse(line);
  if (message.type === "control_request") {
    hooks = message.request.hooks;
    assert.ok(hooks.WorktreeCreate?.[0]?.hookCallbackIds?.[0]);
    assert.ok(hooks.WorktreeRemove?.[0]?.hookCallbackIds?.[0]);
    send({ type: "control_response", response: { subtype: "success", request_id: message.request_id, response: {} } });
  } else if (message.type === "user") {
    if (workflow) {
      send({ type: "system", subtype: "background_tasks_changed", tasks: [task] });
      send({ type: "system", subtype: "task_started", ...task, is_backgrounded: true });
      finish({ launched: true });
    }
    hook("WorktreeCreate", { name: "native-task" });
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
    error: expect.stringContaining("check repository permissions"),
  });
  expect(remove).not.toHaveBeenCalled();
});

it.each([new Error("Workspace binding ended."), undefined])(
  "explicitly denies an MCP tool call when host binding fails: %s",
  async (failure) => {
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
            failure?.message ??
            "OpenClaw couldn’t bind this tool call to the task’s workspace. Start a new turn.",
        },
      },
    });
  },
);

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
