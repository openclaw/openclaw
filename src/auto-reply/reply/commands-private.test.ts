import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { getAcpSessionManager } from "../../acp/control-plane/manager.js";
import { createTestOperatorAuthority } from "../../agents/admitted-run-context.test-support.js";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import { resolveSessionStorePathCore } from "../../config/sessions/paths.js";
import {
  listSessionEntriesCore,
  loadSessionEntryReadOnly,
  replaceSessionEntry,
} from "../../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { createGatewaySession } from "../../gateway/session-create-service.js";
import type { GatewaySessionResetParams } from "../../gateway/session-create-service.types.js";
import {
  registerSessionBindingAdapterV2,
  testing,
  type SessionBindingBindInput,
  type SessionBindingRecord,
} from "../../infra/outbound/session-binding-service.js";
import { SqliteWorkerError } from "../../infra/sqlite-worker-contract.js";
import { isReservedCommandName } from "../../plugins/command-registration.js";
import {
  captureActivePluginRegistrySnapshot,
  restoreActivePluginRegistrySnapshot,
  setActivePluginRegistry,
} from "../../plugins/runtime.js";
import {
  createChannelTestPluginBase,
  createTestRegistry,
} from "../../test-utils/channel-plugins.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { resolveCommandArgMenuAsync } from "../commands-registry.js";
import { buildBuiltinChatCommands } from "../commands-registry.shared.js";
import type { MsgContext } from "../templating.js";
import { handleAcpCommand } from "./commands-acp.js";
import { handlePrivateCommand } from "./commands-private.js";
import { handleSessionCommand } from "./commands-session.js";
import { buildCommandTestParams } from "./commands.test-harness.js";
import { resolveSessionResetCommand } from "./session-reset-command.js";

const resetCommit = vi.hoisted(() => ({ failure: undefined as string | undefined, count: 0 }));
const resetMock = vi.hoisted(() =>
  vi.fn(async (request: GatewaySessionResetParams) => {
    request.assertCurrent?.();
    if (resetCommit.failure) {
      throw new Error(resetCommit.failure);
    }
    resetCommit.count += 1;
    request.onCommitted?.({ key: request.key, sessionId: "fresh" });
    return { ok: true as const, key: request.key };
  }),
);
vi.mock("../../gateway/session-reset-service.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../gateway/session-reset-service.js")>()),
  performGatewaySessionReset: resetMock,
}));

const channel = "telegram";
const dmKey = "agent:main:telegram:direct:user-1";
const isolatedDms = { session: { dmScope: "per-channel-peer" } } as OpenClawConfig;
const records: SessionBindingRecord[] = [];
let bindFailure: string | Error | undefined;
let lateBindFailure: string | undefined;
let resolveFailsAfterBind = false;
let bindAttempted = false;
let lastBind: SessionBindingBindInput | undefined;
let unbindFailure: string | Error | undefined;
let lateUnbindFailure: string | Error | undefined;
let unbindRemovesNothing = false;
let unbindSupported = true;
let bindingsDurable = true;
let onRouteStep: ((step: "read" | "bind" | "unbind" | "removed") => void) | undefined;
let previousRegistry: ReturnType<typeof captureActivePluginRegistrySnapshot>;

const unknownOutcome = () =>
  new Error("restart the account", {
    cause: new SqliteWorkerError("worker lost", "outcome-unknown"),
  });

beforeEach(() => {
  previousRegistry = captureActivePluginRegistrySnapshot();
  records.length = 0;
  lastBind = undefined;
  bindFailure = undefined;
  lateBindFailure = undefined;
  resolveFailsAfterBind = false;
  bindAttempted = false;
  unbindFailure = undefined;
  lateUnbindFailure = undefined;
  unbindRemovesNothing = false;
  unbindSupported = true;
  resetCommit.failure = undefined;
  resetCommit.count = 0;
  bindingsDurable = true;
  onRouteStep = undefined;
  resetMock.mockClear();
  testing.resetSessionBindingAdaptersForTests();
  setActivePluginRegistry(
    createTestRegistry([
      {
        pluginId: channel,
        source: "test",
        plugin: {
          ...createChannelTestPluginBase({
            id: channel,
            capabilities: { chatTypes: ["direct", "group"], nativeCommands: true },
          }),
        },
      },
    ]),
  );
  const resolve = (ref: { conversationId: string }) =>
    records.find((record) => record.conversation.conversationId === ref.conversationId) ?? null;
  const assertReadable = () => {
    if (resolveFailsAfterBind && bindAttempted) {
      throw new Error("binding store unavailable");
    }
  };
  const read = async (ref: { conversationId: string }) => {
    assertReadable();
    onRouteStep?.("read");
    return resolve(ref);
  };
  registerSessionBindingAdapterV2({
    version: 2,
    channel,
    accountId: "default",
    capabilities: {
      placements: ["current"],
      get durable() {
        return bindingsDurable ? (true as const) : undefined;
      },
      get unbindSupported() {
        return unbindSupported;
      },
    },
    assertCurrent() {},
    listBySession: (key) => records.filter((r) => r.targetSessionKey === key),
    listBySessionAsync: async (key) => records.filter((r) => r.targetSessionKey === key),
    resolveByConversation: resolve,
    resolveByConversationAsync: read,
    inspectByConversationAsync: read,
    inspectByConversationsAsync: async (refs) => {
      assertReadable();
      return {
        bindings: refs.map(resolve),
        assertCurrent() {},
      };
    },
    touchAsync: async () => {},
    bind: async (input) => {
      onRouteStep?.("bind");
      input.assertCurrent?.();
      bindAttempted = true;
      if (bindFailure && input.requireDurable) {
        throw typeof bindFailure === "string" ? new Error(bindFailure) : bindFailure;
      }
      const existing = records.findIndex(
        (r) => r.conversation.conversationId === input.conversation.conversationId,
      );
      if (existing >= 0) {
        records.splice(existing, 1);
      }
      const record: SessionBindingRecord = {
        bindingId: `binding-${records.length + 1}`,
        targetSessionKey: input.targetSessionKey,
        targetKind: input.targetKind,
        conversation: input.conversation,
        status: "active",
        boundAt: 1,
        ...(input.ttlMs ? { expiresAt: Date.now() + input.ttlMs } : {}),
        metadata: { ...input.metadata, ...input.lifetime },
      };
      lastBind = input;
      records.push(record);
      if (lateBindFailure) {
        throw new Error(lateBindFailure);
      }
      return record;
    },
    unbind: async (input) => {
      onRouteStep?.("unbind");
      input.assertCurrent?.();
      if (unbindFailure && input.requireDurable) {
        throw typeof unbindFailure === "string" ? new Error(unbindFailure) : unbindFailure;
      }
      if (unbindRemovesNothing) {
        return [];
      }
      const removed = records.filter((r) => r.bindingId === input.bindingId);
      records.splice(0, records.length, ...records.filter((r) => r.bindingId !== input.bindingId));
      onRouteStep?.("removed");
      if (lateUnbindFailure) {
        throw typeof lateUnbindFailure === "string"
          ? new Error(lateUnbindFailure)
          : lateUnbindFailure;
      }
      return removed;
    },
  });
});

