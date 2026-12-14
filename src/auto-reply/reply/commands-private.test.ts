import { afterEach, beforeEach, expect, it } from "vitest";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import { resolveSessionStorePathCore } from "../../config/sessions/paths.js";
import {
  loadSessionEntryReadOnly,
  replaceSessionEntry,
} from "../../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { createGatewaySession } from "../../gateway/session-create-service.js";
import {
  registerSessionBindingAdapterV2,
  testing,
  type SessionBindingRecord,
} from "../../infra/outbound/session-binding-service.js";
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
import { handlePrivateCommand } from "./commands-private.js";
import { buildCommandTestParams } from "./commands.test-harness.js";
import { resolveSessionResetCommand } from "./session-reset-command.js";

const channel = "telegram";
const dmKey = "agent:main:telegram:direct:user-1";
const isolatedDms = { session: { dmScope: "per-channel-peer" } } as OpenClawConfig;
const records: SessionBindingRecord[] = [];
let bindFailure: string | undefined;
let lifetimeFailure = false;
const lifecycle = new Map<string, { idleTimeoutMs?: number; maxAgeMs?: number }>();
let previousRegistry: ReturnType<typeof captureActivePluginRegistrySnapshot>;

beforeEach(() => {
  previousRegistry = captureActivePluginRegistrySnapshot();
  records.length = 0;
  bindFailure = undefined;
  lifetimeFailure = false;
  lifecycle.clear();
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
          conversationBindings: {
            setIdleTimeoutBySessionKeyAsync: async ({
              targetSessionKey,
              idleTimeoutMs,
            }: {
              targetSessionKey: string;
              idleTimeoutMs: number;
            }) =>
              records
                .filter((r) => !lifetimeFailure && r.targetSessionKey === targetSessionKey)
                .map((r) => {
                  lifecycle.set(r.targetSessionKey, {
                    ...lifecycle.get(r.targetSessionKey),
                    idleTimeoutMs,
                  });
                  return { boundAt: r.boundAt, lastActivityAt: r.boundAt, idleTimeoutMs };
                }),
            setMaxAgeBySessionKeyAsync: async ({
              targetSessionKey,
              maxAgeMs,
            }: {
              targetSessionKey: string;
              maxAgeMs: number;
            }) =>
              records
                .filter((r) => r.targetSessionKey === targetSessionKey)
                .map((r) => {
                  lifecycle.set(r.targetSessionKey, {
                    ...lifecycle.get(r.targetSessionKey),
                    maxAgeMs,
                  });
                  return { boundAt: r.boundAt, lastActivityAt: r.boundAt, maxAgeMs };
                }),
          },
        },
      },
    ]),
  );
  const resolve = (ref: { conversationId: string }) =>
    records.find((record) => record.conversation.conversationId === ref.conversationId) ?? null;
  registerSessionBindingAdapterV2({
    version: 2,
    channel,
    accountId: "default",
    capabilities: { placements: ["current"] },
    assertCurrent() {},
    listBySession: (key) => records.filter((r) => r.targetSessionKey === key),
    listBySessionAsync: async (key) => records.filter((r) => r.targetSessionKey === key),
    resolveByConversation: resolve,
    resolveByConversationAsync: async (ref) => resolve(ref),
    inspectByConversationAsync: async (ref) => resolve(ref),
    inspectByConversationsAsync: async (refs) => ({
      bindings: refs.map(resolve),
      assertCurrent() {},
    }),
    touchAsync: async () => {},
    bind: async (input) => {
      input.assertCurrent?.();
      if (bindFailure) {
        throw new Error(bindFailure);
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
        metadata: input.metadata,
      };
      records.push(record);
      return record;
    },
    unbind: async (input) => {
      const removed = records.filter((r) => r.bindingId === input.bindingId);
      records.splice(0, records.length, ...records.filter((r) => r.bindingId !== input.bindingId));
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

function resetCommand(
  body: string,
  cfg: OpenClawConfig,
  isGroup = false,
  sessionKey?: string,
  ctx: Partial<MsgContext> = {},
  commandsAuthorized = true,
) {
  return resolveSessionResetCommand({
    ctx: {
      Body: body,
      CommandBody: body,
      SessionKey: sessionKey,
      Provider: channel,
      Surface: channel,
      ChatType: "direct",
      OriginatingChannel: channel,
      OriginatingTo: "user-1",
      From: "user-1",
      To: "user-1",
      ...ctx,
    } as MsgContext,
    cfg,
    agentId: "main",
    isGroup,
    commandText: body,
    rawText: body,
    resetTriggers: ["/new", "/reset"],
    resetAuthorized: true,
    commandsAuthorized,
  });
}

it("registers /private as a reserved built-in command", () => {
  expect(buildBuiltinChatCommands().find((c) => c.key === "private")).toMatchObject({
    nativeName: "private",
    textAliases: ["/private"],
  });
  expect(isReservedCommandName("private")).toBe(true);
});

it("rolls the routed DM session over for /private on and off only where DMs are isolated", () => {
  expect(resetCommand("/private on", isolatedDms).matchedResetTriggerLower).toBe("/private on");
  expect(resetCommand("/private off", isolatedDms).matchedResetTriggerLower).toBe("/private off");
  expect(resetCommand("/private", isolatedDms).matchedResetTriggerLower).toBeUndefined();
  expect(resetCommand("/private on", {}).matchedResetTriggerLower).toBeUndefined();
  expect(resetCommand("/private on", isolatedDms, true).matchedResetTriggerLower).toBeUndefined();
});

it("does not roll the session over for a text /private where text commands are off", () => {
  const textOff = { ...isolatedDms, commands: { text: false } } as OpenClawConfig;
  const resolve = (CommandSource?: "native") =>
    resolveSessionResetCommand({
      ctx: {
        Body: "/private on",
        Provider: channel,
        Surface: channel,
        ChatType: "direct",
        OriginatingTo: "user-1",
        To: "user-1",
        CommandSource,
      } as MsgContext,
      cfg: textOff,
      agentId: "main",
      isGroup: false,
      commandText: "/private on",
      rawText: "/private on",
      resetTriggers: ["/new", "/reset"],
      resetAuthorized: true,
      commandsAuthorized: true,
    }).matchedResetTriggerLower;
  expect(resolve()).toBeUndefined();
  expect(resolve("native")).toBe("/private on");
});

it("refuses /private off without ending a session that is not private", async () => {
  const result = await handlePrivateCommand(params("/private off", isolatedDms), true);
  expect(result?.reply?.text).toBe(
    "This session is not private. Send /private on to start a private session.",
  );
});

it("rolls the routed DM session over for a /private toggle typed with extra spaces", () => {
  expect(resetCommand("/private  on", isolatedDms).matchedResetTriggerLower).toBe("/private on");
  expect(resetCommand("/private   OFF ", isolatedDms).matchedResetTriggerLower).toBe(
    "/private off",
  );
  expect(resetCommand("/private on now", isolatedDms).matchedResetTriggerLower).toBeUndefined();
});

it("does not roll the session over for /private from a sender with only reset permission", () => {
  expect(
    resetCommand("/private on", isolatedDms, false, undefined, {}, false).matchedResetTriggerLower,
  ).toBeUndefined();
});

it("tells the sender how to check the result when a private switch fails partway", async () => {
  await withOpenClawTestState({ label: "private-command-failure" }, async (state) => {
    const cfg = {
      ...isolatedDms,
      agents: { defaults: { workspace: state.workspaceDir } },
    } as OpenClawConfig;
    await state.writeConfig(cfg);
    setRuntimeConfigSnapshot(cfg);
    bindFailure = "binding store unavailable";
    const result = await handlePrivateCommand(params("/private on", cfg), true);
    expect(result?.reply?.text).toBe(
      "Could not complete /private on: binding store unavailable. Send /private status to check whether this session is private before you continue.",
    );
  });
});

it("removes the new binding when the private binding's lifetime cannot be kept", async () => {
  await withOpenClawTestState({ label: "private-command-lifetime" }, async (state) => {
    const cfg = {
      ...isolatedDms,
      agents: { defaults: { workspace: state.workspaceDir } },
    } as OpenClawConfig;
    await state.writeConfig(cfg);
    setRuntimeConfigSnapshot(cfg);
    lifetimeFailure = true;
    const result = await handlePrivateCommand(params("/private on", cfg), true);
    expect(result?.reply?.text).toContain("Could not complete /private on");
    expect(records).toEqual([]);
  });
});

it("leaves private mode where the channel account can no longer bind the DM", async () => {
  expect(
    resetCommand("/private off", isolatedDms, false, undefined, { AccountId: "work" })
      .matchedResetTriggerLower,
  ).toBe("/private off");
  await withOpenClawTestState({ label: "private-command-off-unbindable" }, async (state) => {
    const cfg = {
      ...isolatedDms,
      agents: { defaults: { workspace: state.workspaceDir } },
    } as OpenClawConfig;
    await state.writeConfig(cfg);
    setRuntimeConfigSnapshot(cfg);
    const off = params("/private off", cfg, { AccountId: "work" });
    off.sessionEntry = { sessionId: "private", updatedAt: 1, privateSession: true };
    expect((await handlePrivateCommand(off, true))?.reply?.text).toBe(
      "Private session closed and sealed. Started a fresh normal session.",
    );
  });
});

it("refuses a /private switch with more text after the mode, as the reset does", async () => {
  const body = "/private on\nplease keep this separate";
  expect(resetCommand(body, isolatedDms).matchedResetTriggerLower).toBeUndefined();
  const result = await handlePrivateCommand(params(body, isolatedDms), true);
  expect(result?.reply?.text).toBe("To switch, send /private on as the whole message.");
  expect(records).toHaveLength(0);
});

it("does not roll the session over where the DM cannot be bound to a private session", async () => {
  expect(
    resetCommand("/private on", isolatedDms, false, undefined, { AccountId: "work" })
      .matchedResetTriggerLower,
  ).toBeUndefined();
  const result = await handlePrivateCommand(
    params("/private on", isolatedDms, { AccountId: "work" }),
    true,
  );
  expect(result?.reply?.text).toBe("/private is unavailable in this conversation.");
  expect(records).toHaveLength(0);
});

it("decides the shared-main refusal from the session the DM routed to", () => {
  expect(resetCommand("/private on", {}, false, dmKey).matchedResetTriggerLower).toBe(
    "/private on",
  );
  expect(
    resetCommand("/private on", isolatedDms, false, "agent:main:main").matchedResetTriggerLower,
  ).toBeUndefined();
});

it("allows /private where a route binding isolates DMs under a shared-main default", async () => {
  const result = await handlePrivateCommand(params("/private", {}), true);
  expect(result?.reply?.text).toBe(
    "This session is not private. Send /private on to start a private session.",
  );
});

it("reports private state from the native menu's status choice without rolling the session", async () => {
  const command = buildBuiltinChatCommands().find((c) => c.key === "private");
  if (!command) {
    throw new Error("missing /private");
  }
  const menu = await resolveCommandArgMenuAsync({ command, cfg: isolatedDms });
  expect(menu?.choices.map((choice) => choice.value)).toEqual(["on", "off", "status"]);
  expect(resetCommand("/private status", isolatedDms).matchedResetTriggerLower).toBeUndefined();
  const result = await handlePrivateCommand(params("/private status", isolatedDms), true);
  expect(result?.reply?.text).toBe(
    "This session is not private. Send /private on to start a private session.",
  );
  expect(records).toEqual([]);
});

it("refuses /private where DMs share the main session", async () => {
  const result = await handlePrivateCommand(
    params("/private on", isolatedDms, { SessionKey: "agent:main:main" }),
    true,
  );
  expect(result?.reply?.text).toBe(
    "/private needs a separate DM session. Ask the Gateway owner to set `session.dmScope` to `per-channel-peer`.",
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

    const on = await handlePrivateCommand(params("/private on", cfg), true);
    expect(on?.reply?.text).toBe(
      "Started a private session. I can still use what I remember, but OpenClaw won't save anything said here to memory or let other sessions search it. Shell commands can still write files, and a few other paths aren't covered: https://docs.openclaw.ai/concepts/session#private-dm-sessions",
    );
    expect(records).toHaveLength(1);
    const privateKey = records[0]!.targetSessionKey;
    expect(privateKey).toMatch(/^agent:main:private:[0-9a-f-]{36}$/);
    expect(records[0]!.conversation).toMatchObject({ channel, conversationId: "user-1" });
    expect(records[0]!.metadata).toMatchObject({ idleTimeoutMs: 0, maxAgeMs: 0 });
    expect(lifecycle.get(privateKey)).toEqual({ idleTimeoutMs: 0, maxAgeMs: 0 });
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
