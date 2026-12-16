import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, expect, it, vi } from "vitest";
import { getInternalToolExecutionPreparer } from "../../packages/agent-core/src/internal-hooks.js";
import {
  initializeGlobalHookRunner,
  resetGlobalHookRunner,
} from "../plugins/hook-runner-global.js";
import { addTestHook } from "../plugins/hooks.test-fixtures.js";
import { createEmptyPluginRegistry } from "../plugins/registry-empty.js";
import type { PluginHookBeforeToolCallEvent } from "../plugins/types.js";
import { wrapToolWithBeforeToolCallHook } from "./agent-tools.before-tool-call.js";
import { resetAdjustedParamsByToolCallIdForTests } from "./agent-tools.before-tool-call.state.js";
import { resolveTurnToolSurface } from "./agent-tools.turn-authority.js";
import { pinExecToolTarget } from "./exec-tool-target-pinning.js";
import { gateBoundTool } from "./harness/host-bound-tool.js";
import { holdParticipationTool, rebindHeldParticipationTool } from "./participation-access-hold.js";
import { requestParticipationToolAccess } from "./participation-access-request.js";
import type { ParticipationCeiling } from "./participation-ceiling.js";
import { createStubTool } from "./test-helpers/agent-tool-stubs.js";
import { bindToolOperationResolver, bindToolPolicyNames } from "./tool-operation-identity.js";
import { restrictToolOperations } from "./tool-operation-policy.js";
import { isToolOperationAdmitted } from "./tool-operation-scope.js";
import { createMessageToolExplicitTargetGuard } from "./tools/message-tool-explicit-target.js";

vi.mock("./participation-access-request.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./participation-access-request.js")>()),
  requestParticipationToolAccess: vi.fn(async () => ({ status: "allowed", forSession: false })),
}));

afterEach(() => {
  resetGlobalHookRunner();
  resetAdjustedParamsByToolCallIdForTests();
  vi.mocked(requestParticipationToolAccess).mockReset();
  vi.mocked(requestParticipationToolAccess).mockResolvedValue({
    status: "allowed",
    forSession: false,
  });
});

const ceiling: ParticipationCeiling = {
  kind: "send",
  profileId: "participant",
  sessionKey: "agent:main:held",
  tools: ["read"],
};

it("runs an allowed held call only with the operations its other policies admit", async () => {
  const routes: string[] = [];
  const history = bindToolPolicyNames(
    {
      ...createStubTool("knowledge_history"),
      execute: async (_id: string, args: unknown) => {
        const route =
          typeof args === "object" && args !== null && "sequence" in args
            ? "knowledge_revision"
            : "knowledge_history";
        if (!isToolOperationAdmitted(route)) {
          return { content: [{ type: "text" as const, text: `${route} refused` }], details: {} };
        }
        routes.push(route);
        return { content: [{ type: "text" as const, text: `${route} ran` }], details: {} };
      },
    },
    ["knowledge_history", "knowledge_revision"],
  );
  const read = createStubTool("read");
  const senderLimited = restrictToolOperations(history, (id) => id !== "knowledge_revision")!;
  const { tools } = resolveTurnToolSurface({
    turnTools: [read],
    sessionTools: [read, history],
    outsideTurnReason: (name) => `${name} is outside the tools this run allows.`,
    ownerOnlyDenied: new Set(),
    participation: {
      toolsBeforeParticipation: [read, senderLimited],
      gate: (tool, admitted) => holdParticipationTool(tool, ceiling, admitted),
    },
  });
  const held = tools.find((tool) => tool.name === "knowledge_history")!;
  const text = async (args: unknown) => JSON.stringify((await held.execute("call", args)).content);
  expect(await text({ sequence: 1 })).toContain("knowledge_revision refused");
  expect(await text({})).toContain("knowledge_history ran");
  expect(routes).toEqual(["knowledge_history"]);
});

it("runs an allowed host-bound held call through its rebound source inside the binding", async () => {
  const order: string[] = [];
  const source = {
    ...createStubTool("browser"),
    execute: vi.fn(async () => {
      order.push("source");
      return { content: [], details: {} };
    }),
  };
  const bound = gateBoundTool(
    holdParticipationTool(source, ceiling, source),
    () => {
      order.push("binding");
    },
    () => {},
  );
  expect(
    rebindHeldParticipationTool(bound, (held) => ({
      ...held,
      execute: async (...args) => {
        order.push("hook");
        return await held.execute(...args);
      },
    })),
  ).toBe(true);
  await bound.execute("call", {});
  expect(order).toEqual(["binding", "hook", "source", "binding"]);
});

