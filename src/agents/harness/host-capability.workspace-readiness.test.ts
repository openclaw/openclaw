import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  attachInternalToolExecutionPreparer,
  getInternalToolExecutionPreparer,
  type InternalToolExecutionPreparer,
} from "../../../packages/agent-core/src/internal-hooks.js";
import { createDeferred } from "../../../test/helpers/promise.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import { resetAgentRunRegistryForTest } from "../../infra/agent-run-registry.js";
import { setPluginToolMeta } from "../../plugins/tool-metadata.js";
import { recordAcceptedSteeredInput } from "../../sessions/reply-operation-steered-input.js";
import { runBeforeToolCallHook } from "../agent-tools.before-tool-call.js";
import { markCodeModeControlTool } from "../code-mode-control-tools.js";
import { resolveOpenClawPluginToolInputs } from "../openclaw-tools.plugin-context.js";
import { createSandboxTestContext } from "../sandbox/test-fixtures.js";
import { createHostSandboxFsBridge } from "../test-helpers/host-sandbox-fs-bridge.js";
import { runWithAgentWorkspaceReadiness } from "../workspace-readiness.js";
import { createAgentHarnessHostCapabilities } from "./host-capability.js";
import {
  admissionFixture,
  bindTool,
  testTool,
  workspaceDefaults,
} from "./host-capability.shard.test-support.js";

function pendingWorkspace(sessionKey: string, assertCurrent = () => {}) {
  const ready = createDeferred();
  const waiting = createDeferred();
  return {
    ready,
    waiting,
    scope: {
      sessionKey,
      assertCurrent,
      waitUntilReady: () => {
        waiting.resolve();
        return ready.promise;
      },
    },
  };
}

vi.mock("../agent-tools.before-tool-call.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agent-tools.before-tool-call.js")>()),
  rewrapToolWithBeforeToolCallHook: vi.fn((tool) => tool),
  runBeforeToolCallHook: vi.fn(async ({ params }) => ({ blocked: false, params })),
}));
const mockRunBefore = vi.mocked(runBeforeToolCallHook);
const openLoopback = vi.hoisted(() => vi.fn(async () => ({})));
// mock-isolation: the real module starts the Gateway MCP loopback server.
vi.mock("./host-tool-loopback.js", () => ({ openHarnessToolLoopback: openLoopback }));

const fixture = admissionFixture(workspaceDefaults);
const closeAdmissions = fixture.closeAdmissions;
function admittedAttempt(...args: Parameters<typeof fixture.admittedAttempt>) {
  const config = args[1]?.config;
  setRuntimeConfigSnapshot(config ?? {}, config);
  return fixture.admittedAttempt(...args);
}

afterEach(() => {
  closeAdmissions();
  resetAgentRunRegistryForTest();
  clearRuntimeConfigSnapshot();
});
beforeEach(() => {
  mockRunBefore.mockClear();
});