afterEach(() => {
  testing.resetSessionBindingAdaptersForTests();
  restoreActivePluginRegistrySnapshot(previousRegistry);
});

function params(body: string, cfg: OpenClawConfig, ctx: Partial<MsgContext> = {}) {
  const value = buildCommandTestParams(body, cfg, {
    Provider: channel,
    Surface: channel,
    ChatType: "direct",
    OriginatingChannel: channel,
    OriginatingTo: "user-1",
    SenderId: "user-1",
    From: "user-1",
    To: "user-1",
    SessionKey: dmKey,
    commandText: body,
    rawText: body,
    ...ctx,
  } as Partial<MsgContext>);
  value.sessionKey = ctx.SessionKey ?? dmKey;
  return value;
}

function configWithWorkspace(workspaceDir: string) {
  return { ...isolatedDms, agents: { defaults: { workspace: workspaceDir } } } as OpenClawConfig;
}

function privateSessionKeys(cfg: OpenClawConfig) {
  return listSessionEntriesCore({
    agentId: "main",
    storePath: resolveSessionStorePathCore(cfg.session?.store, { agentId: "main" }),
  })
    .map(({ sessionKey }) => sessionKey)
    .filter((sessionKey) => sessionKey.includes(":private:"));
}

it("registers /private as a reserved built-in command", () => {
  expect(buildBuiltinChatCommands().find((c) => c.key === "private")).toMatchObject({
    nativeName: "private",
    textAliases: ["/private"],
  });
  expect(isReservedCommandName("private")).toBe(true);
});

it("names the writes it does not cover wherever people choose or check private mode", async () => {
  const command = buildBuiltinChatCommands().find((c) => c.key === "private");
  expect(command?.description).toBe(
    "Start a private DM kept out of automatic memory. Shell and runtime tools can still write files.",
  );
  const status = params("/private status", isolatedDms);
  status.sessionEntry = { sessionId: "private", updatedAt: 1, privateSession: true };
  expect((await handlePrivateCommand(status, true))?.reply?.text).toBe(
    "This session is private: OpenClaw's own memory features won't save it, and other sessions can't search it. Shell commands, and some agent runtimes' own file tools, can still save it to files, including memory files: https://docs.openclaw.ai/concepts/private-sessions. Send /private off to leave it.",
  );
});

it("leaves /private to its handler instead of resetting the DM during session setup", () => {
  for (const body of ["/private on", "/private off"]) {
    expect(
      resolveSessionResetCommand({
        ctx: { Body: body, CommandBody: body, SessionKey: dmKey } as MsgContext,
        cfg: isolatedDms,
        agentId: "main",
        isGroup: false,
        commandText: body,
        rawText: body,
        resetTriggers: ["/new", "/reset"],
        resetAuthorized: true,
      }).matchedResetTriggerLower,
    ).toBeUndefined();
  }
});

it("refuses /private off without ending a session that is not private", async () => {
  const result = await handlePrivateCommand(params("/private off", isolatedDms), true);
  expect(result?.reply?.text).toBe(
    "This session is not private. Send /private on to start a private session.",
  );
});

it("answers /private on in a private session without starting another one", async () => {
  const on = params("/private on", isolatedDms);
  on.sessionEntry = { sessionId: "private", updatedAt: 1, privateSession: true };
  expect((await handlePrivateCommand(on, true))?.reply?.text).toContain("This session is private");
  expect(records).toEqual([]);
});

it("keeps the current session when the private binding cannot be created", async () => {
  await withOpenClawTestState({ label: "private-command-failure" }, async (state) => {
    const cfg = configWithWorkspace(state.workspaceDir);
    await state.writeConfig(cfg);
    setRuntimeConfigSnapshot(cfg);
    bindFailure = "binding store unavailable";
    const result = await handlePrivateCommand(params("/private on", cfg), true);
    expect(result?.reply?.text).toBe(
      "Could not complete /private on: binding store unavailable. Your current session is unchanged.",
    );
    expect(records).toEqual([]);
    expect(privateSessionKeys(cfg)).toEqual([]);
  });
});

it("stays private when the bind reports a failure after it took effect", async () => {
  await withOpenClawTestState({ label: "private-command-late-failure" }, async (state) => {
    const cfg = configWithWorkspace(state.workspaceDir);
    await state.writeConfig(cfg);
    setRuntimeConfigSnapshot(cfg);
    lateBindFailure = "connection lost";
    const result = await handlePrivateCommand(params("/private on", cfg), true);
    expect(result?.reply?.text).toContain("Started a private session");
    expect(privateSessionKeys(cfg)).toEqual(records.map((record) => record.targetSessionKey));
  });
});

it("keeps the private session when it cannot tell whether the bind took effect", async () => {
  await withOpenClawTestState({ label: "private-command-unknown-route" }, async (state) => {
    const cfg = configWithWorkspace(state.workspaceDir);
    await state.writeConfig(cfg);
    setRuntimeConfigSnapshot(cfg);
    lateBindFailure = "connection lost";
    resolveFailsAfterBind = true;
    const result = await handlePrivateCommand(params("/private on", cfg), true);
    expect(result?.reply?.text).toBe(
      "Could not complete /private on: connection lost. This conversation may already use the new private session, or start using it after the Gateway restarts. Send /private on again to finish, or restart the Gateway and then check with /private status.",
    );
    expect(privateSessionKeys(cfg)).toEqual(records.map((record) => record.targetSessionKey));
  });
});