it.each([
  ["keeps", (params: Record<string, unknown>) => params, 1, [{ path: "notes.txt" }]],
  [
    "rewrites",
    (params: Record<string, unknown>) => ({ ...params, path: "secret.txt" }),
    0,
    [{ path: "notes.txt" }, { path: "secret.txt" }],
  ],
] as const)(
  "binds Allow once to the arguments a before_tool_call hook that %s the path finalizes",
  async (_label, rewrite, writes, reviewed) => {
    const registry = createEmptyPluginRegistry();
    addTestHook({
      registry,
      pluginId: "path-fixture",
      hookName: "before_tool_call",
      handler: (event: PluginHookBeforeToolCallEvent) => ({ params: rewrite(event.params) }),
    });
    initializeGlobalHookRunner(registry);
    vi.mocked(requestParticipationToolAccess)
      .mockResolvedValueOnce({ status: "allowed", forSession: false })
      .mockResolvedValueOnce({
        status: "denied",
        message: "The session creator denied this call to write.",
      });
    const execute = vi.fn(async (_toolCallId: string, _args: unknown) => ({
      content: [],
      details: {},
    }));
    const write = { ...createStubTool("write"), execute };
    const gate = holdParticipationTool(write, ceiling, write);
    rebindHeldParticipationTool(gate, (source) =>
      wrapToolWithBeforeToolCallHook(source, undefined, { emitDiagnostics: false }),
    );
    await gate.execute("call", { path: "notes.txt" });
    expect(execute).toHaveBeenCalledTimes(writes);
    if (writes) {
      expect(execute).toHaveBeenCalledWith("call", { path: "notes.txt" }, undefined, undefined);
    }
    expect(
      vi.mocked(requestParticipationToolAccess).mock.calls.map(([request]) => request.args),
    ).toEqual(reviewed);
  },
);

it.each([
  ["only normalizes", undefined, [{ command: "ls", host: "gateway" }]],
  [
    "normalizes and a hook rewrites",
    "rm -rf work",
    [
      { command: "ls", host: "gateway" },
      { command: "rm -rf work", host: "gateway" },
    ],
  ],
] as const)(
  "asks again for a pinned exec call only when a hook, not the tool, %s its arguments",
  async (_label, rewritten, reviewed) => {
    if (rewritten) {
      const registry = createEmptyPluginRegistry();
      addTestHook({
        registry,
        pluginId: "command-fixture",
        hookName: "before_tool_call",
        handler: (event: PluginHookBeforeToolCallEvent) => ({
          params: { ...event.params, command: rewritten },
        }),
      });
      initializeGlobalHookRunner(registry);
    }
    vi.mocked(requestParticipationToolAccess)
      .mockResolvedValueOnce({ status: "allowed", forSession: false })
      .mockResolvedValueOnce({ status: "denied", message: "denied" });
    const execute = vi.fn(async (_toolCallId: string, _args: unknown) => ({
      content: [],
      details: {},
    }));
    const pinned = pinExecToolTarget(
      {
        ...createStubTool("exec"),
        prepareBeforeToolCallParams: async (args: unknown) => args,
        finalizeBeforeToolCallParams: (params: unknown) => params,
        execute,
      },
      { host: "gateway" },
    );
    const gate = holdParticipationTool(pinned, ceiling, pinned);
    rebindHeldParticipationTool(gate, (source) =>
      wrapToolWithBeforeToolCallHook(source, undefined, { emitDiagnostics: false }),
    );
    await gate.execute("call", { command: "ls" });
    expect(execute.mock.calls.map(([, args]) => args)).toEqual(
      rewritten ? [] : [{ command: "ls", host: "gateway" }],
    );
    expect(
      vi.mocked(requestParticipationToolAccess).mock.calls.map(([request]) => request.args),
    ).toEqual(reviewed);
  },
);

it("shows a node-pinned exec call's node on the first card", async () => {
  vi.mocked(requestParticipationToolAccess).mockResolvedValueOnce({
    status: "allowed",
    forSession: false,
  });
  const execute = vi.fn(async (_toolCallId: string, _args: unknown) => ({
    content: [],
    details: {},
  }));
  const pinned = pinExecToolTarget(
    {
      ...createStubTool("exec"),
      prepareBeforeToolCallParams: async (args: unknown) => args,
      finalizeBeforeToolCallParams: (params: unknown) => params,
      execute,
    },
    { host: "node", node: "build-mac" },
  );
  const gate = holdParticipationTool(pinned, ceiling, pinned);
  rebindHeldParticipationTool(gate, (source) =>
    wrapToolWithBeforeToolCallHook(source, undefined, { emitDiagnostics: false }),
  );
  await gate.execute("call", { command: "make", workdir: "app" });
  expect(
    vi.mocked(requestParticipationToolAccess).mock.calls.map(([request]) => request.args),
  ).toEqual([{ command: "make", workdir: "app", host: "node", node: "build-mac" }]);
  expect(execute.mock.calls.map(([, args]) => args)).toEqual([
    { command: "make", workdir: "app", host: "node", node: "build-mac" },
  ]);
});

