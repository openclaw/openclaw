import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import {
  mintMessageActionTurnCapability,
  resolveMessageActionTurnAuthorization,
  revokeMessageActionTurnCapability,
} from "../../gateway/message-action-turn-capability.js";
import { getPluginInstance } from "../../plugins/plugin-instance-scope.js";
import { projectPluginContributions } from "../../plugins/registry-contributions.js";
import { markPluginRecordBorrowed, revokePluginRecord } from "../../plugins/registry-lifecycle.js";
import { createTestPluginRegistry } from "../../plugins/registry-runtime.test-helpers.js";
import { createEmptyPluginRegistry } from "../../plugins/registry.js";
import { resetPluginRuntimeStateForTest, setActivePluginRegistry } from "../../plugins/runtime.js";
import { withPluginRuntimeRegistryScope } from "../../plugins/runtime/gateway-request-scope.js";
import { withPluginRuntimeGenerationRegistryScope } from "../../plugins/runtime/generation-state.js";
import { createPluginRecord } from "../../plugins/status.test-fixtures.js";
import {
  captureChannelReadAuthority,
  withChannelReadAuthority,
} from "../../shared/channel-read-authority.js";
import {
  createChannelTestPluginBase,
  createTestRegistry,
} from "../../test-utils/channel-plugins.js";
import * as bundled from "./bundled.js";
import {
  dispatchChannelMessageAction,
  prepareExternalMessageActionTargetForResolution,
  shouldDeferExternalMessageActionTargetResolution,
} from "./message-action-dispatch.js";
import type { ChannelMessageActionContext, ChannelPlugin } from "./types.public.js";

const receipt = { content: [{ type: "text" as const, text: "delivered" }], details: { ok: true } };
const inactiveRead = "Plugin configured-reader was reloaded during the read. Retry the action.";
const exactConversation = "exact current conversation";
const noCurrentContext = { requesterAccountId: undefined, toolContext: undefined };
type Context = Parameters<typeof dispatchChannelMessageAction>[0];
type Actions = NonNullable<ChannelPlugin["actions"]>;

function expectDelivery(request: ReturnType<typeof dispatchChannelMessageAction>, error?: string) {
  return error ? expect(request).rejects.toThrow(error) : expect(request).resolves.toBe(receipt);
}

function scopedReader(read: boolean) {
  const base = createChannelTestPluginBase({ id: "scoped-delivery" });
  const handleRootAction = vi.fn(async (_ctx: ChannelMessageActionContext) => receipt);
  const handleScopedAction = vi.fn(async () => receipt);
  const registryFor = (origin: "config" | "bundled", handleAction?: typeof handleRootAction) => {
    const actions = handleAction && { handleAction, providerOwnedReadGates: read || undefined };
    return createTestRegistry([
      { pluginId: origin, source: origin, origin, plugin: { ...base, actions } },
    ]);
  };
  setActivePluginRegistry(registryFor("bundled", handleRootAction));
  const registry = registryFor("config", read ? handleScopedAction : undefined);
  const dispatch = (overrides: Partial<Context> = {}) =>
    dispatchChannelMessageAction({
      cfg: {},
      channel: base.id,
      action: read ? "read" : "send",
      params: read ? { to: "recipient" } : { to: "recipient", message: "hello" },
      ...overrides,
    });
  return { registry, dispatch, handleRootAction, handleScopedAction, channel: base.id };
}

function pauseRead(fixture: Pick<ReturnType<typeof registerOfficial>, "handleAction">) {
  const resume = createDeferred();
  const entered = createDeferred();
  const nextRequest = vi.fn();
  fixture.handleAction.mockImplementation(async () => {
    entered.resolve();
    const assertCurrent = captureChannelReadAuthority();
    expect(assertCurrent).toBeTypeOf("function");
    await resume.promise;
    assertCurrent?.();
    nextRequest();
    return receipt;
  });
  return { resume, entered, nextRequest };
}

afterEach(() => {
  resetPluginRuntimeStateForTest();
  vi.restoreAllMocks();
});