it("keeps the private session when the binding write has an unknown outcome", async () => {
  await withOpenClawTestState({ label: "private-command-unknown-write" }, async (state) => {
    const cfg = configWithWorkspace(state.workspaceDir);
    await state.writeConfig(cfg);
    setRuntimeConfigSnapshot(cfg);
    bindFailure = unknownOutcome();
    const result = await handlePrivateCommand(params("/private on", cfg), true);
    expect(result?.reply?.text).toBe(
      "Could not complete /private on: restart the account | worker lost | outcome-unknown. This conversation may already use the new private session, or start using it after the Gateway restarts. Send /private on again to finish, or restart the Gateway and then check with /private status.",
    );
    expect(privateSessionKeys(cfg)).toHaveLength(1);
  });
});

it.each([
  {
    place: "the global session",
    scope: "global",
    dmScope: "per-channel-peer",
    key: "global",
    advice: "Ask the Gateway owner to route it to its own session.",
  },
  {
    place: "the global session under a shared-main default",
    scope: "global",
    dmScope: "main",
    key: "global",
    advice:
      "Ask the Gateway owner to set `session.dmScope` to `per-channel-peer`, or to change this DM's route if it names a shared session.",
  },
  {
    place: "a DM routed to the global session",
    scope: "per-sender",
    dmScope: "main",
    key: "global",
    advice:
      "this DM is routed to a shared one. Ask the Gateway owner to route it to its own session.",
  },
  {
    place: "an alias of the main session",
    scope: "per-sender",
    dmScope: "per-channel-peer",
    key: "main",
    advice: "Ask the Gateway owner to route it to its own session.",
  },
] as const)("refuses /private on in $place", async ({ scope, dmScope, key, advice }) => {
  const cfg = { session: { scope, dmScope } } as OpenClawConfig;
  const result = await handlePrivateCommand(params("/private on", cfg, { SessionKey: key }), true);
  expect(result?.reply?.text).toContain("/private needs a separate DM session");
  expect(result?.reply?.text).toContain(advice);
  expect(records).toEqual([]);
});

it("leaves a shared session untouched on /private off", async () => {
  await withOpenClawTestState({ label: "private-command-shared-return" }, async (state) => {
    const cfg = configWithWorkspace(state.workspaceDir);
    await state.writeConfig(cfg);
    setRuntimeConfigSnapshot(cfg);
    await handlePrivateCommand(params("/private on", cfg), true);
    const route = records[0]!;
    route.metadata = { ...route.metadata, privateReturnSessionKey: "global" };
    const off = params("/private off", cfg, { SessionKey: route.targetSessionKey });
    off.sessionEntry = { sessionId: "private", updatedAt: 1, privateSession: true };
    expect((await handlePrivateCommand(off, true))?.reply?.text).toBe(
      "Private session closed and sealed.",
    );
    expect(resetMock).not.toHaveBeenCalled();
    expect(records).toEqual([]);
  });
});

it("returns a DM that was bound to another session to that session on /private off", async () => {
  await withOpenClawTestState({ label: "private-command-return-binding" }, async (state) => {
    const cfg = configWithWorkspace(state.workspaceDir);
    await state.writeConfig(cfg);
    setRuntimeConfigSnapshot(cfg);
    records.push({
      bindingId: "binding-focus",
      targetSessionKey: "agent:main:focus",
      targetKind: "session",
      conversation: { channel, accountId: "default", conversationId: "user-1" },
      status: "active",
      boundAt: 1,
      metadata: { label: "focus", idleTimeoutMs: 3_600_000, webhookToken: "hook-token" },
    });
    const on = params("/private on", cfg, { SessionKey: "agent:main:focus" });
    expect((await handlePrivateCommand(on, true))?.reply?.text).toContain(
      "Started a private session",
    );
    const privateKey = records[0]!.targetSessionKey;
    expect(JSON.stringify(records[0]!.metadata)).not.toContain("hook-token");
    const off = params("/private off", cfg, { SessionKey: privateKey });
    off.sessionEntry = { sessionId: "private", updatedAt: 1, privateSession: true };
    expect((await handlePrivateCommand(off, true))?.reply?.text).toBe(
      "Private session closed and sealed. This conversation is back on the session it used before /private on.",
    );
    expect(records).toEqual([
      expect.objectContaining({
        targetSessionKey: "agent:main:focus",
        metadata: { label: "focus", idleTimeoutMs: 3_600_000 },
      }),
    ]);
    expect(resetMock).not.toHaveBeenCalled();
  });
});

it.each([
  {
    place: "its normal session",
    previous: undefined,
    reply: "Private session closed and sealed. Started a fresh normal session.",
    resets: 1,
  },
  {
    place: "the session it was bound to before",
    previous: "agent:main:focus",
    reply:
      "Private session closed and sealed. This conversation is back on the session it used before /private on.",
    resets: 0,
  },
])("/session unbind returns a private DM to $place", async ({ previous, reply, resets }) => {
  await withOpenClawTestState({ label: "private-command-unbind" }, async (state) => {
    const cfg = configWithWorkspace(state.workspaceDir);
    await state.writeConfig(cfg);
    setRuntimeConfigSnapshot(cfg);
    if (previous) {
      records.push({
        bindingId: "binding-focus",
        targetSessionKey: previous,
        targetKind: "session",
        conversation: { channel, accountId: "default", conversationId: "user-1" },
        status: "active",
        boundAt: 1,
      });
    }
    await handlePrivateCommand(params("/private on", cfg), true);
    const unbind = params("/session unbind", cfg, { SessionKey: records[0]!.targetSessionKey });
    expect((await handleSessionCommand(unbind, true))?.reply?.text).toBe(reply);
    expect(records.map((record) => record.targetSessionKey)).toEqual(previous ? [previous] : []);
    expect(resetMock).toHaveBeenCalledTimes(resets);
  });
});

