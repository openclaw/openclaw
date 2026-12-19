import { setImmediate as flushDiagnosticEvents } from "node:timers/promises";
import type { NativeHookRelayRegistrationHandle } from "openclaw/plugin-sdk/agent-harness-runtime";
import { DEFAULT_PLUGIN_APPROVAL_TIMEOUT_MS } from "openclaw/plugin-sdk/approval-runtime";
import {
  onInternalDiagnosticEvent,
  resetDiagnosticEventsForTest,
  type DiagnosticEventPayload,
} from "openclaw/plugin-sdk/diagnostic-runtime";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  assertCodexNativeHookRelayAllowed,
  buildCodexNativeHookRelayConfig,
  buildCodexNativeHookRelayDisabledConfig,
  emitCodexNativePreToolUseFailureDiagnostic,
} from "./native-hook-relay.js";
import {
  buildCodexNativeToolNames,
  resolveCodexNativeModelInputTools,
} from "./native-model-input-tools.js";
import type { NativeModelSource } from "./native-subagent-monitor-types.js";
import { codexNativeSubagentMonitorRuntime } from "./native-subagent-monitor.js";
import {
  childTurnCompletedNotification,
  createClient,
  createRuntime,
  directSpawnItem,
  itemNotification,
  notifyChildStarted,
  successfulSendInputOutput,
  turnStartedNotification,
  threadRead,
  CodexNativeSubagentMonitor,
  createNativeModelSourceFixture as modelSource,
  requireNativeModelSourceCapture as requireCapture,
} from "./native-subagent-monitor.test-support.js";
import { isJsonObject } from "./protocol.js";

const nativeToolNames = buildCodexNativeToolNames();

afterEach(() => resetDiagnosticEventsForTest());

function expectedCommandHook(event: string, timeout = 10, commandTimeout = 9_000) {
  return [
    {
      hooks: [
        {
          type: "command",
          command: `openclaw hooks relay --provider codex --relay-id relay-1 --generation generation-1 --event ${event} --timeout ${commandTimeout}`,
          timeout,
          async: false,
          statusMessage: "OpenClaw native hook relay",
        },
      ],
    },
  ];
}

function expectedHookState(enabled: string[], disabled: string[] = []) {
  return Object.fromEntries(
    [...enabled, ...disabled].flatMap((event) =>
      ["/<session-flags>/config.toml", "<session-flags>/config.toml"].map((source) => [
        `${source}:${event}:0:0`,
        enabled.includes(event)
          ? { enabled: true, trusted_hash: expect.stringMatching(/^sha256:[a-f0-9]{64}$/) }
          : { enabled: false },
      ]),
    ),
  );
}