describe("agent-authored controls", () => {
  it("marks direct Gateway message actions once, round-tripping an authored mark", async () => {
    const { dispatch, handleRootAction } = scopedReader(false);
    const buttons = (value: string) => ({
      blocks: [{ type: "buttons", buttons: [{ label: "A", action: { type: "callback", value } }] }],
    });
    for (const value of ["pick:a", "::pick:a"]) {
      await dispatch({ params: { to: "recipient", message: "hi", presentation: buttons(value) } });
    }
    expect(handleRootAction.mock.calls.map(([ctx]) => ctx.params.presentation)).toEqual([
      buttons("::pick:a"),
      buttons("::::pick:a"),
    ]);
  });

  it("sanitizes thread-reply captions on direct plugin dispatch without mutating caller params", async () => {
    const { dispatch, handleRootAction } = scopedReader(false);
    const fenced = 'Example:\n```text\n[tool:read] {"path":"sample.txt"}\n```';
    const citation = {
      to: "recipient",
      caption: "v2026.5.20 note \ue200cite\ue202turn2view0\ue201",
    };
    const toolOnly = { to: "recipient", caption: '[tool:read] {"path":"sample.txt"}' };
    const mixedCode = { to: "recipient", caption: `${fenced}\n[tool:read] {"path":"drop.txt"}` };
    await dispatch({ action: "thread-reply", params: citation });
    await dispatch({ action: "thread-reply", params: toolOnly });
    await dispatch({ action: "thread-reply", params: mixedCode });
    expect(handleRootAction.mock.calls.map(([ctx]) => ctx.params.caption)).toEqual([
      "v2026.5.20 note",
      "",
      `${fenced}\n`,
    ]);
    expect(citation.caption).toContain("turn2view0");
    expect(toolOnly.caption).toContain("[tool:read]");
    expect(mixedCode.caption).toContain("drop.txt");
  });
});

describe("message action registration ownership", () => {
  it("does not borrow a missing scoped action capability", async () => {
    const fixture = scopedReader(false);
    expect(
      await withPluginRuntimeRegistryScope(fixture.registry, () => fixture.dispatch()),
    ).toBeNull();
    expect(fixture.handleRootAction).not.toHaveBeenCalled();
  });
  it("keeps scoped channel read authority external beside a bundled same-id registration", async () => {
    const fixture = scopedReader(true);
    await withPluginRuntimeRegistryScope(fixture.registry, async () => {
      await expect(fixture.dispatch({ conversationReadOrigin: "delegated" })).rejects.toThrow(
        "requires the exact current conversation and account",
      );
      expect(fixture.handleScopedAction).not.toHaveBeenCalled();
      expect(fixture.handleRootAction).not.toHaveBeenCalled();
      expect(await fixture.dispatch({ conversationReadOrigin: "direct-operator" })).toBe(receipt);
      expect(
        await fixture.dispatch({
          conversationReadOrigin: "delegated",
          accountId: "ops",
          requesterAccountId: "ops",
          toolContext: { currentChannelProvider: fixture.channel, currentChannelId: "recipient" },
        }),
      ).toBe(receipt);
      expect(fixture.handleScopedAction).toHaveBeenCalledTimes(2);
      expect(fixture.handleRootAction).not.toHaveBeenCalled();
    });
  });
});