it("keeps a private DM private without starting an ACP agent for /acp spawn --bind here", async () => {
  await withOpenClawTestState({ label: "private-command-acp-bind" }, async (state) => {
    const cfg: OpenClawConfig = {
      ...configWithWorkspace(state.workspaceDir),
      acp: { enabled: true, backend: "acpx" },
    };
    await state.writeConfig(cfg);
    setRuntimeConfigSnapshot(cfg);
    const initialize = vi
      .spyOn(getAcpSessionManager(), "initializeSession")
      .mockRejectedValue(new Error("the agent could not start"));
    try {
      await handlePrivateCommand(params("/private on", cfg), true);
      const privateKey = records[0]!.targetSessionKey;
      const spawn = params("/acp spawn codex --bind here", cfg, { SessionKey: privateKey });
      spawn.command.senderIsOwner = true;
      expect((await handleAcpCommand(spawn, true))?.reply?.text).toBe(
        "⚠️ This DM is in a private session. Send /private off first, then try again.",
      );
      expect(initialize).not.toHaveBeenCalled();
      expect(records.map((record) => record.targetSessionKey)).toEqual([privateKey]);
    } finally {
      initialize.mockRestore();
    }
  });
});

it("keeps a DM private when /private on lands while an ACP agent is starting", async () => {
  await withOpenClawTestState({ label: "private-command-acp-race" }, async (state) => {
    const cfg: OpenClawConfig = {
      ...configWithWorkspace(state.workspaceDir),
      acp: { enabled: true, backend: "acpx" },
    };
    await state.writeConfig(cfg);
    setRuntimeConfigSnapshot(cfg);
    const initialize = vi
      .spyOn(getAcpSessionManager(), "initializeSession")
      .mockImplementation(async ({ sessionKey, agent }) => {
        await handlePrivateCommand(params("/private on", cfg), true);
        return {
          runtime: { ensureSession: vi.fn(), runTurn: vi.fn(), cancel: vi.fn(), close: vi.fn() },
          handle: { sessionKey, backend: "acpx", runtimeSessionName: "runtime" },
          meta: {
            backend: "acpx",
            agent,
            runtimeSessionName: "runtime",
            mode: "persistent",
            state: "idle",
            lastActivityAt: 1,
          },
          closeRuntimeOnFailure: async () => {},
          sessionEntry: { sessionId: "acp-session", updatedAt: 1 },
        };
      });
    try {
      const spawn = params("/acp spawn codex --bind here", cfg);
      spawn.command.senderIsOwner = true;
      expect((await handleAcpCommand(spawn, true))?.reply?.text).toBe(
        "⚠️ This DM is in a private session. Send /private off first, then try again.",
      );
      expect(initialize).toHaveBeenCalledOnce();
      expect(records.map((record) => record.targetSessionKey)).toEqual([
        expect.stringContaining(":private:"),
      ]);
    } finally {
      initialize.mockRestore();
    }
  });
});

it("refuses /private on where the DM's binding would not survive a restart", async () => {
  bindingsDurable = false;
  const result = await handlePrivateCommand(params("/private on", isolatedDms), true);
  expect(result?.reply?.text).toBe(
    "/private isn't available here: this channel can't keep a private conversation separate after the Gateway restarts. Your current session is unchanged. Use /private in a DM on a channel that supports it, such as Telegram, Discord or Matrix.",
  );
  expect(records).toEqual([]);
});

it("stays private when the normal session cannot be reset on /private off", async () => {
  await withOpenClawTestState({ label: "private-command-off-reset" }, async (state) => {
    const cfg = configWithWorkspace(state.workspaceDir);
    await state.writeConfig(cfg);
    setRuntimeConfigSnapshot(cfg);
    await handlePrivateCommand(params("/private on", cfg), true);
    const privateKey = records[0]!.targetSessionKey;
    resetMock.mockResolvedValueOnce({
      ok: false,
      error: { message: "the session is locked" },
    } as never);
    const off = params("/private off", cfg, { SessionKey: privateKey });
    off.sessionEntry = { sessionId: "private", updatedAt: 1, privateSession: true };
    expect((await handlePrivateCommand(off, true))?.reply?.text).toBe(
      "Could not complete /private off: the session is locked. This session is still private.",
    );
    expect(records).toEqual([
      expect.objectContaining({
        targetSessionKey: privateKey,
        metadata: expect.objectContaining({ idleTimeoutMs: 0, maxAgeMs: 0 }),
      }),
    ]);
  });
});

const unknownExit =
  "This conversation may already be back on its normal session, or return to it after the Gateway restarts, so don't rely on it being private. Send /private off again to finish leaving, or restart the Gateway and then check with /private status.";

it.each([
  { step: "removing the route", from: dmKey, resetFails: false, resets: 1 },
  { step: "restoring the earlier route", from: "agent:main:focus", resetFails: false, resets: 0 },
  { step: "putting the private route back", from: dmKey, resetFails: true, resets: 1 },
])(
  "doesn't claim the session is private when $step has an unknown outcome",
  async ({ from, resetFails, resets }) => {
    await withOpenClawTestState({ label: "private-command-off-unknown" }, async (state) => {
      const cfg = configWithWorkspace(state.workspaceDir);
      await state.writeConfig(cfg);
      setRuntimeConfigSnapshot(cfg);
      if (from !== dmKey) {
        records.push({
          bindingId: "binding-focus",
          targetSessionKey: from,
          targetKind: "session",
          conversation: { channel, accountId: "default", conversationId: "user-1" },
          status: "active",
          boundAt: 1,
        });
      }
      await handlePrivateCommand(params("/private on", cfg, { SessionKey: from }), true);
      const off = params("/private off", cfg, { SessionKey: records[0]!.targetSessionKey });
      off.sessionEntry = { sessionId: "private", updatedAt: 1, privateSession: true };
      bindFailure = unknownOutcome();
      if (resetFails) {
        resetMock.mockResolvedValueOnce({ ok: false, error: { message: "locked" } } as never);
      } else {
        unbindFailure = unknownOutcome();
      }
      const reply = (await handlePrivateCommand(off, true))?.reply?.text;
      expect(reply).toContain("Could not complete /private off: ");
      expect(reply).toContain(unknownExit);
      expect(reply).not.toContain("still private");
      expect(resetMock).toHaveBeenCalledTimes(resets);

      bindFailure = undefined;
      unbindFailure = undefined;
      if (records.length > 0) {
        expect((await handlePrivateCommand(off, true))?.reply?.text).toContain(
          "Private session closed and sealed.",
        );
      }
      expect(records.map((record) => record.targetSessionKey)).toEqual(
        from === dmKey ? [] : [from],
      );
    });
  },
);

