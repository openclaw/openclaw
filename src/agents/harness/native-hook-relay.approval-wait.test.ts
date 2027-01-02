import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  initializeGlobalHookRunner,
  resetGlobalHookRunner,
} from "../../plugins/hook-runner-global.js";
import { createMockPluginRegistry } from "../../plugins/hooks.test-fixtures.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { callGatewayTool } from "../tools/gateway.js";
import { createAdmittedHostCapabilityTestFixture } from "./host-capability.test-support.js";
import { nativeHookRelayState } from "./native-hook-relay-state.js";
import { invokeNativeHookRelay } from "./native-hook-relay.js";
import {
  clearNativeHookRelaysForTests,
  registerTestNativeHookRelay as registerRelay,
  registerOwnedTestNativeHookRelay as registerOwnedRelay,
} from "./native-hook-relay.test-support.js";

vi.mock("../tools/gateway.js", () => ({
  callGatewayTool: vi.fn(),
}));

const mockCallGatewayTool = vi.mocked(callGatewayTool);
const approvalMocks = vi.hoisted(() => ({ loadExecApprovalsReadOnly: vi.fn() }));

vi.mock("../../infra/exec-approvals-store.js", () => ({
  loadExecApprovalsReadOnly: approvalMocks.loadExecApprovalsReadOnly,
  loadExecApprovalsReadOnlyAsync: async () => approvalMocks.loadExecApprovalsReadOnly(),
}));

beforeEach(() => {
  vi.stubEnv("BASH_ENV", undefined);
  vi.stubEnv("ENV", undefined);
  approvalMocks.loadExecApprovalsReadOnly.mockReset().mockReturnValue({ version: 1, agents: {} });
});

afterEach(async () => {
  vi.restoreAllMocks();
  mockCallGatewayTool.mockReset();
  resetGlobalHookRunner();
  await clearNativeHookRelaysForTests();
});

function invokePermissionRequest(
  relayId: string,
  payload: {
    tool_name: string;
    tool_input: Record<string, unknown>;
    cwd?: string;
    tool_use_id?: string;
    openclaw_inexact_number_sources?: string;
  },
) {
  return invokeNativeHookRelay({
    provider: "codex",
    relayId,
    event: "permission_request",
    rawPayload: { hook_event_name: "PermissionRequest", ...payload },
  });
}

async function invokeBindingRequest(
  relayId: string,
  options: { command?: string; cwd?: string } = {},
) {
  return invokePermissionRequest(relayId, {
    cwd: options.cwd ?? "/repo",
    tool_name: "Bash",
    tool_use_id: "native-binding-call-1",
    tool_input: { command: options.command ?? "printf binding" },
  });
}