function registerOfficial(
  options: {
    trusted?: boolean;
    origin?: "global" | "bundled";
    fenced?: boolean;
    readActions?: Actions["readAuthorityActions"];
    gates?: Actions["providerOwnedReadGates"];
    activate?: boolean;
    actions?: Omit<Actions, "handleAction">;
  } = {},
) {
  const owner = createTestPluginRegistry();
  const record = createPluginRecord({
    id: "official-reader",
    origin: options.origin ?? "global",
    trustedOfficialInstall: options.trusted ?? true,
  });
  const handleAction = vi.fn(async (_ctx: ChannelMessageActionContext) => receipt);
  const plugin: ChannelPlugin = {
    ...createChannelTestPluginBase({ id: "configured-reader" }),
    actions: {
      ...(options.actions ?? {
        describeMessageTool: () => ({ actions: ["read", "search"] }),
        providerOwnedReadGates: options.gates ?? true,
        readAuthorityActions:
          options.fenced === false ? undefined : (options.readActions ?? ["read", "search"]),
      }),
      handleAction,
    },
  };
  owner.registry.plugins.push(record);
  const register = () =>
    owner.createApi(record, { config: {}, registrationMode: "full" }).registerChannel({ plugin });
  register();
  if (options.activate !== false) {
    setActivePluginRegistry(owner.registry);
  }
  const context: ChannelMessageActionContext = {
    cfg: {},
    channel: plugin.id,
    action: "read",
    params: { channelId: "other" },
    accountId: "default",
    requesterAccountId: "default",
    conversationReadOrigin: "delegated",
    toolContext: { currentChannelProvider: plugin.id, currentChannelId: "current" },
  };
  const dispatch = (overrides: Partial<Context> = {}) =>
    dispatchChannelMessageAction({ ...context, ...overrides });
  const prepare = (overrides: Partial<Context> = {}) =>
    prepareExternalMessageActionTargetForResolution({ ...context, ...overrides });
  const deny = async (overrides: Partial<Context> = {}, error = exactConversation) => {
    await expectDelivery(dispatch(overrides), error);
    expect(handleAction).not.toHaveBeenCalled();
  };
  return { owner, record, plugin, handleAction, register, context, dispatch, prepare, deny };
}