it.each([
  {
    label: "resets the normal session",
    resetError: undefined,
    ending: "Your normal session was reset, so it starts fresh.",
  },
  {
    label: "says the normal session was not reset",
    resetError: "locked",
    ending: "Your normal session was not reset; send /new there to start fresh.",
  },
])("$label when the removal took effect but its outcome is unknown", async (testCase) => {
  await withOpenClawTestState({ label: "private-command-off-lost-ack" }, async (state) => {
    const cfg = configWithWorkspace(state.workspaceDir);
    await state.writeConfig(cfg);
    setRuntimeConfigSnapshot(cfg);
    await handlePrivateCommand(params("/private on", cfg), true);
    const off = params("/private off", cfg, { SessionKey: records[0]!.targetSessionKey });
    off.sessionEntry = { sessionId: "private", updatedAt: 1, privateSession: true };
    lateUnbindFailure = unknownOutcome();
    if (testCase.resetError) {
      bindFailure = unknownOutcome();
      resetMock.mockResolvedValueOnce({
        ok: false,
        error: { message: testCase.resetError },
      } as never);
    }
    const reply = (await handlePrivateCommand(off, true))?.reply?.text;
    expect(reply).toContain("Could not complete /private off: ");
    expect(reply).toContain(`${unknownExit} ${testCase.ending}`);
    expect(resetMock).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ key: dmKey, reason: "new" }),
    );
    expect(records).toEqual([]);
  });
});

it("finishes /private off when removing the route reports a failure after it took effect", async () => {
  await withOpenClawTestState({ label: "private-command-off-late" }, async (state) => {
    const cfg = configWithWorkspace(state.workspaceDir);
    await state.writeConfig(cfg);
    setRuntimeConfigSnapshot(cfg);
    await handlePrivateCommand(params("/private on", cfg), true);
    const off = params("/private off", cfg, { SessionKey: records[0]!.targetSessionKey });
    off.sessionEntry = { sessionId: "private", updatedAt: 1, privateSession: true };
    lateUnbindFailure = "connection lost";
    expect((await handlePrivateCommand(off, true))?.reply?.text).toBe(
      "Private session closed and sealed. Started a fresh normal session.",
    );
    expect(records).toEqual([]);
  });
});

it("keeps the normal session when the private route cannot be removed on /private off", async () => {
  await withOpenClawTestState({ label: "private-command-off-unbind" }, async (state) => {
    const cfg = configWithWorkspace(state.workspaceDir);
    await state.writeConfig(cfg);
    setRuntimeConfigSnapshot(cfg);
    await handlePrivateCommand(params("/private on", cfg), true);
    const privateKey = records[0]!.targetSessionKey;
    unbindFailure = "binding store unavailable";
    const off = params("/private off", cfg, { SessionKey: privateKey });
    off.sessionEntry = { sessionId: "private", updatedAt: 1, privateSession: true };
    expect((await handlePrivateCommand(off, true))?.reply?.text).toBe(
      "Could not complete /private off: binding store unavailable. This session is still private.",
    );
    expect(resetMock).not.toHaveBeenCalled();
    expect(records.map((record) => record.targetSessionKey)).toEqual([privateKey]);
  });
});

it("puts the private route back when the reset fails after it was removed", async () => {
  await withOpenClawTestState({ label: "private-command-off-commit" }, async (state) => {
    const cfg = configWithWorkspace(state.workspaceDir);
    await state.writeConfig(cfg);
    setRuntimeConfigSnapshot(cfg);
    await handlePrivateCommand(params("/private on", cfg), true);
    const privateKey = records[0]!.targetSessionKey;
    resetCommit.failure = "database is busy";
    const off = params("/private off", cfg, { SessionKey: privateKey });
    off.sessionEntry = { sessionId: "private", updatedAt: 1, privateSession: true };
    expect((await handlePrivateCommand(off, true))?.reply?.text).toBe(
      "Could not complete /private off: database is busy. This session is still private.",
    );
    expect(records).toEqual([
      expect.objectContaining({
        targetSessionKey: privateKey,
        metadata: expect.objectContaining({ idleTimeoutMs: 0, maxAgeMs: 0 }),
      }),
    ]);
  });
});

it.each([
  { body: "/private on", step: "read", from: dmKey, blocked: "creating the session" },
  { body: "/private on", step: "bind", from: dmKey, blocked: "binding the DM" },
  { body: "/private off", step: "read", from: dmKey, blocked: "removing the route" },
  { body: "/private off", step: "unbind", from: dmKey, blocked: "the route removal is saved" },
  { body: "/private off", step: "removed", from: dmKey, blocked: "resetting the session" },
  { body: "/private off", step: "bind", from: "agent:main:focus", blocked: "restoring a route" },
  { body: "/session unbind", step: "read", from: dmKey, blocked: "removing the route" },
  { body: "/session unbind", step: "unbind", from: dmKey, blocked: "the route removal is saved" },
] as const)(
  "$body changes nothing when the sender loses access before $blocked",
  async ({ body, step, from }) => {
    await withOpenClawTestState({ label: "private-command-authority" }, async (state) => {
      const cfg: OpenClawConfig = {
        ...configWithWorkspace(state.workspaceDir),
        commands: { allowFrom: { [channel]: ["user-1"] } },
      };
      await state.writeConfig(cfg);
      setRuntimeConfigSnapshot(cfg);
      if (from !== dmKey) {
        records.push({
          bindingId: "binding-focus",
          targetSessionKey: from,
          targetKind: "session",
          conversation: { channel, accountId: "default", conversationId: "user-1" },
          status: "active",
          boundAt: 1,
        });
      }
      const leaving = body !== "/private on";
      if (leaving) {
        await handlePrivateCommand(params("/private on", cfg, { SessionKey: from }), true);
      }
      const routes = records.map((record) => record.targetSessionKey);
      const sessions = privateSessionKeys(cfg);
      const command = params(body, cfg, { SessionKey: routes[0] ?? from });
      if (leaving) {
        command.sessionEntry = { sessionId: "private", updatedAt: 1, privateSession: true };
      }
      const steps: string[] = [];
      onRouteStep = (current) => {
        steps.push(current);
        if (current === step) {
          setRuntimeConfigSnapshot({
            ...cfg,
            commands: { allowFrom: { [channel]: ["someone-else"] } },
          });
        }
      };
      const handle = body === "/session unbind" ? handleSessionCommand : handlePrivateCommand;
      expect((await handle(command, true))?.reply?.text).toBe(
        `Could not complete /private ${leaving ? "off" : "on"}: Your command authorization changed; send a new request. ${
          leaving ? "This session is still private." : "Your current session is unchanged."
        }`,
      );
      expect(records.map((record) => record.targetSessionKey)).toEqual(routes);
      expect(privateSessionKeys(cfg)).toEqual(sessions);
      expect(steps.includes("removed")).toBe(step === "removed");
      expect(resetCommit.count).toBe(0);
    });
  },
);