describe("agent harness workspace readiness and boundaries", () => {
  it.each(["host", "admission"] as const)(
    "retires local scratch preparation with its %s owner",
    async (owner) => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "host-exec-scratch-"));
      const { attempt, admission } = await admittedAttempt("local-scratch");
      const host = createAgentHarnessHostCapabilities({ attempt, pluginId: "codex" });
      try {
        const retained = host.capabilities.prepareLocalExecScratch;
        const env = await retained?.({ cwd: root });
        const scratch = path.join(fs.realpathSync(root), ".openclaw/tmp");
        expect(env).toEqual({ TMPDIR: scratch, TMP: scratch, TEMP: scratch });
        expect(fs.statSync(scratch).isDirectory()).toBe(true);
        if (owner === "host") {
          host.close();
        } else {
          admission.close();
        }
        expect(() => retained?.({ cwd: root })).toThrow();
      } finally {
        host.close();
        fs.rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it.each(["host", "admission"] as const)(
    "retires continuation retry preparation with its %s owner",
    async (owner) => {
      const prepare = vi.fn();
      const { attempt, admission } = await admittedAttempt("retry-settings", {
        prepareContinuationRetryCount: prepare,
      });
      const host = createAgentHarnessHostCapabilities({ attempt, pluginId: "codex" });
      const retained = host.capabilities.prepareContinuationRetryCount;
      expect(retained).toBeTypeOf("function");
      attempt.prepareContinuationRetryCount = vi.fn();
      retained?.({ cwd: "/attempt/worktree" });
      expect(prepare).toHaveBeenCalledExactlyOnceWith({ cwd: "/attempt/worktree" });
      if (owner === "host") {
        host.close();
      } else {
        admission.close();
      }
      expect(() => retained?.({ cwd: "/attempt/worktree" })).toThrow();
      expect(prepare).toHaveBeenCalledOnce();
      host.close();
    },
  );

  it.each(["read", "pdf", "workspace_plugin"])(
    "waits for the workspace before %s runs while independent tools remain usable",
    async (name) => {
      const { attempt } = await admittedAttempt("pending-workspace");
      const { ready, waiting, scope } = pendingWorkspace(attempt.sessionKey!);
      const { tool, execute } = testTool();
      tool.name = name;
      if (name === "workspace_plugin") {
        setPluginToolMeta(tool, { pluginId: "fixture", optional: false, workspaceAccess: true });
      }
      const web = testTool();
      web.tool.name = "web_search";
      const code = testTool();
      code.tool.name = "exec";
      markCodeModeControlTool(code.tool);
      const host = await runWithAgentWorkspaceReadiness(scope, async () =>
        createAgentHarnessHostCapabilities({ attempt, pluginId: "codex" }),
      );
      const [bound, independent, codeControl] = host.capabilities.bindToolSurface([
        tool,
        web.tool,
        code.tool,
      ]);
      const pending = bound!.execute("workspace", {});
      await Promise.race([waiting.promise, pending]);
      await independent!.execute("web", {});
      await codeControl!.execute("code", {});
      expect(web.execute).toHaveBeenCalledOnce();
      expect(code.execute).toHaveBeenCalledOnce();
      expect(execute).not.toHaveBeenCalled();
      ready.resolve();
      await pending;
      expect(execute).toHaveBeenCalledOnce();
      host.close();
    },
  );

  it("checks host authority after workspace readiness before preparing a tool", async () => {
    const { attempt } = await admittedAttempt("pending-workspace-preparation");
    const { ready, waiting, scope } = pendingWorkspace(attempt.sessionKey!);
    const { tool } = testTool();
    const prepare = vi.fn<InternalToolExecutionPreparer>(async () => ({
      kind: "immediate",
      outcome: { kind: "result", result: { content: [], details: {} }, isError: false },
      dispose() {},
    }));
    attachInternalToolExecutionPreparer(tool, prepare);
    const { host, bound } = await runWithAgentWorkspaceReadiness(scope, async () =>
      bindTool(attempt, tool),
    );
    const pending = getInternalToolExecutionPreparer(bound)!({ toolCallId: "prepare", args: {} });
    await Promise.race([waiting.promise, pending]);
    expect(prepare).not.toHaveBeenCalled();
    host.close();
    ready.resolve();
    await expect(pending).rejects.toThrow("no longer active");
    expect(prepare).not.toHaveBeenCalled();
  });

  it.each(["Bash", "apply_patch", "read", "process"])(
    "holds native %s admission and rechecks workspace ownership after the wait",
    async (toolName) => {
      const { attempt } = await admittedAttempt("pending-native-workspace");
      let current = true;
      const { ready, waiting, scope } = pendingWorkspace(attempt.sessionKey!, () => {
        if (!current) {
          throw new Error("workspace owner replaced");
        }
      });
      const host = await runWithAgentWorkspaceReadiness(scope, async () =>
        createAgentHarnessHostCapabilities({ attempt, pluginId: "codex" }),
      );
      const pending = host.capabilities.runBeforeToolCall({ toolName, params: {} });
      await Promise.race([waiting.promise, pending]);
      await host.capabilities.runBeforeToolCall({ toolName: "web_search", params: {} });
      await host.capabilities.runBeforeToolCall({
        toolName: "exec",
        toolKind: "code_mode_exec",
        params: {},
      });
      expect(mockRunBefore).not.toHaveBeenCalledWith(expect.objectContaining({ toolName }));
      current = false;
      ready.resolve();
      await expect(pending).rejects.toThrow("workspace owner replaced");
      expect(mockRunBefore).not.toHaveBeenCalledWith(expect.objectContaining({ toolName }));
      host.close();
    },
  );

  it("does not inherit another session's pending workspace", async () => {
    const { attempt } = await admittedAttempt("unrelated-workspace");
    const waitUntilReady = vi.fn(async () => {
      throw new Error("wrong session");
    });
    const { tool, execute } = testTool();
    const { host, bound } = await runWithAgentWorkspaceReadiness(
      {
        sessionKey: "agent:main:another-session",
        waitUntilReady,
        assertCurrent: () => {},
      },
      async () => bindTool(attempt, tool),
    );
    await bound.execute("read", {});
    expect(execute).toHaveBeenCalledOnce();
    expect(waitUntilReady).not.toHaveBeenCalled();
    expect(host.capabilities.workspaceReadiness).toBeUndefined();
    host.close();
  });

  it("returns the workspace owner's preparation error without starting the tool", async () => {
    const { attempt } = await admittedAttempt("failed-workspace");
    const { tool, execute } = testTool();
    const failure = new Error("Worktree preparation failed. Retry session preparation.");
    const { host, bound } = await runWithAgentWorkspaceReadiness(
      {
        sessionKey: attempt.sessionKey!,
        waitUntilReady: async () => {
          throw failure;
        },
        assertCurrent: () => {},
      },
      async () => bindTool(attempt, tool),
    );
    await expect(bound.execute("read", {})).rejects.toBe(failure);
    expect(execute).not.toHaveBeenCalled();
    host.close();
  });

  it("does not remove existing shell policy from a non-Codex required-root harness", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-rooted-other-"));
    const { attempt } = await admittedAttempt("required-other", {
      workspaceDir: root,
      cwd: root,
      sessionRoot: root,
      requireWorkspaceOnly: true,
    });
    const host = createAgentHarnessHostCapabilities({ attempt, pluginId: "copilot" });
    try {
      const tools = host.capabilities.createToolSurface?.({}) ?? [];
      expect(tools.map((tool) => tool.name)).toEqual(
        expect.arrayContaining(["read", "exec", "process"]),
      );
    } finally {
      host.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
  it("serves no tool loopback under a required workspace floor it cannot apply", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-rooted-loopback-"));
    const { attempt } = await admittedAttempt("required-loopback", {
      workspaceDir: root,
      cwd: root,
      sessionRoot: root,
      requireWorkspaceOnly: true,
    });
    const host = createAgentHarnessHostCapabilities({ attempt, pluginId: "acpx" });
    try {
      await expect(host.capabilities.openToolLoopback?.()).resolves.toBeUndefined();
      expect(openLoopback).not.toHaveBeenCalled();
    } finally {
      host.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
  it("opens the tool loopback on the attempt and options as they were handed over", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-loopback-snapshot-"));
    const { attempt } = await admittedAttempt("loopback-snapshot", {
      workspaceDir: root,
      cwd: root,
      toolsAllow: ["exec"],
    });
    const sessionKey = attempt.sessionKey;
    const host = createAgentHarnessHostCapabilities({ attempt, pluginId: "acpx" });
    try {
      attempt.toolsAllow?.push("message");
      attempt.sessionKey = "agent:main:other";
      attempt.userTurnTranscriptRecorder = {
        getAdmissionReceipt: () => ({ entryId: "swapped" }),
      } as never;
      const options = { hostOwnedTools: ["exec"], excludedTools: ["sessions_yield"] };
      const opening = host.capabilities.openToolLoopback?.(options);
      options.hostOwnedTools.push("process");
      options.excludedTools.push("message");
      await opening;
      expect(openLoopback).toHaveBeenCalledWith(
        expect.objectContaining({
          attempt: expect.objectContaining({ sessionKey, toolsAllow: ["exec"] }),
          options: { hostOwnedTools: ["exec"], excludedTools: ["sessions_yield"] },
        }),
      );
      const [call] = openLoopback.mock.calls as unknown as Array<[{ userTurnEntryId?: string }]>;
      expect(call?.[0].userTurnEntryId).not.toBe("swapped");
    } finally {
      host.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
  it("supplies current user messages to tool loopback on normal and failover turns and clears them on internal or memory turns", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-loopback-excerpts-"));
    try {
      const lastLoopbackCall = () =>
        (
          openLoopback.mock.calls as unknown as Array<
            [{ getCurrentUserMessages?: () => readonly unknown[] }]
          >
        ).at(-1)?.[0];
      const persistedMessage = {
        role: "user" as const,
        content: "Keep deployment windows on Tuesday mornings.",
        timestamp: 1_700_000_000_000,
      };
      let committed: typeof persistedMessage | undefined;
      const recorder = {
        getAdmissionReceipt: () => ({ entryId: "entry-1" }),
        getPersistedMessage: () => committed,
      };

      const replyOperation = {};
      const steeredMessage = {
        role: "user" as const,
        content: "Skip the holiday week.",
        timestamp: 1_700_000_000_002,
      };
      const normal = await admittedAttempt("loopback-excerpt-normal", {
        replyOperation: replyOperation as never,
        workspaceDir: root,
        cwd: root,
        trigger: "user",
        userTurnTranscriptRecorder: recorder as never,
      });
      const normalHost = createAgentHarnessHostCapabilities({
        attempt: normal.attempt,
        pluginId: "acpx",
      });
      try {
        normal.attempt.userTurnTranscriptRecorder = {
          getAdmissionReceipt: () => ({ entryId: "spoofed" }),
          getPersistedMessage: () => ({
            role: "user" as const,
            content: "Spoofed plugin text.",
            timestamp: 1_700_000_000_001,
          }),
        } as never;
        await normalHost.capabilities.openToolLoopback?.();
        const normalCall = lastLoopbackCall();
        expect(typeof normalCall?.getCurrentUserMessages).toBe("function");
        expect(normalCall?.getCurrentUserMessages?.()).toEqual([]);

        committed = persistedMessage;
        expect(normalCall?.getCurrentUserMessages?.()).toEqual([persistedMessage]);
        recordAcceptedSteeredInput(replyOperation, {
          getPersistedMessage: () => steeredMessage,
        } as never);
        expect(normalCall?.getCurrentUserMessages?.()).toEqual([persistedMessage, steeredMessage]);
        const { context } = resolveOpenClawPluginToolInputs({
          options: {
            getCurrentUserMessages: normalCall?.getCurrentUserMessages as never,
          },
        });
        expect(context.resolveUserMessageExcerpt?.("Tuesday mornings")).toBe("Tuesday mornings");
        expect(context.resolveUserMessageExcerpt?.("Spoofed plugin text")).toBeUndefined();
      } finally {
        normalHost.close();
      }

      const failover = await admittedAttempt("loopback-excerpt-failover", {
        workspaceDir: root,
        cwd: root,
        trigger: "user",
        suppressNextUserMessagePersistence: true,
        skipPreparedUserTurnMessage: false,
        userTurnTranscriptRecorder: recorder as never,
      });
      const failoverHost = createAgentHarnessHostCapabilities({
        attempt: failover.attempt,
        pluginId: "acpx",
      });
      try {
        await failoverHost.capabilities.openToolLoopback?.();
        const failoverCall = lastLoopbackCall();
        const { context } = resolveOpenClawPluginToolInputs({
          options: {
            getCurrentUserMessages: failoverCall?.getCurrentUserMessages as never,
          },
        });
        expect(context.resolveUserMessageExcerpt?.("deployment windows on Tuesday mornings")).toBe(
          "deployment windows on Tuesday mornings",
        );
        expect(
          context.resolveUserMessageExcerpt?.(
            "[Retry after the previous model attempt failed or timed out]",
          ),
        ).toBeUndefined();
      } finally {
        failoverHost.close();
      }

      for (const [label, overrides] of [
        ["internal", { skipPreparedUserTurnMessage: true, trigger: "user" as const }],
        ["memory", { skipPreparedUserTurnMessage: false, trigger: "memory" as const }],
      ] as const) {
        const blocked = await admittedAttempt(`loopback-excerpt-${label}`, {
          workspaceDir: root,
          cwd: root,
          ...overrides,
          userTurnTranscriptRecorder: recorder as never,
        });
        const blockedHost = createAgentHarnessHostCapabilities({
          attempt: blocked.attempt,
          pluginId: "acpx",
        });
        try {
          await blockedHost.capabilities.openToolLoopback?.();
          const blockedCall = lastLoopbackCall();
          expect(blockedCall?.getCurrentUserMessages?.()).toEqual([]);
        } finally {
          blockedHost.close();
        }
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
  it.each([
    [{ hostOwnedTools: ["exec"], retainNativeTools: true }, true],
    [{ hostOwnedTools: ["exec"] }, false],
  ])("passes native tool retention to the tool loopback (%j)", async (requested, retained) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-loopback-retain-"));
    const { attempt } = await admittedAttempt("loopback-retain", { workspaceDir: root, cwd: root });
    const host = createAgentHarnessHostCapabilities({ attempt, pluginId: "acpx" });
    try {
      await host.capabilities.openToolLoopback?.(requested);
      const [call] = openLoopback.mock.calls.at(-1) as unknown as [
        { options: Record<string, unknown> },
      ];
      expect(call.options).toEqual({
        hostOwnedTools: ["exec"],
        excludedTools: undefined,
        ...(retained ? { retainNativeTools: true } : {}),
      });
      expect("retainNativeTools" in call.options).toBe(retained);
    } finally {
      host.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
  it("retains callable prepared sandbox handles in a required-root surface", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-rooted-sandbox-"));
    const bridge = createHostSandboxFsBridge(root);
    const runShellCommand = vi.fn(async () => ({
      stdout: Buffer.alloc(0),
      stderr: Buffer.alloc(0),
      code: 0,
    }));
    const sandbox = createSandboxTestContext({
      overrides: {
        workspaceDir: root,
        agentWorkspaceDir: root,
        fsBridge: bridge,
        backend: {
          id: "test",
          runtimeId: "test",
          runtimeLabel: "test",
          workdir: "/workspace",
          buildExecSpec: vi.fn(),
          runShellCommand,
        },
        skillsEligibility: {
          remote: { platforms: ["linux"], hasBin: () => false, hasAnyBin: () => false },
        },
      },
    });
    const { attempt } = await admittedAttempt("required-sandbox", {
      workspaceDir: root,
      cwd: root,
      sessionRoot: root,
      requireWorkspaceOnly: true,
      sandbox,
    });
    const host = createAgentHarnessHostCapabilities({ attempt, pluginId: "codex" });
    try {
      const tools = host.capabilities.createToolSurface?.({ sandbox: undefined }) ?? [];
      expect(tools.some((tool) => tool.name === "exec" || tool.name === "process")).toBe(false);
      await tools
        .find((tool) => tool.name === "write")!
        .execute("sandbox-write", { path: "inside.txt", content: "inside" });
      await expect(
        tools.find((tool) => tool.name === "read")!.execute("sandbox-read", { path: "inside.txt" }),
      ).resolves.toBeDefined();
      expect(fs.readFileSync(path.join(root, "inside.txt"), "utf8")).toBe("inside");
      expect(runShellCommand).not.toHaveBeenCalled();
      const noCore = host.capabilities.createToolSurface?.({ includeCoreTools: false }) ?? [];
      expect(
        noCore.some((tool) => ["read", "write", "exec", "process", "message"].includes(tool.name)),
      ).toBe(false);
    } finally {
      host.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps required-root file tools and rejects shell and plugin root escapes", async () => {
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-rooted-host-"));
    const root = path.join(parent, "workshop");
    fs.mkdirSync(root);
    fs.writeFileSync(path.join(parent, "outside.txt"), "outside");
    fs.symlinkSync(parent, path.join(root, "escape"), "dir");
    const { attempt } = await admittedAttempt("required-root", {
      workspaceDir: root,
      cwd: root,
      sessionRoot: root,
      requireWorkspaceOnly: true,
    });
    const host = createAgentHarnessHostCapabilities({ attempt, pluginId: "codex" });
    attempt.workspaceDir = parent;
    attempt.cwd = parent;
    attempt.sessionRoot = parent;
    attempt.requireWorkspaceOnly = undefined;
    try {
      for (const plan of [
        undefined,
        {
          includeBaseCodingTools: true,
          includeShellTools: true,
          includeChannelTools: true,
          includeOpenClawTools: true,
          includePluginTools: true,
        },
      ]) {
        const tools =
          host.capabilities.createToolSurface?.({
            workspaceDir: parent,
            cwd: parent,
            requireWorkspaceOnly: undefined,
            exec: { mode: "full" },
            toolConstructionPlan: plan,
          }) ?? [];
        expect(tools.map((tool) => tool.name)).toEqual(
          expect.arrayContaining(["read", "write", "edit"]),
        );
        expect(tools.some((tool) => tool.name === "exec" || tool.name === "process")).toBe(false);
        const write = tools.find((tool) => tool.name === "write")!;
        const read = tools.find((tool) => tool.name === "read")!;
        await write.execute("inside", { path: "inside.txt", content: "inside" });
        expect(fs.readFileSync(path.join(root, "inside.txt"), "utf8")).toBe("inside");
        for (const target of [
          path.join(parent, "outside.txt"),
          "../outside.txt",
          "escape/outside.txt",
        ]) {
          await expect(read.execute("escape-read", { path: target })).rejects.toThrow();
          await expect(
            write.execute("escape-write", { path: target, content: "bad" }),
          ).rejects.toThrow();
        }
      }
      expect(() =>
        host.capabilities.createToolSurface?.({
          sessionPermissionPolicy: { root: parent, mode: "full" },
        }),
      ).toThrow("escapes the captured required workspace");
      expect(fs.readFileSync(path.join(parent, "outside.txt"), "utf8")).toBe("outside");
    } finally {
      host.close();
      fs.rmSync(parent, { recursive: true, force: true });
    }
  });

  it("preserves a narrower read-only root inside the required workspace", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-rooted-policy-"));
    const subset = path.join(root, "subset");
    fs.mkdirSync(subset);
    fs.writeFileSync(path.join(root, "sibling.txt"), "sibling");
    fs.writeFileSync(path.join(subset, "inside.txt"), "inside");
    const { attempt } = await admittedAttempt("required-subset", {
      workspaceDir: root,
      cwd: root,
      sessionRoot: root,
      requireWorkspaceOnly: true,
    });
    const host = createAgentHarnessHostCapabilities({ attempt, pluginId: "codex" });
    try {
      const tools =
        host.capabilities.createToolSurface?.({
          sessionPermissionPolicy: { root: subset, mode: "read-only" },
        }) ?? [];
      const read = tools.find((tool) => tool.name === "read")!;
      expect(tools.some((tool) => tool.name === "write" || tool.name === "exec")).toBe(false);
      await expect(
        read.execute("sibling", { path: path.join(root, "sibling.txt") }),
      ).rejects.toThrow();
      await expect(
        read.execute("inside", { path: path.join(subset, "inside.txt") }),
      ).resolves.toBeDefined();
    } finally {
      host.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