describe("official plugin read-only authority", () => {
  it.each([
    ["download-file", undefined],
    ["react", ["react"]],
  ] as const)("does not broaden %s authority", async (action, readActions) => {
    const fixture = registerOfficial({ readActions });
    await fixture.deny({ action });
  });

  it("admits a dashboard read without promoting its origin or replacing native context", async () => {
    const fixture = registerOfficial();
    const assertDashboardReadCurrent = vi.fn();
    const context = {
      ...fixture.context,
      ...noCurrentContext,
      assertDirectAdapterHandoff: vi.fn(),
    };
    await expect(fixture.prepare(context)).rejects.toThrow(
      "requires current provider and account context",
    );
    const authorized = {
      ...context,
      messageActionAuthorization: { assertDashboardReadCurrent },
    };
    expect((await fixture.prepare(authorized)).params).toBe(context.params);
    await expect(fixture.dispatch(authorized)).resolves.toBe(receipt);
    expect(assertDashboardReadCurrent).toHaveBeenCalled();
    const delivered = fixture.handleAction.mock.calls[0]?.[0];
    expect(delivered).toMatchObject({ conversationReadOrigin: "delegated" });
    expect(delivered).not.toHaveProperty("messageActionAuthorization");
    await expect(
      fixture.dispatch({
        ...authorized,
        requesterAccountId: "another-account",
        toolContext: fixture.context.toolContext,
      }),
    ).rejects.toThrow("requires current provider and account context");
    assertDashboardReadCurrent.mockImplementation(() => {
      throw new Error("dashboard admission closed");
    });
    await expect(fixture.dispatch(authorized)).rejects.toThrow("dashboard admission closed");
    expect(fixture.handleAction).toHaveBeenCalledOnce();
  });

  it.each([
    { trusted: false },
    { fenced: false },
    { gates: ["search"] as const },
    { readActions: ["search"] as const },
  ])("does not accept an untrusted, legacy, or undeclared read (%j)", async (options) => {
    const fixture = registerOfficial(options);
    Object.assign(fixture.plugin, { trustedOfficialInstall: true });
    fixture.context.params.trustedOfficialInstall = true;
    await expect(fixture.prepare()).rejects.toThrow(exactConversation);
    await fixture.deny();
    await fixture.deny({
      ...noCurrentContext,
      messageActionAuthorization: { assertDashboardReadCurrent: vi.fn() },
    });
    expect(await fixture.dispatch({ params: { to: "current" } })).toBe(receipt);
    expect(await fixture.dispatch({ conversationReadOrigin: "direct-operator" })).toBe(receipt);
  });

  it.each([
    { requesterAccountId: "other-account" },
    { requesterAccountId: undefined },
    { toolContext: undefined },
    { toolContext: { currentChannelProvider: "other-provider", currentChannelId: "current" } },
  ])("retains originating provider/account context (%j)", async (mismatch) => {
    const fixture = registerOfficial();
    await fixture.deny(mismatch, "current provider and account context");
  });

  it.each([false, true])("does not borrow root authority (has channel=%s)", async (hasChannel) => {
    const scope = registerOfficial({ trusted: false, activate: false });
    if (!hasChannel) {
      scope.owner.registry.channels.splice(0);
    }
    const root = registerOfficial();
    await withPluginRuntimeRegistryScope(scope.owner.registry, async () => {
      await root.deny();
    });
    expect(scope.handleAction).not.toHaveBeenCalled();
    expect(await root.dispatch()).toBe(receipt);
  });

  it.each([
    { change: "reactivate", origin: "global" },
    { change: "adopt", origin: "bundled" },
  ] as const)("retains $origin reads across $change", async ({ change, origin }) => {
    const fixture = registerOfficial({ origin, trusted: origin !== "bundled" });
    const { resume, entered, nextRequest } = pauseRead(fixture);
    const read = fixture.dispatch();
    await entered.promise;
    if (change === "adopt") {
      const next = createEmptyPluginRegistry();
      next.plugins.push(fixture.record);
      projectPluginContributions(fixture.owner.registry, fixture.record, next);
      setActivePluginRegistry(next);
    } else {
      setActivePluginRegistry(fixture.owner.registry);
    }
    resume.resolve();
    await expect(read).resolves.toBe(receipt);
    expect(nextRequest).toHaveBeenCalledOnce();
    await expect(fixture.dispatch()).resolves.toBe(receipt);
    expect(nextRequest).toHaveBeenCalledTimes(2);
  });

  it("preserves bundled provider-owned admission with a live read fence", async () => {
    const fixture = registerOfficial({ origin: "bundled", trusted: false });
    let retained: (() => void) | undefined;
    fixture.handleAction.mockImplementation(async () => {
      retained = captureChannelReadAuthority();
      return receipt;
    });
    expect(await fixture.dispatch(noCurrentContext)).toBe(receipt);
    expect(retained).toBeTypeOf("function");
    expect(retained).toThrow("Channel read ended. Retry the action.");
  });

  it.each(["artifact", "scope"] as const)("fences bundled %s fallbacks", async (fallback) => {
    const fixture = registerOfficial({ origin: "bundled", trusted: false });
    if (fallback === "artifact") {
      setActivePluginRegistry(createTestRegistry([]));
      vi.spyOn(bundled, "getBundledChannelPlugin").mockReturnValue(fixture.plugin);
    }
    const assertDenied = async () => {
      expect(shouldDeferExternalMessageActionTargetResolution(fixture.context)).toBe(true);
      await expect(fixture.prepare()).rejects.toThrow(inactiveRead);
      await fixture.deny({}, inactiveRead);
      expect(await fixture.dispatch({ conversationReadOrigin: "direct-operator" })).toBe(receipt);
    };
    if (fallback === "scope") {
      await withPluginRuntimeRegistryScope(createTestRegistry([]), assertDenied);
    } else {
      await assertDenied();
    }
  });

  it.each<[string, (fixture: ReturnType<typeof registerOfficial>) => void]>([
    ["replace", () => setActivePluginRegistry(createTestRegistry([]))],
    ["disable", ({ record }) => Object.assign(record, { enabled: false })],
    ["remove", ({ owner }) => owner.registry.plugins.splice(0)],
    ["revoke", ({ owner, record }) => revokePluginRecord(owner.registry, record)],
    ["reregister", ({ register }) => register()],
  ])("fences subsequent I/O and results after %s", async (_change, invalidate) => {
    const fixture = registerOfficial();
    const { resume, entered, nextRequest } = pauseRead(fixture);
    const read = fixture.dispatch();
    const rejected = expect(read).rejects.toThrow(inactiveRead);
    await entered.promise;
    invalidate(fixture);
    resume.resolve();
    await rejected;
    expect(nextRequest).not.toHaveBeenCalled();
  });

  it("does not refresh a captured route's authority after awaited target resolution", async () => {
    const first = registerOfficial();
    const prepared = await first.prepare();
    let replacement: ReturnType<typeof registerOfficial> | undefined;
    await expect(
      withChannelReadAuthority(prepared.assertReadAuthorityCurrent, async () => {
        await Promise.resolve();
        replacement = registerOfficial();
        return await replacement.dispatch();
      }),
    ).rejects.toThrow(inactiveRead);
    expect(first.handleAction).not.toHaveBeenCalled();
    expect(replacement?.handleAction).not.toHaveBeenCalled();
  });
});