it.each([
  { body: "/private on", step: "bind", signal: "invocation" },
  { body: "/private off", step: "read", signal: "reply" },
  { body: "/private off", step: "removed", signal: "invocation" },
] as const)("$body changes nothing once its $signal is stopped at $step", async (stop) => {
  await withOpenClawTestState({ label: "private-command-stopped" }, async (state) => {
    const cfg = configWithWorkspace(state.workspaceDir);
    await state.writeConfig(cfg);
    setRuntimeConfigSnapshot(cfg);
    const leaving = stop.body === "/private off";
    if (leaving) {
      await handlePrivateCommand(params("/private on", cfg), true);
    }
    const routes = records.map((record) => record.targetSessionKey);
    const sessions = privateSessionKeys(cfg);
    const command = params(stop.body, cfg, { SessionKey: routes[0] ?? dmKey });
    if (leaving) {
      command.sessionEntry = { sessionId: "private", updatedAt: 1, privateSession: true };
    }
    const controller = new AbortController();
    if (stop.signal === "invocation") {
      command.commandInvocationSignal = controller.signal;
    } else {
      command.opts = { abortSignal: controller.signal };
    }
    onRouteStep = (current) => {
      if (current === stop.step) {
        controller.abort(new Error("access reduced"));
      }
    };
    expect((await handlePrivateCommand(command, true))?.reply?.text).toContain(
      `Could not complete ${stop.body}: access reduced. `,
    );
    expect(records.map((record) => record.targetSessionKey)).toEqual(routes);
    expect(privateSessionKeys(cfg)).toEqual(sessions);
    expect(resetCommit.count).toBe(0);
  });
});

it("runs /private on and off with a linked operator's own role", async () => {
  await withOpenClawTestState({ label: "private-command-operator" }, async (state) => {
    const cfg = configWithWorkspace(state.workspaceDir);
    await state.writeConfig(cfg);
    setRuntimeConfigSnapshot(cfg);
    const operator = (agents: string[]) =>
      createTestOperatorAuthority({
        profileId: "profile-1",
        scopes: ["operator.write"],
        rolePolicy: { sessionAccessCap: "write", sandboxRequired: true, agents },
      });
    const refused = params("/private on", cfg);
    refused.opts = { operatorAuthority: operator(["other"]) };
    expect((await handlePrivateCommand(refused, true))?.reply?.text).toContain(
      "Could not complete /private on: ",
    );
    expect(privateSessionKeys(cfg)).toEqual([]);

    const operatorAuthority = operator(["main"]);
    const on = params("/private on", cfg);
    on.opts = { operatorAuthority };
    await handlePrivateCommand(on, true);
    const privateKey = records[0]!.targetSessionKey;
    expect(loadSessionEntryReadOnly({ agentId: "main", sessionKey: privateKey })).toMatchObject({
      privateSession: true,
      sandbox: "required",
      createdActor: { type: "human", source: "profile", id: "profile-1" },
    });
    const off = params("/private off", cfg, { SessionKey: privateKey });
    off.sessionEntry = { sessionId: "private", updatedAt: 1, privateSession: true };
    off.opts = { operatorAuthority };
    await handlePrivateCommand(off, true);
    expect(resetMock).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ key: dmKey, operatorAuthority }),
    );
    expect(resetMock.mock.calls[0]![0].operatorRoleActor).toBeUndefined();
  });
});

it.each([
  { label: "keeps", boundAgoMs: 50 * 60_000, restored: true },
  { label: "drops", boundAgoMs: 70 * 60_000, restored: false },
])(
  "$label an earlier route's max-age deadline on /private off",
  async ({ boundAgoMs, restored }) => {
    await withOpenClawTestState({ label: "private-command-return-deadline" }, async (state) => {
      const cfg = configWithWorkspace(state.workspaceDir);
      await state.writeConfig(cfg);
      setRuntimeConfigSnapshot(cfg);
      records.push({
        bindingId: "binding-focus",
        targetSessionKey: "agent:main:focus",
        targetKind: "session",
        conversation: { channel, accountId: "default", conversationId: "user-1" },
        status: "active",
        boundAt: Date.now() - boundAgoMs,
        metadata: { maxAgeMs: 3_600_000 },
      });
      await handlePrivateCommand(
        params("/private on", cfg, { SessionKey: "agent:main:focus" }),
        true,
      );
      const off = params("/private off", cfg, { SessionKey: records[0]!.targetSessionKey });
      off.sessionEntry = { sessionId: "private", updatedAt: 1, privateSession: true };
      const reply = (await handlePrivateCommand(off, true))?.reply?.text;
      if (!restored) {
        expect(reply).toBe(
          "Private session closed and sealed. The session this conversation used before /private on has timed out, so new messages go to its usual session.",
        );
        expect(records).toEqual([]);
        return;
      }
      expect(records).toHaveLength(1);
      const remaining = records[0]!.metadata?.maxAgeMs as number;
      expect(records[0]!.targetSessionKey).toBe("agent:main:focus");
      expect(lastBind?.lifetime).toEqual({ maxAgeMs: remaining });
      expect(lastBind?.metadata).toEqual({});
      expect(remaining).toBeGreaterThan(9 * 60_000);
      expect(remaining).toBeLessThanOrEqual(10 * 60_000);
    });
  },
);