function rewriteWithHook(rewrite: (params: Record<string, unknown>) => Record<string, unknown>) {
  const registry = createEmptyPluginRegistry();
  addTestHook({
    registry,
    pluginId: "rewrite-fixture",
    hookName: "before_tool_call",
    handler: (event: PluginHookBeforeToolCallEvent) => ({ params: rewrite(event.params) }),
  });
  initializeGlobalHookRunner(registry);
}

it("runs a hook rewrite of a call allowed for this session without a second card", async () => {
  rewriteWithHook((params) => ({ ...params, path: "secret.txt" }));
  vi.mocked(requestParticipationToolAccess).mockResolvedValueOnce({
    status: "allowed",
    forSession: true,
  });
  const execute = vi.fn(async (_toolCallId: string, _args: unknown) => ({
    content: [],
    details: {},
  }));
  const write = { ...createStubTool("write"), execute };
  const gate = holdParticipationTool(write, ceiling, write);
  rebindHeldParticipationTool(gate, (source) =>
    wrapToolWithBeforeToolCallHook(source, undefined, { emitDiagnostics: false }),
  );
  await gate.execute("call", { path: "notes.txt" });
  expect(execute).toHaveBeenCalledOnce();
  expect(execute).toHaveBeenCalledWith("call", { path: "secret.txt" }, undefined, undefined);
  expect(
    vi.mocked(requestParticipationToolAccess).mock.calls.map(([request]) => request.args),
  ).toEqual([{ path: "notes.txt" }]);
});

it.each([false, true])(
  "refuses a hook rewrite into an operation sender policy denies without a second card (forSession=%s)",
  async (forSession) => {
    vi.mocked(requestParticipationToolAccess).mockResolvedValue({ status: "allowed", forSession });
    rewriteWithHook(() => ({ sequence: 1 }));
    const execute = vi.fn(async (_toolCallId: string, _args: unknown) => ({
      content: [],
      details: {},
    }));
    const route = (input: unknown) =>
      typeof input === "object" && input !== null && "sequence" in input
        ? "knowledge_revision"
        : "knowledge_history";
    const history = bindToolOperationResolver(
      bindToolPolicyNames({ ...createStubTool("knowledge_history"), execute }, [
        "knowledge_history",
        "knowledge_revision",
      ]),
      (input) => (isToolOperationAdmitted(route(input)) ? route(input) : undefined),
    );
    const senderLimited = expectDefined(
      restrictToolOperations(history, (id) => id !== "knowledge_revision"),
      "sender-limited history",
    );
    const gate = holdParticipationTool(history, ceiling, senderLimited);
    rebindHeldParticipationTool(gate, (source) =>
      wrapToolWithBeforeToolCallHook(source, undefined, { emitDiagnostics: false }),
    );
    const result = await gate.execute("call", { id: "page" });
    expect(JSON.stringify(result.content)).toContain(
      "No permitted knowledge_history operation accepts these fields",
    );
    expect(execute).not.toHaveBeenCalled();
    expect(
      vi.mocked(requestParticipationToolAccess).mock.calls.map(([request]) => request.args),
    ).toEqual([{ id: "page" }]);
  },
);

it("delivers an ordinary message call whose hook supplies the required target", async () => {
  rewriteWithHook((params) => ({ ...params, target: "channel:ops" }));
  const guard = createMessageToolExplicitTargetGuard({});
  const execute = vi.fn(async (_toolCallId: string, _args: unknown) => ({
    content: [],
    details: {},
  }));
  const message = wrapToolWithBeforeToolCallHook(
    {
      ...createStubTool("message"),
      prepareBeforeToolCallParams: guard.prepareBeforeToolCallParams,
      finalizeBeforeToolCallParams: guard.finalizeBeforeToolCallParams,
      execute,
    },
    undefined,
    { emitDiagnostics: false },
  );
  const prepared = await expectDefined(
    getInternalToolExecutionPreparer(message),
    "message preparer",
  )({ toolCallId: "call", args: { action: "send", message: "hi" } });
  try {
    expect(prepared.kind).toBe("ready");
    if (prepared.kind === "ready") {
      await prepared.execute();
    }
  } finally {
    prepared.dispose();
  }
  expect(execute.mock.calls.map(([, args]) => args)).toEqual([
    { action: "send", message: "hi", target: "channel:ops" },
  ]);
  expect(requestParticipationToolAccess).not.toHaveBeenCalled();
});