function registerWriter(
  options: {
    trusted?: boolean;
    origin?: "global" | "bundled";
    writes?: Actions["writeAuthorityActions"];
  } = {},
) {
  const fixture = registerOfficial({
    ...options,
    actions: {
      describeMessageTool: () => ({ actions: ["channel-edit"] }),
      writeAuthorityActions: options.writes ?? ["channel-edit"],
    },
  });
  const source = new AbortController();
  const context: Context = {
    cfg: fixture.context.cfg,
    channel: fixture.plugin.id,
    action: "channel-edit",
    params: { channelId: "fixture", topic: "new topic" },
    accountId: "default",
    senderIsOwner: false,
    messageActionAuthorization: {
      scheduled: {
        policy: { version: 1, mode: "trusted" },
        assertCurrent: () => source.signal.throwIfAborted(),
      },
    },
  };
  return { ...fixture, source, context };
}

function registerScopedEditor() {
  const fixture = registerOfficial({
    actions: {
      describeMessageTool: () => ({ actions: ["edit", "delete"] }),
      writeAuthorityActions: ["edit", "delete"],
      providerOwnedReadGates: ["edit", "delete"],
    },
  });
  const targets = [
    { channel: fixture.plugin.id, accountId: "default", target: "room-a:topic:1", messageId: "42" },
    { channel: fixture.plugin.id, accountId: "default", target: "room-b:topic:1", messageId: "73" },
  ];
  const source = new AbortController();
  const owner = new AbortController();
  const identity = {
    agentId: "main",
    runId: "scheduled-edit-run",
    sessionKey: "agent:main:cron:edit",
  };
  const token = mintMessageActionTurnCapability({
    ...identity,
    requesterAccountId: "default",
    scheduled: {
      policy: {
        version: 1,
        mode: "account",
        ownerSessionKey: "agent:main:owner",
        ownerAccountId: "default",
        ownerOrigin: { kind: "external", channel: fixture.plugin.id },
      },
      assertCurrent: () => source.signal.throwIfAborted(),
      messageEdits: { targets, assertOwnerCurrent: () => owner.signal.throwIfAborted() },
    },
  });
  onTestFinished(() => {
    revokeMessageActionTurnCapability(token);
  });
  const authorization = resolveMessageActionTurnAuthorization({ ...identity, token });
  const context: Context = {
    cfg: {},
    channel: fixture.plugin.id,
    action: "edit",
    params: { to: "room-a:topic:1", messageId: "42", message: "Shared prepared text" },
    accountId: "default",
    requesterAccountId: "default",
    senderIsOwner: false,
    messageActionAuthorization: authorization,
  };
  fixture.handleAction.mockImplementation(async (ctx) => {
    if (typeof ctx.params.to !== "string" || typeof ctx.params.messageId !== "string") {
      throw new Error("Missing provider target");
    }
    if (!ctx.assertScheduledMessageEdit) {
      throw new Error("No explicit scheduled edit scope");
    }
    ctx.assertScheduledMessageEdit({ target: ctx.params.to, messageId: ctx.params.messageId });
    ctx.assertDirectAdapterHandoff?.();
    return receipt;
  });
  return { ...fixture, targets, source, owner, token, context };
}

