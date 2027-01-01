import { afterEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import * as globals from "../globals.js";
import { resolveStorePath, upsertSessionEntry } from "../plugin-sdk/session-store-runtime.js";
import { createChannelTestPluginBase, createTestRegistry } from "../test-utils/channel-plugins.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { expectCollected } from "../test-utils/retention.js";
const getCurrentPluginConversationBinding = vi.hoisted(() => vi.fn(async () => null));
vi.mock("./conversation-binding.js", () => ({
  getCurrentPluginConversationBinding,
  requestPluginConversationBinding: vi.fn(),
  detachPluginConversationBinding: vi.fn(),
}));

import { getPluginCommandExecutionCount } from "./command-execution-lock.js";
import { registerPluginCommandInRegistry } from "./command-registration.js";
import { createPluginRecord } from "./loader-records.js";
import {
  createPluginCommandRuntime,
  executePluginCommandDispatch,
  isActiveRunSafePluginCommand,
  matchPluginCommandInvocation,
  type PluginCommandDispatch,
  type PluginCommandNativeCandidate,
  type PluginCommandRuntime,
} from "./plugin-command-runtime.js";
import type { OpenClawPluginCommandDefinition } from "./plugin-command.types.js";
import { PluginInstance } from "./plugin-instance.js";
import { createEmptyPluginRegistry } from "./registry-empty.js";
import {
  bindPluginRegistryGatewayOwner,
  getPluginRegistryGatewayOwner,
  markPluginRegistryRetired,
} from "./registry-lifecycle.js";
import {
  clearActivePluginRegistry,
  createPluginRegistryOwner,
  resetPluginRuntimeStateForTest,
  setActivePluginRegistry,
} from "./runtime.js";
import { withPluginRuntimeRegistryScope } from "./runtime/gateway-request-scope.js";

const executionContext = {
  senderId: "user-1",
  channel: "telegram",
  isAuthorizedSender: true,
  commandBody: "/demo",
  config: {},
} as const;

function registerCommand(
  registry: ReturnType<typeof createEmptyPluginRegistry>,
  params: {
    pluginId?: string;
    name?: string;
    channels?: string[];
    nativeNames?: Record<string, string>;
    acceptsArgs?: boolean;
    activeRunSafe?: OpenClawPluginCommandDefinition["activeRunSafe"];
    handler?: (args?: string) => Promise<{ text: string }>;
  },
) {
  const pluginId = params.pluginId ?? "demo";
  const result = registerPluginCommandInRegistry(registry, pluginId, {
    name: params.name ?? pluginId,
    description: `${pluginId} command`,
    channels: params.channels,
    nativeNames: params.nativeNames,
    acceptsArgs: params.acceptsArgs,
    activeRunSafe: params.activeRunSafe,
    handler: async (ctx) => (params.handler ? await params.handler(ctx.args) : { text: "ok" }),
  });
  expect(result).toEqual({ ok: true });
}

function activeDispatch(registry: ReturnType<typeof createEmptyPluginRegistry>) {
  setActivePluginRegistry(registry);
  return requirePluginDispatch(createPluginCommandRuntime().listNativeCandidates("telegram")[0]!);
}

function createCleanupRegistry(pluginId: string) {
  const registry = createEmptyPluginRegistry();
  const record = createPluginRecord({
    id: pluginId,
    source: `/plugins/${pluginId}/index.js`,
    origin: "config",
    enabled: true,
    configSchema: true,
  });
  record.status = "loaded";
  registry.plugins.push(record);
  const cleanup = vi.fn<() => void | Promise<void>>();
  new PluginInstance(pluginId, { record, registry }).lifecycle.onDispose(cleanup);
  return { registry, cleanup };
}

function requirePluginDispatch(candidate: PluginCommandNativeCandidate, args?: string) {
  const dispatch = candidate.prepareDispatch(args);
  expect(dispatch.kind).toBe("plugin");
  if (dispatch.kind !== "plugin") {
    throw new Error("expected plugin command dispatch");
  }
  return dispatch;
}

const match = (runtime: PluginCommandRuntime, body: string, channel = "telegram") =>
  matchPluginCommandInvocation(runtime, body, { channel });

afterEach(() => {
  getCurrentPluginConversationBinding.mockClear();
  resetPluginRuntimeStateForTest();
});

describe("plugin command runtime", () => {
  it.each(["telegram", "discord"])(
    "lets an authorized native %s owner operate on the idle chat",
    async (channel) => {
      await withOpenClawTestState({ label: "plugin-command-idle" }, async () => {
        const { registry } = createCleanupRegistry("demo");
        const run = vi.fn(async (assertCurrent: () => void) => {
          assertCurrent();
          return "owner admitted";
        });
        expect(
          registerPluginCommandInRegistry(registry, "demo", {
            name: "demo",
            description: "Operate on the current chat",
            requireAuth: true,
            requiredScopes: ["operator.admin"],
            handler: async ({ runtimeContext }) => {
              const text = await runtimeContext?.withIdleSession?.(run);
              return { text: text ?? "no session authority" };
            },
          }),
        ).toEqual({ ok: true });
        setActivePluginRegistry(registry);
        const dispatch = requirePluginDispatch(
          createPluginCommandRuntime().listNativeCandidates(channel)[0]!,
        );
        const context = {
          ...executionContext,
          channel,
          agentId: "main",
          sessionKey: "agent:main:direct:demo",
          sessionId: "physical-chat",
        };
        await upsertSessionEntry({
          agentId: context.agentId,
          sessionKey: context.sessionKey,
          storePath: resolveStorePath(undefined, { agentId: context.agentId }),
          entry: { sessionId: context.sessionId, updatedAt: 1 },
        });
        await expect(dispatch.execute({ ...context, senderIsOwner: true })).resolves.toEqual({
          text: "owner admitted",
        });
        await expect(dispatch.execute({ ...context, senderIsOwner: false })).resolves.toMatchObject(
          {
            text: expect.stringContaining("operator.admin"),
          },
        );
        await expect(
          dispatch.execute({ ...context, senderIsOwner: true, sessionId: "different-chat" }),
        ).resolves.toMatchObject({ text: expect.stringContaining("Command failed") });
        expect(run).toHaveBeenCalledOnce();
      });
    },
  );

  it("keeps unrelated subcommands ordered when an active-run policy selects one control", () => {
    const registry = createEmptyPluginRegistry();
    registerCommand(registry, {
      acceptsArgs: true,
      activeRunSafe: (args) => /^permissions(?:\s|$)/iu.test(args.trim()),
    });
    setActivePluginRegistry(registry);
    for (const [body, expected] of [
      ["/demo permissions default", true],
      ["/demo PERMISSIONS status", true],
      ["/demo model other-model", false],
      ["/demo fast on", false],
      ["/demo", false],
      ["/missing permissions default", false],
    ] as const) {
      expect(isActiveRunSafePluginCommand(body, { channel: "telegram" })).toBe(expected);
    }
    markPluginRegistryRetired(registry);
    expect(isActiveRunSafePluginCommand("/demo permissions default", { channel: "telegram" })).toBe(
      false,
    );
  });

  it("reports handler failures without logging private command content", async () => {
    const registry = createEmptyPluginRegistry();
    const failure = new Error("private-plugin-command-payload");
    failure.stack = "Error: private-plugin-command-stack";
    registerCommand(registry, {
      handler: async () => {
        throw failure;
      },
    });
    const dispatch = activeDispatch(registry);
    const log = vi.spyOn(globals, "logVerbose").mockImplementation(() => {});
    try {
      await expect(dispatch.execute(executionContext)).resolves.toEqual({
        text: "⚠️ Command failed. Please try again later.",
      });
      expect(log).toHaveBeenCalledWith("Plugin command /demo execution failed (plugin=demo)");
      expect(JSON.stringify(log.mock.calls)).not.toMatch(/private-plugin-command-(payload|stack)/);
      expect(getPluginCommandExecutionCount(registry)).toBe(0);
    } finally {
      log.mockRestore();
    }
  });

  it("keeps failed command diagnostics scoped, authorized, redacted, and bounded", async () => {
    const registry = createEmptyPluginRegistry();
    registry.plugins.push({
      ...createPluginRecord({
        id: "recovery",
        source: "/plugins/recovery/index.js",
        origin: "config",
        enabled: true,
        configSchema: true,
      }),
      status: "error",
      failurePhase: "validation",
      error: `missing payload token=fixture-secret-value private-detail ${"x".repeat(400)}\n    at loader`,
      commandAliases: [{ name: "recover", kind: "runtime-slash" }],
    });
    setActivePluginRegistry(registry);
    withPluginRuntimeRegistryScope(createEmptyPluginRegistry(), () => {
      expect(match(createPluginCommandRuntime(), "/recover stop")).toBeNull();
    });
    const disabled = createEmptyPluginRegistry();
    disabled.plugins.push({ ...registry.plugins[0]!, enabled: false });
    withPluginRuntimeRegistryScope(disabled, () => {
      expect(match(createPluginCommandRuntime(), "/recover stop")).toBeNull();
    });
    const matched = match(createPluginCommandRuntime(), "/recover stop");
    expect(matched).not.toBeNull();
    if (!matched) {
      throw new Error("expected failed command diagnostic");
    }
    await expect(
      matched.dispatch.execute({ ...executionContext, isAuthorizedSender: false }),
    ).resolves.toEqual({ text: "⚠️ This command requires authorization." });
    const reply = await matched.dispatch.execute({
      ...executionContext,
      config: { logging: { redactPatterns: ["private-detail"] } },
    });
    expect(reply.text).toContain("missing payload");
    expect(reply.text).toContain("openclaw doctor");
    expect(reply.text).not.toMatch(/fixture-secret-value|private-detail|at loader/);
    expect(reply.text!.length).toBeLessThan(400);
  });

  it("binds the request-scoped registry and scopes provider aliases", async () => {
    const ambient = createEmptyPluginRegistry();
    const scoped = createEmptyPluginRegistry();
    const ambientHandler = vi.fn(async () => ({ text: "ambient" }));
    const scopedHandler = vi.fn(async (args?: string) => ({ text: `scoped:${args}` }));
    const nativeNames = { discord: "discord-demo" };
    registerCommand(ambient, { pluginId: "ambient", name: "demo", handler: ambientHandler });
    registerCommand(scoped, {
      pluginId: "scoped",
      name: "demo",
      channels: ["discord"],
      nativeNames,
      acceptsArgs: true,
      handler: scopedHandler,
    });
    setActivePluginRegistry(ambient);

    await withPluginRuntimeRegistryScope(scoped, async () => {
      const runtime = createPluginCommandRuntime();
      expect(runtime.listNativeCandidates("telegram")).toEqual([]);
      const candidates = runtime.listNativeCandidates("discord");
      expect(candidates.map((candidate) => candidate.name)).toEqual(["discord-demo"]);
      expect(match(runtime, "/discord-demo hi")).toBeNull();
      expect(match(runtime, "/discord-demo hi", "discord")).not.toBeNull();
      nativeNames.discord = "renamed-demo";
      expect(match(runtime, "/discord-demo hi", "discord")).toBeNull();
      const matched = match(runtime, "/renamed-demo hi", "discord");
      expect(matched?.dispatch.kind).toBe("plugin");
      if (!matched) {
        throw new Error("expected scoped command match");
      }
      const result = await matched.dispatch.execute({
        ...executionContext,
        channel: "discord",
        commandBody: "/renamed-demo hi",
      });
      expect(result).toEqual({ text: "scoped:hi" });
    });
    expect(scopedHandler).toHaveBeenCalledOnce();
    expect(ambientHandler).not.toHaveBeenCalled();
  });

  it.each(["provider", "fallback"])(
    "resolves %s conversation bindings through the command's selected registry",
    async (resolution) => {
      const createRegistry = (owner: string) =>
        createTestRegistry([
          {
            pluginId: "room-chat",
            source: "test",
            plugin: {
              ...createChannelTestPluginBase({
                id: "room-chat",
                config: { defaultAccountId: () => `${owner}-account` },
              }),
              bindings: {
                resolveCommandConversation: () =>
                  resolution === "provider" ? { conversationId: `${owner}-room` } : null,
              },
              messaging: { normalizeTarget: () => `channel:${owner}-room` },
            },
          },
        ]);
      const ambient = createRegistry("ambient");
      const scoped = createRegistry("scoped");
      expect(
        registerPluginCommandInRegistry(
          scoped,
          "demo",
          {
            name: "demo",
            description: "Inspect this conversation",
            handler: async (ctx) => {
              await ctx.getCurrentConversationBinding();
              return { text: ctx.accountId };
            },
          },
          { pluginRoot: "/plugins/demo" },
        ),
      ).toEqual({ ok: true });
      setActivePluginRegistry(ambient);

      const dispatch = withPluginRuntimeRegistryScope(scoped, () =>
        requirePluginDispatch(createPluginCommandRuntime().listNativeCandidates("room-chat")[0]!),
      );
      await expect(
        dispatch.execute({ ...executionContext, channel: "room-chat", to: "room-chat:opaque" }),
      ).resolves.toEqual({ text: "scoped-account" });
      expect(getCurrentPluginConversationBinding).toHaveBeenCalledWith({
        pluginRoot: "/plugins/demo",
        conversation: {
          channel: "room-chat",
          accountId: "scoped-account",
          conversationId: "scoped-room",
        },
      });
    },
  );

  it("rejects forged, cross-runtime, wrong-channel, and retired selections", async () => {
    const registry = createEmptyPluginRegistry();
    const handler = vi.fn(async () => ({ text: "ok" }));
    registerCommand(registry, { handler });
    setActivePluginRegistry(registry);
    const firstRuntime = createPluginCommandRuntime();
    const secondRuntime = createPluginCommandRuntime();
    const dispatch = requirePluginDispatch(firstRuntime.listNativeCandidates("telegram")[0]!);
    const secondDispatch = requirePluginDispatch(
      secondRuntime.listNativeCandidates("telegram")[0]!,
    );
    const forged = Object.freeze({
      kind: "plugin",
      execute: dispatch.execute,
    }) as PluginCommandDispatch;

    await expect(executePluginCommandDispatch(forged, executionContext)).resolves.toMatchObject({
      text: expect.stringContaining("no longer valid"),
    });
    await expect(dispatch.execute.call(secondDispatch, executionContext)).resolves.toMatchObject({
      text: expect.stringContaining("no longer valid"),
    });
    await expect(
      dispatch.execute({
        ...executionContext,
        channel: "discord",
      }),
    ).resolves.toMatchObject({ text: expect.stringContaining("no longer valid") });

    markPluginRegistryRetired(registry);
    await expect(dispatch.execute(executionContext)).resolves.toMatchObject({
      text: expect.stringContaining("registry changed"),
    });
    expect(handler).not.toHaveBeenCalled();
  });

  it.each([
    { predecessor: "retired", retire: true },
    { predecessor: "still finishing work", retire: false },
  ])(
    "prepares retained commands against the replacement registry and refuses stale ones ($predecessor)",
    async ({ retire }) => {
      const first = createEmptyPluginRegistry();
      const retired = vi.fn(async () => ({ text: "old" }));
      registerCommand(first, { name: "stay", handler: async () => ({ text: "retained" }) });
      registerCommand(first, { name: "swap", handler: retired });
      registerCommand(first, { name: "gone", handler: retired });
      setActivePluginRegistry(first);
      let published = first;
      bindPluginRegistryGatewayOwner(first, { current: () => published });
      const [stay, swap, gone] = createPluginCommandRuntime().listNativeCandidates("telegram");
      const preparedBefore = requirePluginDispatch(stay!);

      const next = createEmptyPluginRegistry();
      next.commands.push(first.commands[0]!);
      registerCommand(next, { name: "swap", handler: async () => ({ text: "new" }) });
      published = next;
      setActivePluginRegistry(next);
      if (retire) {
        markPluginRegistryRetired(first);
      }

      const run = (dispatch: PluginCommandDispatch) => dispatch.execute(executionContext);
      await expect(run(requirePluginDispatch(stay!))).resolves.toEqual({ text: "retained" });
      for (const stale of [
        preparedBefore,
        requirePluginDispatch(swap!),
        requirePluginDispatch(gone!),
      ]) {
        await expect(run(stale)).resolves.toMatchObject({
          text: expect.stringContaining("registry changed"),
        });
      }
      expect(retired).not.toHaveBeenCalled();
    },
  );

  it("releases each replaced Gateway registry while a retained command still answers", async () => {
    const replaced: WeakRef<object>[] = [];
    const source = createEmptyPluginRegistry();
    registerCommand(source, { name: "stay", handler: async () => ({ text: "retained" }) });
    const createGeneration = () => {
      const registry = createEmptyPluginRegistry();
      registry.commands.push(...source.commands);
      setActivePluginRegistry(registry);
      return registry;
    };
    const owner = createPluginRegistryOwner(createGeneration());
    const [stay] = createPluginCommandRuntime().listNativeCandidates("telegram");
    try {
      for (let reload = 0; reload < 5; reload += 1) {
        replaced.push(new WeakRef(owner.registry));
        owner.publish(createGeneration());
        await expectCollected(...replaced);
        await expect(requirePluginDispatch(stay!).execute(executionContext)).resolves.toEqual({
          text: "retained",
        });
      }
    } finally {
      await owner.close();
    }
  });

  it("keeps an agent workspace's command in its own registry across a Gateway reload", async () => {
    const gateway = createEmptyPluginRegistry();
    registerCommand(gateway, { name: "shared", handler: async () => ({ text: "shared" }) });
    setActivePluginRegistry(gateway);
    const owner = createPluginRegistryOwner(gateway);
    const workspace = createEmptyPluginRegistry();
    registerCommand(workspace, {
      name: "local",
      activeRunSafe: true,
      handler: async () => ({ text: "workspace" }),
    });
    bindPluginRegistryGatewayOwner(workspace, getPluginRegistryGatewayOwner(gateway)!, gateway);
    const inWorkspace = <T>(run: () => T) => withPluginRuntimeRegistryScope(workspace, run);
    const matchLocal = () => match(createPluginCommandRuntime(), "/local");
    const preparedBefore = inWorkspace(matchLocal);

    const next = createEmptyPluginRegistry();
    next.commands.push(...gateway.commands);
    setActivePluginRegistry(next);
    owner.publish(next);
    try {
      for (const prepared of [preparedBefore, inWorkspace(matchLocal)]) {
        await expect(prepared?.dispatch.execute(executionContext)).resolves.toEqual({
          text: "workspace",
        });
      }
      expect(
        inWorkspace(() => isActiveRunSafePluginCommand("/local", { channel: "telegram" })),
      ).toBe(true);
    } finally {
      await owner.close();
    }
  });

  it("keeps overlapping executions locked until both handlers settle", async () => {
    const registry = createEmptyPluginRegistry();
    const releases: Array<() => void> = [];
    registerCommand(registry, {
      pluginId: "slow",
      handler: async () => {
        await new Promise<void>((resolve) => {
          releases.push(resolve);
        });
        return { text: "done" };
      },
    });
    setActivePluginRegistry(registry);
    const runtime = createPluginCommandRuntime();
    const candidate = runtime.listNativeCandidates("telegram")[0]!;
    const first = requirePluginDispatch(candidate);
    const second = requirePluginDispatch(candidate);
    const firstRun = first.execute(executionContext);
    const secondRun = second.execute(executionContext);
    const tryRegister = (name: string) =>
      registerPluginCommandInRegistry(registry, name, {
        name,
        description: name,
        handler: async () => ({ text: name }),
      });
    await vi.waitFor(() => expect(getPluginCommandExecutionCount(registry)).toBe(2));

    expect(tryRegister("blocked")).toMatchObject({ ok: false });
    releases.shift()?.();
    await vi.waitFor(() => expect(getPluginCommandExecutionCount(registry)).toBe(1));
    expect(tryRegister("still-blocked")).toMatchObject({ ok: false });
    releases.shift()?.();
    await Promise.all([firstRun, secondRun]);
    expect(getPluginCommandExecutionCount(registry)).toBe(0);
    expect(tryRegister("ready")).toEqual({ ok: true });
  });

  it("does not prepare arguments for commands that reject them", () => {
    const registry = createEmptyPluginRegistry();
    registerCommand(registry, {});
    setActivePluginRegistry(registry);
    const candidate = createPluginCommandRuntime().listNativeCandidates("telegram")[0]!;
    expect(candidate.prepareDispatch("unexpected")).toEqual({ kind: "non-plugin" });
  });

  it.each([false, true])(
    "lets command-triggered clears finish (replaced: %s)",
    async (replaced) => {
      const { registry, cleanup } = createCleanupRegistry("clear");
      registerCommand(registry, {
        pluginId: "clear",
        handler: async () => {
          if (replaced) {
            setActivePluginRegistry(createEmptyPluginRegistry());
          }
          await clearActivePluginRegistry();
          await clearActivePluginRegistry();
          return { text: "cleared" };
        },
      });
      const dispatch = activeDispatch(registry);
      await expect(dispatch.execute(executionContext)).resolves.toEqual({ text: "cleared" });
      await clearActivePluginRegistry();
      expect(cleanup).toHaveBeenCalledOnce();
    },
  );

  it("awaits cleanup from detached handler context after execution settles", async () => {
    const { registry, cleanup } = createCleanupRegistry("detached");
    const { promise: detachedGate, resolve: releaseDetached } = createDeferred();
    const releaseCleanup = createDeferred();
    cleanup.mockImplementationOnce(() => releaseCleanup.promise);
    let detachedClear!: Promise<void>;
    registerCommand(registry, {
      pluginId: "detached",
      handler: () => {
        detachedClear = (async () => {
          await detachedGate;
          await clearActivePluginRegistry();
        })();
        return Promise.resolve({ text: "scheduled" });
      },
    });
    const dispatch = activeDispatch(registry);

    await expect(dispatch.execute(executionContext)).resolves.toEqual({ text: "scheduled" });
    expect(getPluginCommandExecutionCount(registry)).toBe(0);
    releaseDetached();
    await vi.waitFor(() => expect(cleanup).toHaveBeenCalledOnce());
    let clearSettled = false;
    void detachedClear.then(() => {
      clearSettled = true;
    });
    await Promise.resolve();
    expect(clearSettled).toBe(false);
    releaseCleanup.resolve();
    await detachedClear;
    expect(clearSettled).toBe(true);
  });

  it("does not reuse an outer admission for detached nested handler cleanup", async () => {
    const { registry } = createCleanupRegistry("nested");
    const { promise: detachedGate, resolve: releaseDetached } = createDeferred();
    let detachedClear!: Promise<void>;
    registerCommand(registry, {
      pluginId: "inner",
      handler: () => {
        detachedClear = (async () => {
          await detachedGate;
          await clearActivePluginRegistry();
        })();
        return Promise.resolve({ text: "inner" });
      },
    });
    const { promise: outerGate, resolve: releaseOuter } = createDeferred();
    const { promise: outerHoldingGate, resolve: outerHolding } = createDeferred();
    const innerDispatchRef: { current?: PluginCommandDispatch } = {};
    registerCommand(registry, {
      pluginId: "outer",
      handler: async () => {
        await innerDispatchRef.current!.execute({ ...executionContext, commandBody: "/inner" });
        outerHolding();
        await outerGate;
        return { text: "outer" };
      },
    });
    setActivePluginRegistry(registry);
    const candidates = createPluginCommandRuntime().listNativeCandidates("telegram");
    innerDispatchRef.current = requirePluginDispatch(
      candidates.find((candidate) => candidate.name === "inner")!,
    );
    const outerDispatch = requirePluginDispatch(
      candidates.find((candidate) => candidate.name === "outer")!,
    );

    const running = outerDispatch.execute({ ...executionContext, commandBody: "/outer" });
    await outerHoldingGate;
    expect(getPluginCommandExecutionCount(registry)).toBe(1);
    let clearSettled = false;
    void detachedClear.then(() => {
      clearSettled = true;
    });
    releaseDetached();
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 0);
    });
    expect(clearSettled).toBe(false);
    releaseOuter();
    await expect(running).resolves.toEqual({ text: "outer" });
    await detachedClear;
    expect(clearSettled).toBe(true);
  });

  it("fails factory creation when no registry generation exists", () => {
    resetPluginRuntimeStateForTest();
    expect(() => createPluginCommandRuntime()).toThrow("requires an active or request-scoped");
  });
});