describe("Codex native hook relay managed policy", () => {
  it.each([
    ["idle", false, true, false],
    ["notLoaded", false, false, false],
    ["notLoaded", true, true, false],
    ["notLoaded", false, true, true],
  ] as const)(
    "qualifies the actual warm/cold provider before native input (%s, projected=%s, accepted=%s, System=%s)",
    async (status, projected, accepted, system) => {
      const client = createClient();
      const monitor = new CodexNativeSubagentMonitor(client.client, createRuntime());
      const oldConfiguration = {
        assertCurrent: () => {},
        hasProvider: (provider: string) => provider === "provider-q",
      };
      const newConfiguration = {
        assertCurrent: () => {},
        hasProvider: (provider: string) =>
          provider === "provider-p" || (projected && provider === "provider-q"),
      };
      const original = await monitor.registerParent({
        parentThreadId: "parent-thread",
        modelSource: modelSource(["model-a"]),
        configurationQualification: oldConfiguration,
      });
      original.bindTurn("parent-a");
      await notifyChildStarted(client);
      await client.notify(
        itemNotification(directSpawnItem("v2", "parent-thread", "child-thread"), "parent-a"),
      );
      await client.notify(turnStartedNotification("child-a"));
      await client.notify(
        childTurnCompletedNotification({
          turnId: "child-a",
          status: "completed",
          items: [{ type: "agentMessage", id: "a-final", text: "A finished" }],
        }),
      );
      const target = threadRead({ threadStatus: status });
      target.thread.modelProvider = "provider-q";
      client.setThreadRead("child-thread", target);
      const next = await monitor.registerParent({
        parentThreadId: "parent-thread",
        modelSource: system ? undefined : modelSource(["model-b"]),
        configurationQualification: newConfiguration,
      });
      next.bindTurn("parent-b");
      const nativeWrite = vi.fn();
      const admission = monitor
        .prepareModelInput({
          threadId: "parent-thread",
          turnId: "parent-b",
          itemId: "cold-followup",
          target: "child-thread",
          readQualification: () => newConfiguration,
          assertCurrent: () => {},
        })
        .then(nativeWrite);
      try {
        if (accepted) {
          await admission;
          expect(nativeWrite).toHaveBeenCalledOnce();
        } else {
          await expect(admission).rejects.toThrow("does not admit this model");
          expect(nativeWrite).not.toHaveBeenCalled();
        }
        expect(monitor.resolveModelThreadId("child-a")).toBeUndefined();
      } finally {
        await original.unregister();
        await next.unregister();
        await monitor.dispose();
      }
    },
  );

  it.each(["routing replacement", "native load", "unadmitted active"] as const)(
    "refuses an unqualified receiver read after %s",
    async (change) => {
      const client = createClient();
      const monitor = new CodexNativeSubagentMonitor(client.client, createRuntime());
      const qualification = { assertCurrent: () => {}, hasProvider: () => true };
      let targetQualification: typeof qualification | undefined;
      const source = modelSource(["model-b"]);
      const parent = await monitor.registerParent({
        parentThreadId: "parent-thread",
        modelSource:
          change === "unadmitted active"
            ? {
                ...source,
                modelPolicyRequired: false,
                bindModelExecution: () => ({
                  signal: new AbortController().signal,
                  assertCurrent: source.assertCurrent,
                  release: () => {},
                }),
              }
            : source,
        configurationQualification: qualification,
      });
      parent.bindTurn("parent-b");
      const threadId = "00000000-0000-4000-8000-000000000042";
      await notifyChildStarted(client, "parent-thread", threadId);
      const entered = createDeferred<void>();
      const returned = createDeferred<ReturnType<typeof threadRead>>();
      client.setThreadReadFactory(threadId, () => {
        entered.resolve();
        return returned.promise;
      });
      const nativeWrite = vi.fn();
      let loadNotification: Promise<void> | undefined;
      const pending = monitor
        .prepareModelInput({
          threadId: "parent-thread",
          turnId: "parent-b",
          itemId: "restore",
          target: threadId,
          readQualification: () => targetQualification,
          assertCurrent: () => {},
        })
        .then(nativeWrite);
      try {
        await Promise.race([
          entered.promise,
          pending.then(() => {
            throw new Error("Input admission finished before target read");
          }),
        ]);
        if (change === "routing replacement") {
          targetQualification = { assertCurrent: () => {}, hasProvider: () => false };
        } else if (change === "native load") {
          loadNotification = client.notify({
            method: "thread/status/changed",
            params: { threadId, status: { type: "idle" } },
          });
        }
        const stale = threadRead({
          childThreadId: threadId,
          threadStatus: change === "unadmitted active" ? "active" : "notLoaded",
        });
        stale.thread.modelProvider = "unqualified-provider";
        returned.resolve(stale);
        await expect(pending).rejects.toThrow(
          change === "unadmitted active"
            ? "receiver's exact admitted execution"
            : "receiver changed during input preparation",
        );
        expect(nativeWrite).not.toHaveBeenCalled();
      } finally {
        await loadNotification;
        await monitor.dispose();
        await parent.unregister();
      }
    },
  );

  it("waits for the exact issued root binding and distinguishes unknown from explicit System", async () => {
    const client = createClient();
    const foreign = createClient();
    const source = modelSource(["model-a"]);
    const parent = await codexNativeSubagentMonitorRuntime.register({
      client: client.client,
      parentThreadId: "parent-thread",
      modelSource: source,
    });
    const request = { client: client.client, threadId: "parent-thread", turnId: "turn-a" };
    const pending = codexNativeSubagentMonitorRuntime.captureModelSource(request);
    let settled = false;
    void pending.then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    const mapping = {
      nativeModel: { provider: "test-provider", model: "wire-a" },
      authorizedModel: { provider: "test-provider", model: "model-a" },
    };
    parent.bindTurn("turn-a", mapping);
    parent.bindTurn("turn-a");
    expect(
      codexNativeSubagentMonitorRuntime.resolveModelThreadId({
        client: client.client,
        turnId: "turn-a",
      }),
    ).toBe("parent-thread");
    expect(
      codexNativeSubagentMonitorRuntime.resolveModelThreadId({
        client: foreign.client,
        turnId: "turn-a",
      }),
    ).toBeUndefined();
    const ambiguous = await codexNativeSubagentMonitorRuntime.register({
      client: client.client,
      parentThreadId: "other-root-with-unknown-source",
    });
    ambiguous.bindTurn("turn-a");
    expect(
      codexNativeSubagentMonitorRuntime.resolveModelThreadId({
        client: client.client,
        turnId: "turn-a",
      }),
    ).toBeUndefined();
    await ambiguous.unregister();
    const captured = requireCapture(await pending);
    expect(captured.modelMapping).toEqual(mapping);
    expect(
      captured.source?.bindModelExecution?.({ provider: "test-provider", model: "model-a" }),
    ).toBeDefined();
    captured.recordNativeReviewRequirement(true);
    const pendingReview = requireCapture(
      await codexNativeSubagentMonitorRuntime.captureModelSource(request),
    );
    await client.notify({
      method: "turn/completed",
      params: {
        threadId: "parent-thread",
        turn: { id: "turn-a", status: "completed", items: [] },
      },
    });
    expect(await codexNativeSubagentMonitorRuntime.captureModelSource(request)).toBeUndefined();
    expect(
      codexNativeSubagentMonitorRuntime.resolveModelThreadId({
        client: client.client,
        turnId: "turn-a",
      }),
    ).toBeUndefined();
    expect(pendingReview.nativeReviewRequired).toBe(true);
    expect(() => pendingReview.assertCurrent()).not.toThrow();
    pendingReview.release();
    await parent.unregister();
    expect(() => captured.assertCurrent()).not.toThrow();
    expect(source.release).not.toHaveBeenCalled();
    expect(
      await codexNativeSubagentMonitorRuntime.captureModelSource({
        ...request,
        client: foreign.client,
      }),
    ).toBeUndefined();
    captured.release();
    expect(source.release).toHaveBeenCalledOnce();
    expect(() => captured.assertCurrent()).toThrow("released");

    const monitor = new CodexNativeSubagentMonitor(client.client, createRuntime());
    const unknown = await monitor.registerParent({ parentThreadId: "unknown" });
    unknown.bindTurn("unknown-turn");
    expect(
      await monitor.captureModelSource({ threadId: "unknown", turnId: "unknown-turn" }),
    ).toBeUndefined();
    const system = await monitor.registerParent({
      parentThreadId: "system",
      modelSource: undefined,
    });
    system.bindTurn("system-turn");
    const systemCapture = requireCapture(
      await monitor.captureModelSource({ threadId: "system", turnId: "system-turn" }),
    );
    expect(systemCapture.source).toBeUndefined();
    systemCapture.release();
    await system.unregister();
    const aborted = new AbortController();
    const waiting = await monitor.registerParent({
      parentThreadId: "waiting",
      modelSource: undefined,
    });
    const abortedCapture = monitor.captureModelSource({
      threadId: "waiting",
      turnId: "never-bound",
      signal: aborted.signal,
    });
    aborted.abort(new Error("capture stopped"));
    await expect(abortedCapture).rejects.toThrow("capture stopped");
    await client.notify({
      method: "turn/completed",
      params: {
        threadId: "waiting",
        turn: { id: "completed-before-binding", status: "completed" },
      },
    });
    waiting.bindTurn("completed-before-binding");
    expect(
      await monitor.captureModelSource({
        threadId: "waiting",
        turnId: "completed-before-binding",
      }),
    ).toBeUndefined();
    waiting.bindTurn("next-turn");
    const nextTurn = requireCapture(
      await monitor.captureModelSource({
        threadId: "waiting",
        turnId: "next-turn",
      }),
    );
    nextTurn.release();
    await waiting.unregister();
    await unknown.unregister();
    await monitor.dispose();
  });

  it.each(["receipt first", "notification first", "active predecessor"] as const)(
    "retains only the exact V1 Started model grant after foreground closure (%s)",
    async (order) => {
      const client = createClient();
      const qualification = {
        assertCurrent: () => {},
        hasProvider: (provider: string) => provider === "test-provider",
      };
      const target = threadRead({
        turnId: "child-a",
        threadStatus: order === "active predecessor" ? "active" : "idle",
        status: order === "active predecessor" ? "inProgress" : "completed",
      });
      target.thread.modelProvider = "test-provider";
      client.setThreadRead("child-thread", target);
      const bindModelExecution: NonNullable<NativeModelSource["bindModelExecution"]> = (model) => {
        if (
          model?.provider !== "test-provider" ||
          !["catalog-a", "catalog-b"].includes(model.model)
        ) {
          throw new Error("Test source cannot use this model");
        }
        return { signal: new AbortController().signal, assertCurrent: () => {}, release: () => {} };
      };
      const a = {
        sourceIdentity: {},
        modelPolicyRequired: true,
        bindModelExecution,
        assertCurrent: vi.fn(),
        release: vi.fn(),
      };
      const b = {
        ...a,
        sourceIdentity: order === "active predecessor" ? a.sourceIdentity : {},
        release: vi.fn(),
      };
      const mappingA = {
        nativeModel: { provider: "test-provider", model: "wire-a" },
        authorizedModel: { provider: "test-provider", model: "catalog-a" },
      };
      const mappingB = {
        nativeModel: { provider: "test-provider", model: "wire-b" },
        authorizedModel: { provider: "test-provider", model: "catalog-b" },
      };
      const monitor = new codexNativeSubagentMonitorRuntime.Monitor(client.client, createRuntime());
      const first = await monitor.registerParent({
        parentThreadId: "parent-thread",
        modelSource: a,
        configurationQualification: qualification,
      });
      first.bindTurn("parent-a", mappingA);
      await notifyChildStarted(client);
      await client.notify(
        itemNotification(directSpawnItem("v1", "parent-thread", "child-thread"), "parent-a"),
      );
      await client.notify(turnStartedNotification("child-a"));
      const original = await monitor.captureModelSource({
        threadId: "child-thread",
        turnId: "child-a",
        parentThreadId: "parent-thread",
        parentTurnId: "parent-a",
        rootTurnId: "parent-a",
      });
      if (!original) {
        throw new Error("Missing original child model source");
      }
      const completeOriginal = () =>
        client.notify(
          childTurnCompletedNotification({
            turnId: "child-a",
            status: "completed",
            items: [{ type: "agentMessage", id: "a-final", text: "A finished" }],
          }),
        );
      if (order !== "active predecessor") {
        await completeOriginal();
      }
      const second = await monitor.registerParent({
        parentThreadId: "parent-thread",
        modelSource: b,
        configurationQualification: qualification,
      });
      second.bindTurn("parent-b", mappingB);
      await monitor.prepareModelInput({
        threadId: "parent-thread",
        turnId: "parent-b",
        itemId: "start-b",
        target: "child-thread",
        readQualification: () => qualification,
        assertCurrent: () => {},
      });
      const controller = new AbortController();
      const request = {
        threadId: "child-thread",
        turnId: "child-b",
        parentThreadId: "parent-thread",
        parentTurnId: "parent-b",
        rootTurnId: "parent-b",
        signal: controller.signal,
      };
      let capture: Awaited<ReturnType<typeof monitor.captureModelSource>>;
      try {
        if (order === "notification first") {
          await client.notify(turnStartedNotification("child-b"));
        }
        const pending = monitor.captureModelSource(request);
        void pending.catch(() => {});
        await client.notify(
          successfulSendInputOutput({
            turnId: "parent-b",
            callId: "start-b",
            submissionId: "child-b",
          }),
        );
        await first.unregister();
        await second.unregister();
        capture = await pending;
        if (!capture) {
          throw new Error("The exact accepted V1 model source was dropped");
        }
        expect(capture.source).toBe(b);
        expect(capture.modelMapping).toEqual(mappingB);
        expect(monitor.resolveModelThreadId("child-b")).toBe("child-thread");
        const imageCapture = await monitor.captureModelSource({
          threadId: "child-thread",
          turnId: "child-b",
        });
        expect(imageCapture?.source).toBe(b);
        imageCapture?.release();
        expect(original.modelMapping).toEqual(mappingA);
        expect(original.assertCurrent).not.toThrow();
        expect(b.release).not.toHaveBeenCalled();
        if (order === "receipt first") {
          const pendingTarget = threadRead({
            turnId: "child-b",
            threadStatus: "active",
            status: "inProgress",
          });
          pendingTarget.thread.modelProvider = "test-provider";
          client.setThreadRead("child-thread", pendingTarget);
          const foreign = await monitor.registerParent({
            parentThreadId: "parent-thread",
            modelSource: { ...b, sourceIdentity: {}, release: vi.fn() },
            configurationQualification: qualification,
          });
          foreign.bindTurn("foreign-turn");
          await expect(
            monitor.prepareModelInput({
              threadId: "parent-thread",
              turnId: "foreign-turn",
              itemId: "steer-pending-model",
              target: "child-thread",
              readQualification: () => qualification,
              assertCurrent: () => {},
            }),
          ).rejects.toThrow("same admitted model source");
          await foreign.unregister();
        }
        if (order === "active predecessor") {
          await completeOriginal();
        }
        if (order !== "notification first") {
          await client.notify(turnStartedNotification("child-b"));
        }
        expect(
          await monitor.captureModelSource({ ...request, turnId: "unrelated-turn" }),
        ).toBeUndefined();
        expect(capture.assertCurrent).not.toThrow();
      } finally {
        controller.abort();
        capture?.release();
        original.release();
        await first.unregister();
        await second.unregister();
        await monitor.dispose();
      }
      expect(b.release).toHaveBeenCalledOnce();
    },
  );

  it.each([
    { name: "absent requirements", response: { requirements: null } },
    { name: "ordinary hooks", response: { requirements: { allowManagedHooksOnly: false } } },
  ])("rechecks managed policy after accepting $name", async ({ response }) => {
    const request = vi
      .fn()
      .mockResolvedValueOnce(response)
      .mockResolvedValueOnce({ requirements: { allowManagedHooksOnly: true } });
    const client = { request };

    await assertCodexNativeHookRelayAllowed(client as never);
    await expect(assertCodexNativeHookRelayAllowed(client as never)).rejects.toThrow(
      /managed-only hooks.*OpenClaw native hook relay/i,
    );

    expect(request).toHaveBeenCalledTimes(2);
    expect(request).toHaveBeenCalledWith("configRequirements/read", undefined, {
      signal: undefined,
    });
  });

  it.each([
    { name: "missing response", response: {} },
    { name: "invalid requirements", response: { requirements: [] } },
    { name: "invalid managed hook flag", response: { requirements: { allowManagedHooksOnly: 1 } } },
  ])("fails closed on $name and allows a corrected retry", async ({ response }) => {
    const request = vi
      .fn()
      .mockResolvedValueOnce(response)
      .mockResolvedValueOnce({ requirements: null });
    const client = { request };

    await expect(assertCodexNativeHookRelayAllowed(client as never)).rejects.toThrow(/invalid/i);
    await expect(assertCodexNativeHookRelayAllowed(client as never)).resolves.toBeUndefined();

    expect(request).toHaveBeenCalledTimes(2);
  });
});

