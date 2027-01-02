import { describe, expect, it, vi } from "vitest";
import plugin from "./index.js";

describe("home-arbiter plugin integration", () => {
  it("registers the request, settlement and snapshot methods plus lifecycle hooks", () => {
    const methods = new Map<string, (opts: any) => void>();
    const hooks = new Map<string, (event: any, ctx: any) => Promise<unknown>>();
    const api = {
      registerGatewayMethod: vi.fn((name: string, handler: (opts: any) => void) =>
        methods.set(name, handler),
      ),
      on: vi.fn((name: string, handler: (event: any, ctx: any) => Promise<unknown>) =>
        hooks.set(name, handler),
      ),
      runContext: { setRunContext: vi.fn() },
      logger: { debug: vi.fn() },
    };
    plugin.register(api as never);
    expect([...methods.keys()]).toEqual([
      "home.task.request",
      "home.task.settle",
      "home.task.reconcile",
      "home.task.replace",
      "home.task.bind_chat",
      "home.task.snapshot",
      "home.task.scorecard",
    ]);
    expect([...hooks.keys()]).toEqual(["before_agent_run", "agent_end"]);
  });

  it("fails closed for a missing task binding and allows an active binding", async () => {
    const methods = new Map<string, (opts: any) => void>();
    const hooks = new Map<string, (event: any, ctx: any) => Promise<unknown>>();
    const api = {
      registerGatewayMethod: vi.fn((name: string, handler: (opts: any) => void) =>
        methods.set(name, handler),
      ),
      on: vi.fn((name: string, handler: (event: any, ctx: any) => Promise<unknown>) =>
        hooks.set(name, handler),
      ),
      runContext: { setRunContext: vi.fn() },
      logger: { debug: vi.fn() },
    };
    plugin.register(api as never);
    const request = methods.get("home.task.request");
    const respond = vi.fn();
    request?.({
      params: {
        requestId: "r1",
        ownerId: "home",
        objective: "/new build",
        scope: "repo",
        nextAction: "test",
      },
      respond,
    });
    const dispatch = respond.mock.calls[0]?.[1];
    const bind = methods.get("home.task.bind_chat");
    bind?.({
      params: { taskId: dispatch.taskId, taskChat: "task-session" },
      respond: vi.fn(),
    });
    const before = hooks.get("before_agent_run")!;
    await expect(
      before({ prompt: "[[home-task:missing]] do work" }, { runId: "run-1" }),
    ).resolves.toMatchObject({ outcome: "block" });
    await expect(
      before(
        { prompt: `[[home-task:${dispatch.taskId}]] do work` },
        { runId: "run-2", sessionKey: "task-session", senderId: "home" },
      ),
    ).resolves.toEqual({ outcome: "pass" });
  });
});
