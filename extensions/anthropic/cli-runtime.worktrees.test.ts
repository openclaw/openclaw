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
const finish = (result) => send({ type: "result", subtype: "success", is_error: false,
  session_id: "native-worktree-fixture", result: JSON.stringify(result) });
let hooks, created;
for await (const line of createInterface({ input: process.stdin })) {
  const message = JSON.parse(line);
  if (message.type === "control_request") {
    hooks = message.request.hooks;
    assert.ok(hooks.WorktreeCreate?.[0]?.hookCallbackIds?.[0]);
    assert.ok(hooks.WorktreeRemove?.[0]?.hookCallbackIds?.[0]);
    send({ type: "control_response", response: { subtype: "success", request_id: message.request_id, response: {} } });
  } else if (message.type === "user") {
    hook("WorktreeCreate", { name: "native-task" });
  } else if (message.response.request_id === "WorktreeCreate") {
    created = message.response;
    if (created.subtype === "error") finish({ created });
    else hook("WorktreeRemove", { worktree_path: created.response.hookSpecificOutput.worktreePath });
  } else if (message.response.request_id === "WorktreeRemove") {
    finish({ created, removed: message.response });
  }
}
`;

it("returns the host-created path and delegates lossless removal", async () => {
  const create = vi.fn(async () => ({ path: "/host-approved/native-task" }));
  const remove = vi.fn(async () => ({ removed: false }));
  const context = await harness.context(fixture, { worktrees: { create, remove } });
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
  expect(detail.removed).toMatchObject({ subtype: "success" });
});

it("propagates host refusal without supplying a worktree path", async () => {
  const remove = vi.fn(async () => ({ removed: false }));
  const context = await harness.context(fixture, {
    worktrees: {
      create: async () => {
        throw new Error("Host worktree approval denied.");
      },
      remove,
    },
  });
  const detail = resultDetail(await collectClaudeCli(context));
  expect(detail.created).toMatchObject({
    subtype: "error",
    error: expect.stringContaining("obtain host approval"),
  });
  expect(remove).not.toHaveBeenCalled();
});