describe("Codex native hook relay config", () => {
  it("builds deterministic Codex config overrides with command hooks", () => {
    const config = buildCodexNativeHookRelayConfig({
      relay: createRelay(),
      nativeToolNames,
      hookTimeoutSec: 7,
    });

    expect(config).toEqual({
      "features.hooks": true,
      "hooks.PreToolUse": expectedCommandHook("pre_tool_use", 7, 6000),
      "hooks.PostToolUse": expectedCommandHook("post_tool_use", 7, 6000),
      "hooks.PermissionRequest": expectedCommandHook("permission_request", 7, 6000),
      "hooks.Stop": expectedCommandHook("before_agent_finalize", 7, 6000),
      "hooks.state": expectedHookState([
        "pre_tool_use",
        "post_tool_use",
        "permission_request",
        "stop",
      ]),
    });
    expect(JSON.stringify(config)).not.toContain("timeoutSec");
    expect(JSON.stringify(config)).not.toContain('"matcher":null');
    expect(config).not.toHaveProperty("hooks.SessionStart");
    expect(config).not.toHaveProperty("hooks.UserPromptSubmit");
  });

  it("keeps the permission command alive for review without extending other hooks", () => {
    const config = buildCodexNativeHookRelayConfig({ relay: createRelay(), nativeToolNames });
    const groups = config["hooks.PermissionRequest"];
    const group = Array.isArray(groups) ? groups[0] : undefined;
    const hook = isJsonObject(group) && Array.isArray(group.hooks) ? group.hooks[0] : undefined;
    if (
      !isJsonObject(hook) ||
      typeof hook.command !== "string" ||
      typeof hook.timeout !== "number"
    ) {
      throw new Error("Expected a permission hook with a command and timeout");
    }
    const commandMs = Number(/--timeout (\d+)/.exec(hook.command)?.[1]);
    expect(commandMs).toBeGreaterThan(DEFAULT_PLUGIN_APPROVAL_TIMEOUT_MS);
    expect(commandMs).toBeLessThan(hook.timeout * 1_000);
    expect(config["hooks.PreToolUse"]).toEqual(expectedCommandHook("pre_tool_use"));
    expect(config["hooks.PostToolUse"]).toEqual(expectedCommandHook("post_tool_use"));
    expect(config["hooks.Stop"]).toEqual(expectedCommandHook("before_agent_finalize"));
  });

  it("clears selected PreToolUse when the relay has no local work", () => {
    const config = buildCodexNativeHookRelayConfig({
      relay: createRelay({ inactiveEvents: ["pre_tool_use"] }),
      nativeToolNames,
      events: ["pre_tool_use"],
    });

    expect(config).toEqual({
      "features.hooks": true,
      "hooks.PreToolUse": [],
      "hooks.state": {},
    });
  });

  it("clears omitted hook events when requested", () => {
    expect(
      buildCodexNativeHookRelayConfig({
        relay: createRelay(),
        nativeToolNames,
        events: ["permission_request"],
        clearOmittedEvents: true,
      }),
    ).toEqual({
      "features.hooks": true,
      "hooks.PreToolUse": [],
      "hooks.PostToolUse": [],
      "hooks.PermissionRequest": expectedCommandHook("permission_request", 131, 130_000),
      "hooks.Stop": [],
      "hooks.state": expectedHookState(
        ["permission_request"],
        ["pre_tool_use", "post_tool_use", "stop"],
      ),
    });
  });

  it("omits matchers so Codex MCP tool names reach the relay with a stable trust hash", () => {
    const config = buildCodexNativeHookRelayConfig({
      relay: createRelay(),
      nativeToolNames,
      events: ["pre_tool_use", "post_tool_use"],
    });

    expect((config["hooks.PreToolUse"] as Array<{ matcher?: unknown }>)[0]).not.toHaveProperty(
      "matcher",
    );
    expect((config["hooks.PostToolUse"] as Array<{ matcher?: unknown }>)[0]).not.toHaveProperty(
      "matcher",
    );
    const hookState = config["hooks.state"] as Record<
      string,
      { enabled: boolean; trusted_hash: string }
    >;
    expect(hookState["/<session-flags>/config.toml:pre_tool_use:0:0"]?.trusted_hash).toBe(
      "sha256:00eef2fb113075f6aa238484c41e5eac82830c98c6379611019592ad93d2e56b",
    );
    expect(hookState["/<session-flags>/config.toml:post_tool_use:0:0"]?.trusted_hash).toBe(
      "sha256:64b626a7cee798d42404b892982925feda7b335a9cd0ed62be905ab2e2766c1f",
    );
  });

  it("builds Codex matchers by inverting the native tool name table", () => {
    const config = buildCodexNativeHookRelayConfig({
      relay: createRelay({
        matchers: {
          pre_tool_use: ["exec"],
          post_tool_use: ["apply_patch", "spawn_agent"],
        },
      }),
      nativeToolNames,
      events: ["pre_tool_use", "post_tool_use"],
    });

    expect(config["hooks.PreToolUse"]).toEqual([
      expect.objectContaining({ matcher: "(?i)^(?:Bash|exec)$" }),
    ]);
    expect(config["hooks.PostToolUse"]).toEqual([
      expect.objectContaining({
        matcher: "(?i)^(?:apply_patch|collaborationspawn_agent|spawn_agent)$",
      }),
    ]);
    expect(JSON.stringify(config)).not.toContain("web_search");
  });

  it("selects spawn_agent under a custom Codex V2 tool namespace", () => {
    const config = buildCodexNativeHookRelayConfig({
      relay: createRelay({ matchers: { pre_tool_use: ["spawn_agent"] } }),
      nativeToolNames: buildCodexNativeToolNames(
        resolveCodexNativeModelInputTools({
          features: { multi_agent_v2: { tool_namespace: "agents" } },
        }),
      ),
      events: ["pre_tool_use"],
    });

    expect(config["hooks.PreToolUse"]).toEqual([
      expect.objectContaining({ matcher: "(?i)^(?:agentsspawn_agent|spawn_agent)$" }),
    ]);
  });

  it("matches custom Codex tool names case-insensitively without widening the scope", () => {
    const config = buildCodexNativeHookRelayConfig({
      relay: createRelay({ matchers: { pre_tool_use: ["deploy"] } }),
      nativeToolNames,
      events: ["pre_tool_use"],
    });

    expect(config["hooks.PreToolUse"]).toEqual([
      expect.objectContaining({ matcher: "(?i)^(?:deploy)$" }),
    ]);
  });

  it("selects workspace operations without delaying independent native tools", () => {
    const config = buildCodexNativeHookRelayConfig({
      relay: createRelay({
        matchers: {
          pre_tool_use: [
            "exec",
            "process",
            "read",
            "write",
            "edit",
            "ls",
            "grep",
            "find",
            "apply_patch",
          ],
        },
      }),
      nativeToolNames,
      events: ["pre_tool_use"],
      hookTimeoutSec: 120,
    });
    const entries = config["hooks.PreToolUse"];
    const hook = Array.isArray(entries) ? entries[0] : undefined;
    if (!isJsonObject(hook) || typeof hook.matcher !== "string" || !Array.isArray(hook.hooks)) {
      throw new Error("Expected a native pre-tool hook matcher and commands");
    }
    const { matcher, hooks } = hook;
    const matches = new RegExp(matcher.replace("(?i)", ""), "iu");
    for (const name of ["Bash", "exec", "write_stdin", "process", "read", "apply_patch"]) {
      expect(matches.test(name), name).toBe(true);
    }
    for (const name of ["web_search", "web_fetch", "request_user_input"]) {
      expect(matches.test(name), name).toBe(false);
    }
    expect(hooks[0]).toMatchObject({ timeout: 120 });
  });

  it("rejects an empty canonical matcher scope instead of widening to match-all", () => {
    expect(() =>
      buildCodexNativeHookRelayConfig({
        relay: createRelay({ matchers: { pre_tool_use: [] } }),
        nativeToolNames,
        events: ["pre_tool_use"],
      }),
    ).toThrow("Codex native hook matcher requires at least one tool name");
  });

  it("builds deterministic clearing config when the relay is disabled", () => {
    expect(buildCodexNativeHookRelayDisabledConfig()).toEqual({
      "features.hooks": false,
      "hooks.PreToolUse": [],
      "hooks.PostToolUse": [],
      "hooks.PermissionRequest": [],
      "hooks.Stop": [],
    });
  });

  it.each([
    { reason: "turn_terminal_idle_timeout", terminalReason: "timed_out" },
    { reason: "client_closed", terminalReason: "failed" },
  ] as const)(
    "projects native pre-tool failure reason $reason without a Codex item",
    async ({ reason, terminalReason }) => {
      const controller = new AbortController();
      controller.abort(reason);
      const events: DiagnosticEventPayload[] = [];
      const unsubscribe = onInternalDiagnosticEvent((event) => events.push(event));
      try {
        emitCodexNativePreToolUseFailureDiagnostic({
          agentId: "main",
          sessionId: "session-1",
          sessionKey: "agent:main:session-1",
          runId: "run-1",
          signal: controller.signal,
          failure: {
            toolName: "exec",
            toolCallId: "native-no-item",
            disposition: "cancelled",
            durationMs: 5,
          },
        });
        await flushDiagnosticEvents();
      } finally {
        unsubscribe();
      }

      expect(events).toContainEqual(
        expect.objectContaining({
          type: "tool.execution.error",
          agentId: "main",
          sessionId: "session-1",
          sessionKey: "agent:main:session-1",
          runId: "run-1",
          toolName: "exec",
          toolCallId: "native-no-item",
          durationMs: 5,
          errorCategory: "before_tool_call",
          terminalReason,
        }),
      );
    },
  );
});