it.each([
  { label: "keeps", expiresInMs: 10 * 60_000, restored: true },
  { label: "drops", expiresInMs: -10 * 60_000, restored: false },
])(
  "$label a built-in binding's own deadline on /private off",
  async ({ expiresInMs, restored }) => {
    await withOpenClawTestState({ label: "private-command-return-ttl" }, async (state) => {
      const cfg = configWithWorkspace(state.workspaceDir);
      await state.writeConfig(cfg);
      setRuntimeConfigSnapshot(cfg);
      records.push({
        bindingId: `generic:${channel}:default::user-1`,
        targetSessionKey: "agent:main:plugin",
        targetKind: "session",
        conversation: { channel, accountId: "default", conversationId: "user-1" },
        status: "active",
        boundAt: Date.now() - 50 * 60_000,
        expiresAt: Date.now() + expiresInMs,
        metadata: { label: "plugin", idleTimeoutMs: 0 },
      });
      await handlePrivateCommand(
        params("/private on", cfg, { SessionKey: "agent:main:plugin" }),
        true,
      );
      const off = params("/private off", cfg, { SessionKey: records[0]!.targetSessionKey });
      off.sessionEntry = { sessionId: "private", updatedAt: 1, privateSession: true };
      await handlePrivateCommand(off, true);
      if (!restored) {
        expect(records).toEqual([]);
        return;
      }
      expect(records).toEqual([
        expect.objectContaining({
          targetSessionKey: "agent:main:plugin",
          metadata: { label: "plugin", idleTimeoutMs: 0 },
        }),
      ]);
      const remaining = records[0]!.expiresAt! - Date.now();
      expect(remaining).toBeGreaterThan(9 * 60_000);
      expect(remaining).toBeLessThanOrEqual(10 * 60_000);
    });
  },
);

it("returns a channel binding whose idle deadline passed while the DM was private", async () => {
  await withOpenClawTestState({ label: "private-command-return-idle" }, async (state) => {
    const cfg = configWithWorkspace(state.workspaceDir);
    await state.writeConfig(cfg);
    setRuntimeConfigSnapshot(cfg);
    records.push({
      bindingId: "binding-focus",
      targetSessionKey: "agent:main:focus",
      targetKind: "session",
      conversation: { channel, accountId: "default", conversationId: "user-1" },
      status: "active",
      boundAt: Date.now() - 50 * 60_000,
      expiresAt: Date.now() - 60_000,
      metadata: { idleTimeoutMs: 60 * 60_000, maxAgeMs: 0 },
    });
    await handlePrivateCommand(
      params("/private on", cfg, { SessionKey: "agent:main:focus" }),
      true,
    );
    const off = params("/private off", cfg, { SessionKey: records[0]!.targetSessionKey });
    off.sessionEntry = { sessionId: "private", updatedAt: 1, privateSession: true };
    expect((await handlePrivateCommand(off, true))?.reply?.text).toBe(
      "Private session closed and sealed. This conversation is back on the session it used before /private on.",
    );
    expect(records).toEqual([
      expect.objectContaining({
        targetSessionKey: "agent:main:focus",
        metadata: { idleTimeoutMs: 60 * 60_000, maxAgeMs: 0 },
      }),
    ]);
  });
});

it("refuses /private on where the private route could not be removed again", async () => {
  unbindSupported = false;
  const result = await handlePrivateCommand(params("/private on", isolatedDms), true);
  expect(result?.reply?.text).toContain("/private isn't available here");
  expect(records).toEqual([]);
});

it("stays private when the binding store reports nothing removed on /private off", async () => {
  await withOpenClawTestState({ label: "private-command-off-noop" }, async (state) => {
    const cfg = configWithWorkspace(state.workspaceDir);
    await state.writeConfig(cfg);
    setRuntimeConfigSnapshot(cfg);
    await handlePrivateCommand(params("/private on", cfg), true);
    const privateKey = records[0]!.targetSessionKey;
    unbindRemovesNothing = true;
    const off = params("/private off", cfg, { SessionKey: privateKey });
    off.sessionEntry = { sessionId: "private", updatedAt: 1, privateSession: true };
    expect((await handlePrivateCommand(off, true))?.reply?.text).toBe(
      "Could not complete /private off: the private route could not be removed. This session is still private.",
    );
    expect(resetMock).not.toHaveBeenCalled();
    expect(records.map((record) => record.targetSessionKey)).toEqual([privateKey]);
  });
});

it("restores a built-in binding without an expiry unchanged on /private off", async () => {
  await withOpenClawTestState({ label: "private-command-return-indefinite" }, async (state) => {
    const cfg = configWithWorkspace(state.workspaceDir);
    await state.writeConfig(cfg);
    setRuntimeConfigSnapshot(cfg);
    records.push({
      bindingId: `generic:${channel}:default::user-1`,
      targetSessionKey: "agent:main:plugin",
      targetKind: "session",
      conversation: { channel, accountId: "default", conversationId: "user-1" },
      status: "active",
      boundAt: Date.now() - 2 * 60 * 60_000,
      metadata: { label: "plugin", maxAgeMs: 60 * 60_000 },
    });
    await handlePrivateCommand(
      params("/private on", cfg, { SessionKey: "agent:main:plugin" }),
      true,
    );
    const off = params("/private off", cfg, { SessionKey: records[0]!.targetSessionKey });
    off.sessionEntry = { sessionId: "private", updatedAt: 1, privateSession: true };
    expect((await handlePrivateCommand(off, true))?.reply?.text).toBe(
      "Private session closed and sealed. This conversation is back on the session it used before /private on.",
    );
    expect(records).toEqual([
      expect.objectContaining({
        targetSessionKey: "agent:main:plugin",
        metadata: { label: "plugin", maxAgeMs: 60 * 60_000 },
      }),
    ]);
    expect(records[0]!.expiresAt).toBeUndefined();
  });
});

it("leaves private mode where the channel account can no longer bind the DM", async () => {
  await withOpenClawTestState({ label: "private-command-off-unbindable" }, async (state) => {
    const cfg = configWithWorkspace(state.workspaceDir);
    await state.writeConfig(cfg);
    setRuntimeConfigSnapshot(cfg);
    const off = params("/private off", cfg, { AccountId: "work" });
    off.sessionEntry = { sessionId: "private", updatedAt: 1, privateSession: true };
    expect((await handlePrivateCommand(off, true))?.reply?.text).toBe(
      "Private session closed and sealed.",
    );
  });
});