describe("scheduled exact edit scope", () => {
  it.each([
    { targets: [] },
    { targets: [{ channel: "other", accountId: "other", target: "other", messageId: "99" }] },
  ])(
    "preserves independent trusted edits with saved targets %j",
    async ({ targets }) => {
      const fixture = registerScopedEditor();
      const assertOwnerCurrent = vi.fn(() => {
        throw new Error("edit grant owner unavailable");
      });
      fixture.context.messageActionAuthorization = {
        scheduled: {
          ...fixture.context.messageActionAuthorization!.scheduled!,
          policy: { version: 1, mode: "trusted" },
          messageEdits: { targets, assertOwnerCurrent },
        },
      };
      fixture.handleAction.mockImplementation(async (context) => {
        expect(context.conversationReadOrigin).toBe("direct-operator");
        expect(context.assertScheduledMessageEdit).toBeUndefined();
        return receipt;
      });
      await expectDelivery(dispatchChannelMessageAction(fixture.context));
      expect(fixture.handleAction).toHaveBeenCalledOnce();
      expect(assertOwnerCurrent).not.toHaveBeenCalled();
    },
  );

  it("still refuses a delegated account edit with an empty saved scope", async () => {
    const fixture = registerScopedEditor();
    fixture.context.messageActionAuthorization = {
      scheduled: {
        ...fixture.context.messageActionAuthorization!.scheduled!,
        messageEdits: { targets: [], assertOwnerCurrent: () => {} },
      },
    };
    await expect(dispatchChannelMessageAction(fixture.context)).rejects.toThrow(
      "outside this job's explicit messageEditTargets",
    );
  });

  it("keeps two exact targets delegated without inventing a current conversation and closes the capability", async () => {
    const fixture = registerScopedEditor();
    let retained: ChannelMessageActionContext["assertScheduledMessageEdit"];
    const provider = fixture.handleAction.getMockImplementation()!;
    fixture.handleAction.mockImplementation(async (ctx) => {
      retained = ctx.assertScheduledMessageEdit;
      expect(ctx.conversationReadOrigin).toBe("delegated");
      expect(ctx.senderIsOwner).toBe(false);
      expect(ctx.toolContext).toBeUndefined();
      expect(ctx).not.toHaveProperty("messageActionAuthorization");
      return provider(ctx);
    });
    for (const target of fixture.targets) {
      await expectDelivery(
        dispatchChannelMessageAction({
          ...fixture.context,
          params: { ...fixture.context.params, to: target.target, messageId: target.messageId },
        }),
      );
    }
    expect(fixture.handleAction).toHaveBeenCalledTimes(2);
    expect(() => retained?.({ target: "room-b:topic:1", messageId: "73" })).toThrow(
      "invocation ended",
    );
  });

  it.each([
    { accountId: "other" },
    { params: { to: "room-c:topic:1", messageId: "42" } },
    { params: { to: "room-a:topic:2", messageId: "42" } },
    { params: { to: "room-a:topic:1", messageId: "99" } },
    { params: { to: "room-b:topic:1", messageId: "42" } },
  ])("rejects requests outside the account and exact message scope: %j", async (mismatch) => {
    const fixture = registerScopedEditor();
    await expect(dispatchChannelMessageAction({ ...fixture.context, ...mismatch })).rejects.toThrow(
      "accountId" in mismatch
        ? "another creator account"
        : "outside this job's explicit messageEditTargets",
    );
  });

  it("does not accept target additions from model params or a retained mutable target list", async () => {
    const fixture = registerScopedEditor();
    const extra = {
      channel: fixture.plugin.id,
      accountId: "default",
      target: "extra",
      messageId: "99",
    };
    fixture.targets.push(extra);
    await expect(
      dispatchChannelMessageAction({
        ...fixture.context,
        params: { to: "extra", messageId: "99", messageEditTargets: fixture.targets },
      }),
    ).rejects.toThrow("outside this job's explicit messageEditTargets");
    await expect(
      dispatchChannelMessageAction({ ...fixture.context, action: "delete" }),
    ).rejects.toThrow("No explicit scheduled edit scope");
  });

  it.each(["job revoked", "run cancelled", "owner revoked", "capability revoked"] as const)(
    "stops a queued provider request after %s",
    async (reason) => {
      const fixture = registerScopedEditor();
      const entered = createDeferred();
      const resume = createDeferred();
      const submit = vi.fn();
      fixture.handleAction.mockImplementation(async (ctx) => {
        ctx.assertScheduledMessageEdit?.({ target: "room-a:topic:1", messageId: "42" });
        entered.resolve();
        await resume.promise;
        ctx.assertDirectAdapterHandoff?.();
        submit();
        return receipt;
      });
      const pending = dispatchChannelMessageAction(fixture.context);
      const denied = expect(pending).rejects.toThrow(
        reason === "capability revoked" ? "turn capability is no longer active" : reason,
      );
      await entered.promise;
      if (reason === "owner revoked") {
        fixture.owner.abort(new Error(reason));
      } else if (reason === "capability revoked") {
        revokeMessageActionTurnCapability(fixture.token);
      } else {
        fixture.source.abort(new Error(reason));
      }
      resume.resolve();
      await denied;
      expect(submit).not.toHaveBeenCalled();
    },
  );
});