function createRelay(options?: {
  inactiveEvents?: readonly NativeHookRelayRegistrationHandle["allowedEvents"][number][];
  matchers?: Partial<
    Record<
      NativeHookRelayRegistrationHandle["allowedEvents"][number],
      readonly string[] | undefined
    >
  >;
}): NativeHookRelayRegistrationHandle {
  const inactiveEvents = new Set(options?.inactiveEvents ?? []);
  return {
    relayId: "relay-1",
    provider: "codex",
    generation: "generation-1",
    sessionId: "session-1",
    sessionKey: "agent:main:session-1",
    runId: "run-1",
    allowedEvents: ["pre_tool_use", "post_tool_use", "permission_request", "before_agent_finalize"],
    expiresAtMs: Date.now() + 1000,
    shouldRelayEvent: (event) => !inactiveEvents.has(event),
    toolMatcherForEvent: (event) => options?.matchers?.[event],
    commandForEvent: (event, commandOptions) =>
      `openclaw hooks relay --provider codex --relay-id relay-1 --generation generation-1 --event ${event}${
        event === "pre_tool_use" && inactiveEvents.has(event)
          ? " --pre-tool-use-unavailable noop"
          : ""
      }${commandOptions?.timeoutMs ? ` --timeout ${commandOptions.timeoutMs}` : ""}`,
    renew: () => undefined,
    unregister: () => undefined,
  };
}