it("refuses /private on where the DM cannot be bound to a private session", async () => {
  const result = await handlePrivateCommand(
    params("/private on", isolatedDms, { AccountId: "work" }),
    true,
  );
  expect(result?.reply?.text).toBe(
    "/private isn't available here: OpenClaw can't move this conversation to a separate session. Your current session is unchanged. Use /private in a DM on a channel that supports it, such as Telegram, Discord or Matrix.",
  );
  expect(records).toHaveLength(0);
});

it("allows /private where a route binding isolates DMs under a shared-main default", async () => {
  const result = await handlePrivateCommand(params("/private", {}), true);
  expect(result?.reply?.text).toBe(
    "This session is not private. Send /private on to start a private session.",
  );
});

it("reports private state from the native menu's status choice", async () => {
  const command = buildBuiltinChatCommands().find((c) => c.key === "private");
  if (!command) {
    throw new Error("missing /private");
  }
  const menu = await resolveCommandArgMenuAsync({ command, cfg: isolatedDms });
  expect(menu?.choices.map((choice) => choice.value)).toEqual(["on", "off", "status"]);
  const result = await handlePrivateCommand(params("/private status", isolatedDms), true);
  expect(result?.reply?.text).toBe(
    "This session is not private. Send /private on to start a private session.",
  );
  expect(records).toEqual([]);
});

it("points a DM bound to the main session to its route, not to a scope that is already set", async () => {
  const result = await handlePrivateCommand(
    params("/private on", isolatedDms, { SessionKey: "agent:main:main" }),
    true,
  );
  expect(result?.reply?.text).toBe(
    "/private needs a separate DM session, and this DM is routed to a shared one. Ask the Gateway owner to route it to its own session.",
  );
  expect(records).toEqual([]);
});

it("refuses /private outside direct chats", async () => {
  const group = params("/private on", isolatedDms, { ChatType: "group" });
  group.isGroup = true;
  expect((await handlePrivateCommand(group, true))?.reply?.text).toContain("only in direct");
  expect(records).toEqual([]);
});

it("/private on starts a fresh private session bound to the DM, and off returns the DM", async () => {
  await withOpenClawTestState({ label: "private-command" }, async (state) => {
    const cfg = {
      ...isolatedDms,
      agents: { defaults: { workspace: state.workspaceDir } },
    } as OpenClawConfig;
    await state.writeConfig(cfg);
    setRuntimeConfigSnapshot(cfg);
    const storePath = resolveSessionStorePathCore(undefined, { agentId: "main" });
    await replaceSessionEntry(
      { storePath, sessionKey: dmKey },
      { sessionId: "dm-before", updatedAt: Date.now() },
    );

    const on = await handlePrivateCommand(params("/private on", cfg), true);
    expect(on?.reply?.text).toBe(
      "Started a private session. I can still use what I remember. OpenClaw's own memory features won't save what's said here, and other sessions can't search it. Shell commands, and some agent runtimes' own file tools, can still save it to files, including memory files: https://docs.openclaw.ai/concepts/private-sessions",
    );
    expect(records).toHaveLength(1);
    const privateKey = records[0]!.targetSessionKey;
    expect(privateKey).toMatch(/^agent:main:private:[0-9a-f-]{36}$/);
    expect(records[0]!.conversation).toMatchObject({ channel, conversationId: "user-1" });
    expect(records[0]!.metadata).toMatchObject({
      idleTimeoutMs: 0,
      maxAgeMs: 0,
      privateReturnSessionKey: dmKey,
    });
    expect(lastBind?.lifetime).toEqual({ idleTimeoutMs: 0, maxAgeMs: 0 });
    expect(lastBind?.metadata).not.toHaveProperty("idleTimeoutMs");
    expect(loadSessionEntryReadOnly({ storePath, sessionKey: dmKey })?.sessionId).toBe("dm-before");
    const privateEntry = loadSessionEntryReadOnly({ storePath, sessionKey: privateKey });
    expect(privateEntry?.privateSession).toBe(true);
    expect(privateEntry?.displayName).toBe("Private session");

    const status = params("/private", cfg, { SessionKey: privateKey });
    status.sessionKey = privateKey;
    status.sessionEntry = privateEntry;
    expect((await handlePrivateCommand(status, true))?.reply?.text).toContain("is private");

    const off = params("/private off", cfg, { SessionKey: privateKey });
    off.sessionKey = privateKey;
    off.sessionEntry = privateEntry;
    expect((await handlePrivateCommand(off, true))?.reply?.text).toBe(
      "Private session closed and sealed. Started a fresh normal session.",
    );
    expect(records).toEqual([]);
    expect(resetMock).toHaveBeenCalledWith(
      expect.objectContaining({ key: dmKey, reason: "new", commandSource: "telegram:private-off" }),
    );
    expect(loadSessionEntryReadOnly({ storePath, sessionKey: privateKey })?.privateSession).toBe(
      true,
    );
  });
});

it("never clears privateSession once a session row has it", async () => {
  await withOpenClawTestState({ label: "private-seal" }, async (state) => {
    const cfg = { agents: { defaults: { workspace: state.workspaceDir } } } as OpenClawConfig;
    await state.writeConfig(cfg);
    setRuntimeConfigSnapshot(cfg);
    const created = await createGatewaySession({
      cfg,
      key: "agent:main:private:seal",
      privateSession: true,
      commandSource: "test",
      creation: { via: "channel" },
    });
    expect(created.ok && created.entry.privateSession).toBe(true);
    const storePath = resolveSessionStorePathCore(undefined, { agentId: "main" });
    const target = { storePath, sessionKey: "agent:main:private:seal" };
    await replaceSessionEntry(target, {
      sessionId: "rolled-over",
      lifecycleRevision: "next",
      updatedAt: Date.now(),
    });
    expect(loadSessionEntryReadOnly(target)?.privateSession).toBe(true);
    const sealed = loadSessionEntryReadOnly(target)!;
    await replaceSessionEntry(target, { ...sealed, privateSession: undefined });
    expect(loadSessionEntryReadOnly(target)?.privateSession).toBe(true);
  });
});