describe("scheduled message write declaration", () => {
  it.each([
    ["global", undefined],
    ["bundled", undefined],
    ["global", "provider rejected edit"],
  ] as const)(
    "projects declared %s writes and closes completed callbacks (error=%s)",
    async (origin, error) => {
      const fixture = registerWriter({ origin, trusted: origin === "global" });
      let retained: (() => void) | undefined;
      fixture.handleAction.mockImplementation(async (context) => {
        retained = context.assertDirectAdapterHandoff;
        retained?.();
        if (error) {
          throw new Error(error);
        }
        return receipt;
      });
      await expectDelivery(dispatchChannelMessageAction(fixture.context), error);
      const received = fixture.handleAction.mock.calls[0]?.[0];
      expect(received?.senderIsOwner).toBe(true);
      expect(received?.toolContext).toBeUndefined();
      expect(received?.requesterSenderId).toBeUndefined();
      expect(received).not.toHaveProperty("messageActionAuthorization");
      expect(fixture.context.senderIsOwner).toBe(false);
      expect(fixture.source.signal.aborted).toBe(false);
      expect(retained).toBeTypeOf("function");
      expect(retained).toThrow("invocation ended. Retry the action.");
    },
  );

  it.each([
    { name: "untrusted registration", options: { trusted: false }, emptyScope: false },
    { name: "undeclared action", options: { writes: ["read"] }, emptyScope: false },
    { name: "empty scope", options: {}, emptyScope: true },
  ] satisfies {
    name: string;
    options: Parameters<typeof registerWriter>[0];
    emptyScope: boolean;
  }[])("rejects $name regardless of forged action arguments", async ({ options, emptyScope }) => {
    const fixture = registerWriter(options);
    fixture.context.params.writeAuthorityActions = ["channel-edit"];
    fixture.context.params.trustedOfficialInstall = true;
    fixture.context.params.senderIsOwner = true;
    const run = () =>
      expect(dispatchChannelMessageAction(fixture.context)).rejects.toThrow(
        "write authorization support",
      );
    if (emptyScope) {
      await withPluginRuntimeRegistryScope(createTestRegistry([]), run);
    } else {
      await run();
    }
    expect(fixture.handleAction).not.toHaveBeenCalled();
  });

  it("refuses a channel settings edit from an agent-created automation with a next step", async () => {
    const fixture = registerWriter();
    fixture.context.messageActionAuthorization = {
      scheduled: {
        policy: {
          version: 1,
          mode: "account",
          ownerSessionKey: "agent:main:configured-reader:channel:ops",
          ownerAccountId: "default",
          ownerOrigin: { kind: "external", channel: fixture.plugin.id },
        },
        assertCurrent: () => fixture.source.signal.throwIfAborted(),
      },
    };
    await expect(dispatchChannelMessageAction(fixture.context)).rejects.toThrow(
      "OpenClaw did not edit the configured-reader channel. An agent created this automation in a conversation, so it cannot change channel settings. Ask the Gateway owner to create it in the Control UI or with the openclaw CLI.",
    );
    expect(fixture.handleAction).not.toHaveBeenCalled();
  });

  it.each([
    ["sent", undefined],
    ["rejected", "source conversation changed before delivery"],
    ["revoked", "caller authority ended"],
  ] as const)(
    "awaits the dispatch hook and fences its %s outcome before the adapter",
    async (outcome, error) => {
      const fixture = registerWriter();
      let hookFinished = false;
      let fencedAfterHook = false;
      fixture.context.onPlatformSendDispatch = vi.fn(async () => {
        await Promise.resolve();
        hookFinished = true;
        if (outcome !== "sent") {
          throw new Error("source conversation changed before delivery");
        }
      });
      fixture.context.assertDirectAdapterHandoff = () => {
        if (hookFinished) {
          fencedAfterHook = true;
          if (outcome === "revoked") {
            throw new Error("caller authority ended");
          }
        }
      };
      fixture.handleAction.mockImplementation(async () => {
        expect(hookFinished).toBe(true);
        expect(fencedAfterHook).toBe(true);
        return receipt;
      });
      await expectDelivery(dispatchChannelMessageAction(fixture.context), error);
      expect(fencedAfterHook).toBe(true);
      expect(fixture.handleAction).toHaveBeenCalledTimes(outcome === "sent" ? 1 : 0);
    },
  );

  it("uses the handoff registry when a scheduled write was prepared without a scope", async () => {
    const fixture = registerWriter();
    const { assertTargetAuthorityCurrent } = await prepareExternalMessageActionTargetForResolution(
      fixture.context,
    );
    const scoped = registerOfficial({ activate: false });
    expect(() =>
      withPluginRuntimeRegistryScope(scoped.owner.registry, () => assertTargetAuthorityCurrent?.()),
    ).toThrow("reloaded during alias resolution");
    expect(fixture.handleAction).not.toHaveBeenCalled();
  });

  it("keeps a scheduled write's Gateway registration inside a borrowed provider view", async () => {
    const fixture = registerWriter({ origin: "bundled" });
    const { registry } = fixture.owner;
    getPluginInstance(fixture.record)!.run(fixture.register);
    const prepared = createEmptyPluginRegistry();
    prepared.plugins.push(fixture.record);
    markPluginRecordBorrowed(prepared, fixture.record);
    projectPluginContributions(registry, fixture.record, prepared);
    fixture.handleAction.mockImplementation(async (ctx) => {
      ctx.assertDirectAdapterHandoff?.();
      return receipt;
    });
    await expectDelivery(
      withPluginRuntimeGenerationRegistryScope(prepared, () =>
        withPluginRuntimeRegistryScope(registry, () =>
          dispatchChannelMessageAction(fixture.context),
        ),
      ),
    );
  });

  it("stops a pending request after its plugin authority ends", async () => {
    const fixture = registerWriter();
    const entered = createDeferred();
    const release = createDeferred();
    const write = vi.fn();
    fixture.handleAction.mockImplementation(async (context) => {
      entered.resolve();
      await release.promise;
      context.assertDirectAdapterHandoff?.();
      write();
      return receipt;
    });
    const request = dispatchChannelMessageAction(fixture.context);
    const rejected = expect(request).rejects.toThrow(/reloaded|retired/);
    try {
      await entered.promise;
      revokePluginRecord(fixture.owner.registry, fixture.record);
      release.resolve();
      await rejected;
      expect(write).not.toHaveBeenCalled();
    } finally {
      release.resolve();
      await Promise.allSettled([request]);
    }
  });
});