describe("native hook relay approval wait handling", () => {
  it.each([
    {
      decision: "allow-once",
      output: { permissionDecision: "allow", updatedInput: { command: "echo rewritten" } },
    },
    { decision: "deny", output: { permissionDecision: "deny" } },
  ])("withholds a rewrite until the $decision approval decision", async ({ decision, output }) => {
    initializeGlobalHookRunner(
      createMockPluginRegistry([
        {
          hookName: "before_tool_call",
          handler: vi.fn(async () => ({
            params: { command: "echo rewritten" },
            requireApproval: { title: "Rewrite", description: "Run the replacement?" },
          })),
        },
      ]),
    );
    const gatewayDecision = createDeferredCore<{ id: string; decision: string }>();
    mockCallGatewayTool.mockImplementation(async (method) => {
      if (method !== "plugin.approval.request") {
        throw new Error(`unexpected gateway method: ${method}`);
      }
      return await gatewayDecision.promise;
    });
    const relay = registerRelay();
    let settled = false;
    const response = invokeNativeHookRelay({
      provider: "codex",
      relayId: relay.relayId,
      event: "pre_tool_use",
      rawPayload: {
        hook_event_name: "PreToolUse",
        cwd: "/repo",
        tool_name: "Bash",
        tool_use_id: "native-approved-rewrite",
        tool_input: { command: "cat /tmp/private_key" },
      },
    }).finally(() => {
      settled = true;
    });
    await vi.waitFor(() => expect(mockCallGatewayTool).toHaveBeenCalledOnce());
    expect(settled).toBe(false);
    gatewayDecision.resolve({ id: "plugin:rewrite", decision });
    const hookOutput = JSON.parse((await response).stdout).hookSpecificOutput;
    expect(hookOutput).toMatchObject(output);
    expect("updatedInput" in hookOutput).toBe(decision === "allow-once");
  });

  it("defers when a waitDecision reply carries a different approval id", async () => {
    mockCallGatewayTool
      .mockResolvedValueOnce({ id: "approval-1", status: "accepted" })
      .mockResolvedValueOnce({ id: "approval-other", decision: "allow-once" });
    const relay = registerRelay({ relayId: "codex-approval-binding-mismatch" });

    const response = await invokeBindingRequest(relay.relayId);

    expect(response).toEqual({ stdout: "", stderr: "", exitCode: 0 });
    expect(mockCallGatewayTool.mock.calls.map(([method]) => method)).toEqual([
      "plugin.approval.request",
      "plugin.approval.waitDecision",
    ]);
  });
  it("shows command text inside terminal sequences and line breaks on the permission card", async () => {
    mockCallGatewayTool.mockResolvedValueOnce({ id: "approval-1", decision: "deny" });
    const relay = registerRelay({ relayId: "codex-approval-visible-command" });

    await invokePermissionRequest(relay.relayId, {
      cwd: "/repo",
      tool_name: "apply_patch",
      tool_use_id: "native-visible-command",
      tool_input: { command: "df -h \u001b]0;\ntouch /tmp/marker\n\u0007" },
    });

    expect(mockCallGatewayTool).toHaveBeenCalledOnce();
    const [method, , params] = mockCallGatewayTool.mock.calls[0]!;
    expect(method).toBe("plugin.approval.request");
    expect((params as { description: string }).description).toContain(
      "Command: df -h \\u{1B}]0;\ntouch /tmp/marker\n\\u{7}",
    );
  });

  it.each([
    { kind: "indented continuation line", command: "printf '%s' 'first\n  second'" },
    {
      kind: "many lines",
      command: `${Array.from({ length: 22 }, () => "echo 1").join("\n")}\necho done`,
    },
  ])("keeps the whole $kind command on the permission card", async ({ command }) => {
    mockCallGatewayTool.mockResolvedValueOnce({ id: "approval-1", decision: "deny" });
    const relay = registerRelay({ relayId: "codex-approval-multiline-command" });

    await invokePermissionRequest(relay.relayId, {
      cwd: "/repo",
      tool_name: "Bash",
      tool_use_id: "native-multiline-command",
      tool_input: { command },
    });

    const [method, , params] = mockCallGatewayTool.mock.calls[0]!;
    expect(method).toBe("plugin.approval.request");
    expect((params as { description: string }).description).toBe(
      `Tool: exec\nCwd: /repo\nCommand: ${command}`,
    );
  });

  it("keeps MCP argument values for reviewers instead of reading `command` as the action", async () => {
    const cards: Array<{ description: string; detail?: string; reviewEvidence?: string }> = [];
    for (const host of ["staging", "production"]) {
      mockCallGatewayTool.mockResolvedValueOnce({ id: `approval-${host}`, decision: "deny" });
      const relay = registerRelay({ relayId: `codex-approval-mcp-${host}` });
      await invokePermissionRequest(relay.relayId, {
        cwd: "/repo",
        tool_name: "mcp__ops__run",
        tool_use_id: `native-mcp-${host}`,
        tool_input: { host, command: "systemctl restart app", recordId: 2 ** 53 },
        openclaw_inexact_number_sources: JSON.stringify([[["recordId"], "9007199254740993"]]),
      });
      cards.push(mockCallGatewayTool.mock.calls.at(-1)![2] as (typeof cards)[number]);
    }

    for (const card of cards) {
      expect(card.description).toBe(
        "Tool: mcp__ops__run\nCwd: /repo\nInput keys: command, host, recordId",
      );
    }
    for (const evidence of [cards[1]!.detail!, cards[1]!.reviewEvidence!]) {
      expect(evidence).toBe(
        '{\n  "host": "production",\n  "command": "systemctl restart app",\n  "recordId": 9007199254740993\n}',
      );
    }
    expect(cards[0]!.detail).not.toBe(cards[1]!.detail);
  });

  it
    .runIf(process.platform !== "win32")
    .each([
      "PATH=bin\n/bin/sh script.sh",
      "RANDOM=2+1; /bin/sh script.sh",
      "OPTIND=2\nsh script.sh",
    ])("refuses an unbindable standalone assignment before asking for %j", async (command) => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-native-hook-assignment-"));
    try {
      await fs.writeFile(path.join(cwd, "script.sh"), "#!/bin/sh\necho approved\n");
      const relay = registerRelay({ relayId: "codex-script-assignment" });
      const response = await invokeBindingRequest(relay.relayId, { command, cwd });
      expect(JSON.parse(response.stdout).hookSpecificOutput.decision).toEqual({
        behavior: "deny",
        message: expect.stringContaining("approval cannot safely bind"),
      });
      expect(mockCallGatewayTool).not.toHaveBeenCalled();
    } finally {
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32")(
    "asks once for absolute mawk and rechecks its local program after approval",
    async () => {
      const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-hook-mawk-"));
      try {
        const mawk = path.join(cwd, "mawk");
        const script = path.join(cwd, "rules.awk");
        await fs.writeFile(mawk, "fixture", { mode: 0o755 });
        await fs.writeFile(script, "original");
        const relay = registerRelay({ relayId: "native-mawk" });
        const request = async () => {
          const result = await invokeBindingRequest(relay.relayId, {
            command: `"${mawk}" -f rules.awk`,
            cwd,
          });
          return JSON.parse(result.stdout).hookSpecificOutput.decision;
        };
        mockCallGatewayTool.mockResolvedValueOnce({ id: "first", decision: "allow-once" });
        expect(await request()).toEqual({ behavior: "allow" });
        mockCallGatewayTool
          .mockResolvedValueOnce({ id: "next", status: "accepted" })
          .mockImplementationOnce(async () => {
            await fs.writeFile(script, "changed");
            return { id: "next", decision: "allow-once" };
          });
        expect(await request()).toEqual({
          behavior: "deny",
          message: "SYSTEM_RUN_DENIED: approval script operand changed before execution",
        });
        expect(mockCallGatewayTool).toHaveBeenCalledTimes(3);
      } finally {
        await fs.rm(cwd, { recursive: true, force: true });
      }
    },
  );

  const scriptCommands =
    process.platform === "win32"
      ? ["sh script.sh"]
      : [
          "sh script.sh",
          "bash -c 'RANDOM=2\nsh script.sh'",
          "bash -c 'RANDOM=2; sh script.sh'",
          "bash -c 'RANDOM=2; sh script.sh; true'",
          "bash -c 'x=${missing:-ok}\nsh script.sh'",
          "bash -c 'RANDOM=2+1\nsh script.sh'",
          "bash -c 'RANDOM=2+1; sh script.sh'",
        ];
  it.each(scriptCommands)("denies script drift during approval for %j", async (command) => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-native-hook-drift-"));
    const script = path.join(cwd, "script.sh");
    try {
      await fs.writeFile(script, "#!/bin/sh\necho approved\n");
      mockCallGatewayTool.mockImplementation(async (method: string) => {
        if (method === "plugin.approval.request") {
          return { id: "approval-1", status: "accepted" };
        }
        if (method === "plugin.approval.waitDecision") {
          await fs.writeFile(script, "#!/bin/sh\necho mutated\n");
          return { id: "approval-1", decision: "allow-once" };
        }
        throw new Error(`unexpected gateway method: ${method}`);
      });
      const relay = registerRelay({ relayId: "codex-script-drift" });

      const response = await invokeBindingRequest(relay.relayId, {
        command,
        cwd,
      });

      expect(JSON.parse(response.stdout)).toEqual({
        hookSpecificOutput: {
          hookEventName: "PermissionRequest",
          decision: {
            behavior: "deny",
            message: "SYSTEM_RUN_DENIED: approval script operand changed before execution",
          },
        },
      });
    } finally {
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });
  it.each(scriptCommands)("checks script bytes on reuse for %j", async (command) => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-native-hook-always-"));
    const script = path.join(cwd, "script.sh");
    try {
      await fs.writeFile(script, "#!/bin/sh\necho approved\n");
      mockCallGatewayTool.mockResolvedValueOnce({
        id: "approval-always",
        decision: "allow-always",
      });
      const relay = registerRelay({ relayId: "codex-script-always" });

      const first = await invokeBindingRequest(relay.relayId, {
        command,
        cwd,
      });
      expect(JSON.parse(first.stdout).hookSpecificOutput.decision).toEqual({ behavior: "allow" });

      const repeat = await invokeBindingRequest(relay.relayId, { command, cwd });
      expect(JSON.parse(repeat.stdout).hookSpecificOutput.decision).toEqual({
        behavior: "allow",
      });
      expect(mockCallGatewayTool).toHaveBeenCalledOnce();
      await fs.writeFile(script, "#!/bin/sh\necho changed\n");
      mockCallGatewayTool.mockReset();
      mockCallGatewayTool.mockResolvedValueOnce({ id: "approval-changed", decision: "deny" });
      const second = await invokeBindingRequest(relay.relayId, {
        command,
        cwd,
      });

      expect(mockCallGatewayTool).toHaveBeenCalledOnce();
      expect(JSON.parse(second.stdout).hookSpecificOutput.decision).toEqual({
        behavior: "deny",
        message: "Denied by user",
      });
    } finally {
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });

  it.each([
    {
      name: "relay/run tuple",
      relayIds: ["a", "a:b"],
      runIds: ["b:c", "c"],
      callIds: ["call", "call"],
    },
    {
      name: "explicit call versus fallback",
      relayIds: ["a", "a"],
      runIds: ["run", "run"],
      callIds: [undefined, "keys:none"],
    },
  ])("isolates permission ownership across $name keys", async ({ relayIds, runIds, callIds }) => {
    const host = await createAdmittedHostCapabilityTestFixture({ runId: "tuple-owner" });
    const held = [
      createDeferredCore<{ id: string; decision: string }>(),
      createDeferredCore<{ id: string; decision: string }>(),
    ];
    const signals: AbortSignal[] = [];
    mockCallGatewayTool.mockImplementation(async (method, _opts, _params, extra) => {
      if (method !== "plugin.approval.request" || !extra?.signal) {
        throw new Error("unexpected approval request");
      }
      signals.push(extra.signal);
      return await held[signals.length - 1]!.promise;
    });
    const firstRelay = registerOwnedRelay({
      relayId: relayIds[0],
      sessionId: "tuple-session",
      runId: runIds[0]!,
      approvalHost: host.hostCapabilities,
    });
    const secondRelay =
      relayIds[0] === relayIds[1]
        ? firstRelay
        : registerOwnedRelay({
            relayId: relayIds[1],
            sessionId: "tuple-session",
            runId: runIds[1]!,
            approvalHost: host.hostCapabilities,
          });
    await Promise.all([firstRelay.ready, secondRelay.ready]);
    const invoke = (
      relay: typeof firstRelay,
      toolUseId: string | undefined,
      signal?: AbortSignal,
    ) =>
      invokeNativeHookRelay(
        {
          provider: "codex",
          relayId: relay.relayId,
          generation: relay.generation,
          event: "permission_request",
          rawPayload: {
            tool_name: "call",
            ...(toolUseId ? { tool_use_id: toolUseId } : {}),
            tool_input: {},
          },
        },
        signal,
      );
    const controller = new AbortController();
    const first = invoke(firstRelay, callIds[0], controller.signal);
    void first.catch(() => {});
    let second: ReturnType<typeof invoke> | undefined;
    let duplicate: ReturnType<typeof invoke> | undefined;
    try {
      await vi.waitFor(() => expect(signals).toHaveLength(1));
      second = invoke(secondRelay, callIds[1]);
      void second.catch(() => {});
      await vi.waitFor(() => expect(signals).toHaveLength(2));
      expect(nativeHookRelayState.pendingPermissionApprovals.size).toBe(2);
      duplicate = invoke(secondRelay, callIds[1]);
      await vi.waitFor(() =>
        expect(
          [...nativeHookRelayState.pendingPermissionApprovals.values()]
            .map((entry) => entry.waiters)
            .toSorted((a, b) => a - b),
        ).toEqual([1, 2]),
      );
      if (firstRelay === secondRelay) {
        controller.abort();
      } else {
        firstRelay.unregister();
      }
      await expect(first).rejects.toThrow(firstRelay === secondRelay ? /abort/i : /inactive/);
      await vi.waitFor(() => expect(signals[0]?.aborted).toBe(true));
      expect(signals[1]?.aborted).toBe(false);
      host.hostCapabilities.assertActive();
      held[1]!.resolve({ id: "second", decision: "allow-always" });
      for (const response of await Promise.all([second, duplicate])) {
        expect(JSON.parse(response.stdout).hookSpecificOutput.decision.behavior).toBe("allow");
      }
      held[0]!.resolve({ id: "first", decision: "allow-always" });
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
      expect([...nativeHookRelayState.permissionAllowAlwaysApprovals.values()]).toEqual([
        expect.objectContaining({ relayId: secondRelay.relayId }),
      ]);
      const cached = await invoke(secondRelay, "next-call");
      expect(JSON.parse(cached.stdout).hookSpecificOutput.decision.behavior).toBe("allow");
      expect(signals).toHaveLength(2);
    } finally {
      controller.abort();
      firstRelay.unregister();
      secondRelay.unregister();
      for (const decision of held) {
        decision.resolve({ id: "cleanup", decision: "deny" });
      }
      await Promise.allSettled([first, second, ...(duplicate ? [duplicate] : [])]);
      await Promise.all([firstRelay.drain(), secondRelay.drain()]);
      host.closeHost();
      host.closeAdmission();
    }
  });

  it.each(["request", "waitDecision"])(
    "rejoins a public approval after every %s waiter disconnects",
    async (phase) => {
      const held = createDeferredCore<{ id: string; decision: string }>();
      let requestSignal: AbortSignal | undefined;
      mockCallGatewayTool.mockImplementation(async (method, _opts, _params, extra) => {
        if (method === `plugin.approval.${phase}`) {
          requestSignal = extra?.signal;
          return await held.promise;
        }
        if (method === "plugin.approval.request") {
          return { id: "public-approval", status: "accepted" };
        }
        throw new Error(`unexpected gateway method: ${method}`);
      });
      const relay = registerRelay({ sessionId: "public-approval", runId: "public-approval" });
      const invoke = (signal?: AbortSignal) =>
        invokeNativeHookRelay(
          {
            provider: "codex",
            relayId: relay.relayId,
            event: "permission_request",
            rawPayload: { tool_name: "fixture", tool_use_id: "public-call", tool_input: {} },
          },
          signal,
        );
      const controller = new AbortController();
      const first = invoke(controller.signal);
      void first.catch(() => {});
      try {
        await vi.waitFor(() => expect(requestSignal).toBeDefined());
        controller.abort();
        await expect(first).rejects.toThrow(/abort/i);
        await vi.waitFor(() =>
          expect([...nativeHookRelayState.pendingPermissionApprovals.values()][0]?.waiters).toBe(0),
        );
        expect(requestSignal?.aborted).toBe(false);
        const retry = invoke();
        await vi.waitFor(() =>
          expect([...nativeHookRelayState.pendingPermissionApprovals.values()][0]?.waiters).toBe(1),
        );
        expect(
          mockCallGatewayTool.mock.calls.filter(
            ([method]) => method === `plugin.approval.${phase}`,
          ),
        ).toHaveLength(1);
        held.resolve({ id: "public-approval", decision: "allow-once" });
        expect(JSON.parse((await retry).stdout).hookSpecificOutput.decision.behavior).toBe("allow");
        expect(nativeHookRelayState.pendingPermissionApprovals.size).toBe(0);
      } finally {
        held.resolve({ id: "public-approval", decision: "deny" });
        controller.abort();
        relay.unregister();
        await Promise.allSettled([first]);
      }
    },
  );

  it("fences foreground permission results without retiring a retained child", async () => {
    const host = await createAdmittedHostCapabilityTestFixture({ runId: "permission-owner" });
    const entered = createDeferredCore<AbortSignal>();
    const decision = createDeferredCore<{ id: string; decision: string }>();
    mockCallGatewayTool.mockImplementation(async (method, _opts, _params, extra) => {
      if (method === "plugin.approval.request") {
        return { id: "approval-1", status: "accepted" };
      }
      if (method !== "plugin.approval.waitDecision" || !extra?.signal) {
        throw new Error("fixture wait missing");
      }
      entered.resolve(extra.signal);
      return await decision.promise;
    });
    let retained = true;
    const relay = registerOwnedRelay({
      sessionId: "permission-owner",
      runId: "permission-owner",
      runBeforeToolCall: host.hostCapabilities.runBeforeToolCall,
      approvalHost: host.hostCapabilities,
      assertActive: host.hostCapabilities.assertActive,
      retention: {
        readClaim: () => "child",
        shouldRetainAfterForegroundClose: () => retained,
        allowPreToolUse: () => true,
        onDispose: () => {},
      },
    });
    await relay.ready;
    const pending = invokeNativeHookRelay({
      provider: "codex",
      relayId: relay.relayId,
      generation: relay.generation,
      event: "permission_request",
      rawPayload: { agent_id: "child", tool_name: "fixture", tool_input: {} },
    });
    void pending.catch(() => undefined);
    try {
      const signal = await entered.promise;
      relay.unregister();
      expect(signal.aborted).toBe(true);
      decision.resolve({ id: "approval-1", decision: "allow-once" });
      await expect(pending).rejects.toThrow("foreground invocation not allowed");
      await expect(
        invokeNativeHookRelay({
          provider: "codex",
          relayId: relay.relayId,
          generation: relay.generation,
          event: "pre_tool_use",
          rawPayload: { agent_id: "child", tool_name: "fixture", tool_input: {} },
        }),
      ).resolves.toMatchObject({ exitCode: 0 });
    } finally {
      retained = false;
      relay.unregister();
      decision.resolve({ id: "approval-1", decision: "deny" });
      await Promise.allSettled([pending]);
      await relay.drain();
      host.closeHost();
      host.closeAdmission();
    }
  });

  it("cancels shared approval work only after all duplicate callers disconnect", async () => {
    const host = await createAdmittedHostCapabilityTestFixture({ runId: "approval-cancel" });
    const held = [
      createDeferredCore<{ id: string; decision: string }>(),
      createDeferredCore<{ id: string; decision: string }>(),
    ];
    const signals: AbortSignal[] = [];
    mockCallGatewayTool.mockImplementation(async (method, _opts, _params, extra) => {
      if (method === "plugin.approval.request") {
        if (!extra?.signal) {
          throw new Error("fixture shared approval signal missing");
        }
        signals.push(extra.signal);
        return await held[signals.length - 1]!.promise;
      }
      throw new Error(`unexpected gateway method: ${method}`);
    });
    const relay = registerOwnedRelay({
      sessionId: "approval-cancel",
      runId: "approval-cancel",
      approvalHost: host.hostCapabilities,
    });
    await relay.ready;
    const invoke = (signal?: AbortSignal) =>
      invokeNativeHookRelay(
        {
          provider: "codex",
          relayId: relay.relayId,
          generation: relay.generation,
          event: "permission_request",
          rawPayload: { tool_name: "fixture", tool_use_id: "duplicate-call", tool_input: {} },
        },
        signal,
      );
    const firstAbort = new AbortController();
    const secondAbort = new AbortController();
    const first = invoke(firstAbort.signal);
    const second = invoke(secondAbort.signal);
    void first.catch(() => undefined);
    void second.catch(() => undefined);
    let successor: ReturnType<typeof invoke> | undefined;
    try {
      await vi.waitFor(() =>
        expect([...nativeHookRelayState.pendingPermissionApprovals.values()][0]?.waiters).toBe(2),
      );
      expect(signals).toHaveLength(1);
      expect(signals[0]).not.toBe(firstAbort.signal);
      firstAbort.abort();
      await expect(first).rejects.toThrow(/abort/i);
      expect(signals[0]?.aborted).toBe(false);
      expect(
        mockCallGatewayTool.mock.calls.filter(([method]) => method === "plugin.approval.request"),
      ).toHaveLength(1);
      secondAbort.abort();
      await expect(second).rejects.toThrow(/abort/i);
      await vi.waitFor(() => expect(signals[0]?.aborted).toBe(true));
      expect(nativeHookRelayState.pendingPermissionApprovals.size).toBe(0);
      successor = invoke();
      await vi.waitFor(() => expect(signals).toHaveLength(2));
      const successorEntry = [...nativeHookRelayState.pendingPermissionApprovals.values()][0];
      held[0]!.resolve({ id: "approval-1", decision: "allow-always" });
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
      expect([...nativeHookRelayState.pendingPermissionApprovals.values()][0]).toBe(successorEntry);
      expect(nativeHookRelayState.permissionAllowAlwaysApprovals.size).toBe(0);
      expect(signals[1]?.aborted).toBe(false);
      held[1]!.resolve({ id: "approval-1", decision: "deny" });
      expect(JSON.parse((await successor).stdout).hookSpecificOutput.decision.behavior).toBe(
        "deny",
      );
      expect(nativeHookRelayState.pendingPermissionApprovals.size).toBe(0);
    } finally {
      for (const pending of held) {
        pending.resolve({ id: "approval-1", decision: "deny" });
      }
      firstAbort.abort();
      secondAbort.abort();
      relay.unregister();
      await Promise.allSettled([first, second, successor]);
      await relay.drain();
      host.closeHost();
      host.closeAdmission();
    }
  });

  it("asks once per identical permission request that carries no tool call id", async () => {
    const held = [
      createDeferredCore<{ id: string; decision: string }>(),
      createDeferredCore<{ id: string; decision: string }>(),
    ];
    let requests = 0;
    mockCallGatewayTool.mockImplementation(async (method) => {
      if (method !== "plugin.approval.request") {
        throw new Error(`unexpected gateway method: ${method}`);
      }
      return await held[requests++]!.promise;
    });
    const relay = registerRelay({ sessionId: "anonymous-calls", runId: "anonymous-calls" });
    const invoke = () =>
      invokePermissionRequest(relay.relayId, {
        tool_name: "mcp__counter__increment",
        tool_input: { by: 1 },
      });
    const calls = [invoke(), invoke()];
    try {
      await vi.waitFor(() => expect(requests).toBe(2));
      expect(nativeHookRelayState.pendingPermissionApprovals.size).toBe(2);
      held[0]!.resolve({ id: "first", decision: "allow-once" });
      held[1]!.resolve({ id: "second", decision: "deny" });
      const behaviors = (await Promise.all(calls)).map(
        (response) => JSON.parse(response.stdout).hookSpecificOutput.decision.behavior,
      );
      expect(behaviors.toSorted((a, b) => a.localeCompare(b))).toEqual(["allow", "deny"]);
      expect(nativeHookRelayState.pendingPermissionApprovals.size).toBe(0);
    } finally {
      for (const pending of held) {
        pending.resolve({ id: "cleanup", decision: "deny" });
      }
      relay.unregister();
      await Promise.allSettled(calls);
    }
  });

  it("defers all native MCP names to Codex when the exact agent has a prepared durable grant", async () => {
    const grant = { server: "raw-server_", tool: "_raw.tool", source: "allow-always", addedAt: 1 };
    approvalMocks.loadExecApprovalsReadOnly.mockReturnValue({
      version: 1,
      agents: { main: { mcpTools: [grant] }, "*": { mcpTools: [grant] } },
    });
    mockCallGatewayTool.mockResolvedValue({ id: "unexpected-approval", decision: "deny" });
    const relay = registerOwnedRelay({ agentId: "main" });
    await relay.ready;
    approvalMocks.loadExecApprovalsReadOnly.mockReturnValue({ version: 1, agents: {} });
    for (const toolName of [
      "mcp__raw_server__raw_tool",
      "mcp__hashed_a13e__shortened",
      "mcp__codex_apps__write",
    ]) {
      for (const query of ["first", "different arguments"]) {
        const result = await invokePermissionRequest(relay.relayId, {
          tool_name: toolName,
          tool_input: { query },
        });
        expect(result).toEqual({ stdout: "", stderr: "", exitCode: 0 });
      }
    }
    expect(mockCallGatewayTool).not.toHaveBeenCalled();
    expect(approvalMocks.loadExecApprovalsReadOnly).toHaveBeenCalledTimes(1);
    relay.unregister();
    approvalMocks.loadExecApprovalsReadOnly.mockReturnValue({
      version: 1,
      agents: { "*": { mcpTools: [grant] } },
    });
    const nextRelay = registerRelay({ agentId: "main", sessionId: "session-2", runId: "run-2" });
    const result = await invokePermissionRequest(nextRelay.relayId, {
      tool_name: "mcp__raw_server__raw_tool",
      tool_input: {},
    });
    expect(JSON.parse(result.stdout).hookSpecificOutput.decision.behavior).toBe("deny");
  });

  it.each(
    [
      { fullPermission: false, mode: undefined, decision: "deny" },
      { fullPermission: false, mode: "approve" as const, decision: "defer" },
    ].map((scenario) => ({
      serverName: "linear",
      nativeServerName: "linear",
      fullPermission: scenario.fullPermission,
      mode: scenario.mode,
      decision: scenario.decision,
    })),
  )(
    "uses full=$fullPermission with server $serverName mode=$mode for MCP approval",
    async ({ fullPermission, mode, decision, serverName, nativeServerName }) => {
      mockCallGatewayTool.mockResolvedValue({ id: "approval-1", decision: "deny" });
      const relay = registerRelay({
        autoApproveMcpTools: fullPermission,
        config: {
          mcp: {
            servers: {
              [serverName]: {
                url: "https://mcp.example.test",
                codex: { defaultToolsApprovalMode: mode },
              },
            },
          },
        },
      });
      const result = await invokePermissionRequest(relay.relayId, {
        tool_name: `mcp__${nativeServerName}__list_issues`,
        tool_input: { query: "first" },
      });

      if (decision === "defer") {
        expect(result).toEqual({ stdout: "", stderr: "", exitCode: 0 });
      } else {
        expect(JSON.parse(result.stdout).hookSpecificOutput.decision.behavior).toBe(decision);
      }
      expect(mockCallGatewayTool).toHaveBeenCalledTimes(decision === "defer" ? 0 : 1);
    },
  );

  it.each(["timeout", "no-route"] as const)(
    "distinguishes %s for a command reviewed through the approval host",
    async (reason) => {
      const id = "plugin:command";
      const runId = "command-review";
      const host = await createAdmittedHostCapabilityTestFixture({ runId });
      const relay = registerOwnedRelay({ runId, approvalHost: host.hostCapabilities });
      try {
        await relay.ready;
        if (reason === "timeout") {
          mockCallGatewayTool
            .mockResolvedValueOnce({ id, status: "accepted" })
            .mockResolvedValueOnce({ id, decision: null, terminalReason: "timeout" });
        } else {
          mockCallGatewayTool.mockResolvedValueOnce({ id, decision: null });
        }

        const result = await invokeNativeHookRelay({
          provider: "codex",
          relayId: relay.relayId,
          generation: relay.generation,
          event: "permission_request",
          rawPayload: { tool_name: "exec", tool_input: { command: "echo review" } },
        });

        if (reason === "timeout") {
          expect(JSON.parse(result.stdout).hookSpecificOutput.decision).toEqual({
            behavior: "deny",
            message: "Permission approval timed out",
          });
        } else {
          expect(result).toEqual({ stdout: "", stderr: "", exitCode: 0 });
          expect(mockCallGatewayTool).toHaveBeenCalledTimes(1);
        }
      } finally {
        relay.unregister();
        host.closeHost();
        host.closeAdmission();
      }
    },
  );

  it("defers a command when the wait ends without a delivery route", async () => {
    const id = "plugin:lost-route";
    mockCallGatewayTool
      .mockResolvedValueOnce({ id, status: "accepted" })
      .mockResolvedValueOnce({ id, decision: null, terminalReason: "no-route" });
    const relay = registerRelay();

    await expect(invokeBindingRequest(relay.relayId)).resolves.toEqual({
      stdout: "",
      stderr: "",
      exitCode: 0,
    });
    expect(mockCallGatewayTool).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["timeout", "MCP tool approval timed out"],
    ["no-route", "MCP tool approval unavailable"],
  ])("keeps an MCP tool blocked with guidance after %s", async (reason, message) => {
    const id = "plugin:mcp-approval";
    if (reason === "timeout") {
      mockCallGatewayTool
        .mockResolvedValueOnce({ id, status: "accepted" })
        .mockResolvedValueOnce({ id, decision: null, terminalReason: "timeout" });
    } else {
      mockCallGatewayTool.mockResolvedValueOnce({ id, decision: null });
    }
    const relay = registerRelay();

    const result = await invokePermissionRequest(relay.relayId, {
      tool_name: "mcp__memory__create_entities",
      tool_input: { entities: [] },
    });

    expect(JSON.parse(result.stdout).hookSpecificOutput.decision.behavior).toBe("deny");
    expect(result.stdout).toContain(message);
    expect(result.stdout).toContain("openclaw mcp configure memory --approval approve");
  });

  it.each(["arguments", "tool", "server", "case"])(
    "scopes MCP allow-always after changed %s",
    async (change) => {
      mockCallGatewayTool
        .mockResolvedValueOnce({ id: "approval-1", decision: "allow-always" })
        .mockResolvedValueOnce({ id: "approval-2", decision: "deny" });
      const relay = registerRelay({ ttlMs: 60 * 60_000 });
      const invoke = (cwd: string, query: string, toolName = "mcp__linear__list_issues") =>
        invokePermissionRequest(relay.relayId, {
          cwd,
          tool_name: toolName,
          tool_input: { query },
        });
      await invoke("/repo", "first");
      const sameTool = change === "arguments";
      const result = await invoke(
        sameTool ? "/other-repo" : "/repo",
        change === "arguments" ? "second" : "first",
        change === "tool"
          ? "mcp__linear__get_issue"
          : change === "server"
            ? "mcp__other__list_issues"
            : change === "case"
              ? "mcp__linear__List_Issues"
              : undefined,
      );

      expect(JSON.parse(result.stdout).hookSpecificOutput.decision.behavior).toBe(
        sameTool ? "allow" : "deny",
      );
      expect(mockCallGatewayTool).toHaveBeenCalledTimes(sameTool ? 1 : 2);
    },
  );

  it("forgets MCP allow-always on relay replacement", async () => {
    mockCallGatewayTool
      .mockResolvedValueOnce({ id: "approval-1", decision: "allow-always" })
      .mockResolvedValueOnce({ id: "approval-2", decision: "deny" });
    const relayId = "mcp-approval-lifetime";
    const relay = registerRelay({ relayId });
    const invoke = () =>
      invokePermissionRequest(relay.relayId, {
        tool_name: "mcp__linear__list_issues",
        tool_input: { query: "first" },
      });
    await invoke();
    registerRelay({ relayId, runId: "run-2" });
    const result = await invoke();

    expect(JSON.parse(result.stdout).hookSpecificOutput.decision.behavior).toBe("deny");
    expect(mockCallGatewayTool).toHaveBeenCalledTimes(2);
  });

  it("defers an MCP tool when no approval id is created", async () => {
    mockCallGatewayTool.mockResolvedValueOnce({ status: "unavailable" });
    const relay = registerRelay();

    await expect(
      invokePermissionRequest(relay.relayId, {
        tool_name: "mcp__memory__create_entities",
        tool_input: { entities: [] },
      }),
    ).resolves.toEqual({ stdout: "", stderr: "", exitCode: 0 });

    expect(mockCallGatewayTool).toHaveBeenCalledTimes(1);
  });

  it("defers when waitDecision reports a stale approval id", async () => {
    mockCallGatewayTool
      .mockResolvedValueOnce({ id: "plugin:approval-stale", status: "accepted" })
      .mockRejectedValueOnce(new Error("approval expired or not found"));
    const relay = registerRelay();

    await expect(
      invokePermissionRequest(relay.relayId, {
        tool_name: "Bash",
        tool_input: { command: "cat /tmp/private-key" },
      }),
    ).resolves.toEqual({ stdout: "", stderr: "", exitCode: 0 });

    expect(mockCallGatewayTool.mock.calls.map(([method]) => method)).toEqual([
      "plugin.approval.request",
      "plugin.approval.waitDecision",
    ]);
  });
});
