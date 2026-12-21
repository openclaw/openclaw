import { setImmediate as nextTurn } from "node:timers/promises";
import { WebAPIHTTPError, WebAPIPlatformError } from "@slack/web-api";
import type { PluginRuntime } from "openclaw/plugin-sdk/channel-core";
import type { OpenClawConfig, SlackAccountConfig } from "openclaw/plugin-sdk/config-contracts";
import { getSessionBindingService } from "openclaw/plugin-sdk/conversation-binding-runtime";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import {
  createTestRegistry,
  resetPluginRuntimeStateForTest,
  setActivePluginRegistry,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "openclaw/plugin-sdk/runtime-config-snapshot";
import { withOpenClawTestState } from "openclaw/plugin-sdk/test-state";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { getSlackRuntime } from "../../runtime.js";
import { createMonitorTestContext } from "../monitor-context.test-support.js";
import { createSlackRuntimeContextReader } from "../runtime-policy.js";
import {
  getSlackInteractionMocks,
  registerSlackInteractionEvents,
  setupInteractions,
  verifyInteractionSender,
  type DispatchPluginInteractiveHandlerResult,
} from "./interactions.test-runtime.js";
import {
  actionBody,
  button,
  createContext,
  plainText,
  singleButtonBlocks,
} from "./interactions.test-support.js";

const {
  ack,
  captureChannelInteractionTargetMock: captureInteraction,
  captureSessionEventTargetMock: capturePublicTarget,
  canReportRefusal,
  dispatchPluginInteractiveHandlerMock,
  enqueueSessionEventMock,
  respond,
} = getSlackInteractionMocks();

type SessionEvent = ReturnType<PluginRuntime["system"]["enqueueSessionEvent"]>;
const interaction = () => ({
  ack,
  body: actionBody({ text: "Choose", blocks: singleButtonBlocks("choice", "pick") }),
  action: button("pick", "choice", "yes", "Yes"),
});

function inspectRoomBinding(id: string, sessionKey: () => string) {
  return vi
    .spyOn(getSessionBindingService(), "inspectByConversationAsync")
    .mockImplementation(async (conversation) => ({
      status: "available",
      binding:
        conversation.conversationId === id
          ? {
              bindingId: "current",
              targetSessionKey: sessionKey(),
              targetKind: "session",
              conversation,
              status: "active",
              boundAt: 1,
            }
          : null,
    }));
}

function pauseDispatch() {
  const started = createDeferred<void>();
  const dispatch = createDeferred<DispatchPluginInteractiveHandlerResult>();
  dispatchPluginInteractiveHandlerMock.mockImplementationOnce(() => {
    started.resolve();
    return dispatch.promise;
  });
  return { started, dispatch };
}

describe("Slack interaction lifecycle", () => {
  it.each(["full", "revoked", "retired", "uncertain", "after receipt"])(
    "privately reports a button refusal only for confirmed queue saturation (%s)",
    async (state) => {
      let allowed = true;
      const { getHandler, app, ctx } = setupInteractions({ isChannelAllowed: () => allowed });
      enqueueSessionEventMock.mockImplementationOnce(() => {
        allowed = state !== "revoked";
        ctx.isInstallationCurrent = () => state !== "retired";
        const error = new Error("Synthetic refusal");
        if (state !== "uncertain") {
          error.name = "SystemEventQueueFullError";
        }
        if (state === "after receipt") {
          return {
            id: "queued",
            accepted: Promise.reject(error),
            settled: Promise.resolve({
              status: "completed",
              executionStarted: true,
              delivered: false,
            }),
            cancel: () => false,
          };
        }
        throw error;
      });
      await getHandler()({ ...interaction(), respond });
      expect(enqueueSessionEventMock).toHaveBeenCalledOnce();
      expect(app.client.chat.update).not.toHaveBeenCalled();
      if (state === "full") {
        expect(respond).toHaveBeenCalledExactlyOnceWith({
          text: "This action didn't reach the agent. Send your request as a message.",
          response_type: "ephemeral",
          replace_original: false,
        });
      } else {
        expect(respond).not.toHaveBeenCalled();
      }
    },
  );

  it.each([
    "accepted",
    "refused",
    "revoked",
    "reassigned",
    "ambiguous delivery",
    "attempted delivery",
    "refused after delivery",
    "refused after commit",
    "duplicate",
  ] as const)(
    "keeps the captured destination and reports the button outcome when %s",
    async (admission) => {
      const { started, dispatch } = pauseDispatch();
      const accepted = createDeferred<Awaited<SessionEvent["accepted"]>>();
      const settled = createDeferred<Awaited<SessionEvent["settled"]>>();
      const enqueued = createDeferred<void>();
      enqueueSessionEventMock.mockImplementationOnce(() => {
        enqueued.resolve();
        if (admission === "duplicate") {
          throw new Error(
            "Session event was not enqueued: an identical occurrence is already pending",
          );
        }
        return {
          id: "interaction",
          cancel: () => false,
          accepted: accepted.promise,
          settled: settled.promise,
        };
      });
      const { app, getHandler, resolveSessionKey, runtimeLog, ctx } = setupInteractions();
      const handling = getHandler()({ ...interaction(), respond });
      await started.promise;
      const expectedTarget = await captureInteraction.mock.results[0]?.value;
      expect(captureInteraction).toHaveBeenCalledOnce();
      if (admission === "reassigned") {
        resolveSessionKey.mockResolvedValue({
          agentId: "other",
          sessionKey: "session:replacement",
        });
      }
      dispatch.resolve({ matched: false, handled: false, duplicate: false });
      await enqueued.promise;
      const options = enqueueSessionEventMock.mock.calls[0]?.[1];
      expect(options).toMatchObject({
        agentId: "ops",
        sessionKey: "agent:ops:slack:channel:C1",
      });
      expect(options?.expectedTarget).toBe(expectedTarget);
      expect(app.client.chat.update).not.toHaveBeenCalled();
      const admitted = !admission.startsWith("refused") && admission !== "duplicate";
      accepted.resolve(admitted ? { ok: true } : { ok: false, error: "session replaced" });
      await handling;
      expect(app.client.chat.update).toHaveBeenCalledTimes(admitted ? 1 : 0);
      expect(respond).not.toHaveBeenCalled();
      if (admission === "revoked") {
        ctx.isChannelAllowed = () => false;
      }
      settled.resolve({
        status: "failed",
        executionStarted: false,
        delivered: admission === "refused after delivery",
        deliveryAmbiguous: admission === "ambiguous delivery",
        deliveryAttempted: admission === "attempted delivery",
        conversationResultCommitted: admission === "refused after commit" ? true : undefined,
        error: "session replaced",
      });
      await nextTurn();
      expect(respond).toHaveBeenCalledTimes(
        admission === "accepted" || admission === "refused" ? 1 : 0,
      );
      expect(runtimeLog).toHaveBeenCalledWith(
        expect.stringContaining(admitted ? "follow-up failed" : "follow-up refused"),
      );
    },
  );

  it.each([
    "before start",
    "after logging reload",
    "after start",
    "after retirement",
    "after delivery",
  ] as const)(
    "limits private recovery to unstarted actions on the current installation (failure %s)",
    async (phase) => {
      const settled = createDeferred<Awaited<SessionEvent["settled"]>>();
      enqueueSessionEventMock.mockReturnValueOnce({
        id: "queued",
        cancel: () => false,
        accepted: Promise.resolve({ ok: true }),
        settled: settled.promise,
      });
      const cfg = { channels: { slack: { groupPolicy: "open" as const } } };
      setRuntimeConfigSnapshot(cfg, cfg);
      onTestFinished(() => clearRuntimeConfigSnapshot());
      const { ctx, app, getHandler } = createContext({ cfg });
      const monitor = Object.assign(createMonitorTestContext({ cfg, teamId: "T_TEST" }), ctx);
      monitor.readRuntimeContext = createSlackRuntimeContextReader(monitor, "synthetic-lookup");
      registerSlackInteractionEvents({ ctx: monitor, handleSlackMessage: vi.fn() });
      const tapped = await monitor.readRuntimeContext();
      await getHandler()({ ...interaction(), respond });
      expect(app.client.chat.update).toHaveBeenCalledOnce();
      expect(respond).not.toHaveBeenCalled();
      if (phase === "after logging reload") {
        const reloaded = { ...cfg, logging: { level: "debug" as const } };
        setRuntimeConfigSnapshot(reloaded, reloaded);
        expect(tapped.isRuntimePolicyCurrent()).toBe(false);
      }
      monitor.isInstallationCurrent = () => phase !== "after retirement";
      settled.resolve({
        status: "failed",
        executionStarted: phase === "after start",
        delivered: phase === "after delivery",
        error: "Profile unavailable",
      });
      await nextTurn();
      if (phase !== "before start" && phase !== "after logging reload") {
        expect(respond).not.toHaveBeenCalled();
      } else {
        await vi.waitFor(() =>
          expect(respond).toHaveBeenCalledExactlyOnceWith({
            text: "This action didn't reach the agent. Send your request as a message.",
            response_type: "ephemeral",
            replace_original: false,
          }),
        );
      }
      expect(app.client.chat.update).toHaveBeenCalledOnce();
    },
  );

  it.each([
    "current",
    "asserted",
    "inactive",
    "profile outage",
    "revoked",
    "reassigned",
    "unavailable",
    "handled",
    "duplicate",
  ])("checks failed button capture after plugin dispatch (%s)", async (state) => {
    if (state !== "asserted") {
      await verifyInteractionSender();
    }
    const { started, dispatch } = pauseDispatch();
    let declined = false;
    const { getHandler, resolveSessionKey, app } = setupInteractions({
      isChannelAllowed: () => !declined || state !== "revoked",
      resolveUserName: async (_user, _scope, mode) => {
        if (mode === "fresh" && declined) {
          if (state === "inactive") {
            return { inactive: true };
          }
          if (state === "profile outage") {
            return { error: new Error("Profile unavailable") };
          }
        }
        return { name: "Ada" };
      },
    });
    resolveSessionKey.mockResolvedValue({
      agentId: "work",
      sessionKey: "agent:work:acp:binding:slack:default:room",
    });
    const handling = getHandler()({ ...interaction(), respond });
    await started.promise;
    expect(respond).not.toHaveBeenCalled();
    expect(resolveSessionKey).toHaveBeenCalledOnce();
    if (state === "reassigned") {
      resolveSessionKey.mockResolvedValue({ agentId: "main", sessionKey: "agent:main:main" });
    } else if (state === "unavailable") {
      resolveSessionKey.mockRejectedValue(new Error("Binding unavailable"));
    }
    declined = true;
    dispatch.resolve({
      matched: state === "handled" || state === "duplicate",
      handled: state === "handled" || state === "duplicate",
      duplicate: state === "duplicate",
    });
    await handling;
    expect(enqueueSessionEventMock).not.toHaveBeenCalled();
    expect(app.client.chat.update).not.toHaveBeenCalled();
    if (state === "current") {
      expect(resolveSessionKey).toHaveBeenLastCalledWith(
        expect.objectContaining({ interaction: "revalidate" }),
      );
      expect(respond).toHaveBeenCalledExactlyOnceWith({
        text: "This action didn't reach the agent. Send your request as a message.",
        response_type: "ephemeral",
        replace_original: false,
      });
    } else {
      expect(respond).not.toHaveBeenCalled();
    }
  });

  it.each(["logging", "revoked", "handled", "duplicate", "captured"])(
    "rechecks a failed capture after plugin dispatch across a reload (%s)",
    async (state) => {
      await verifyInteractionSender();
      const cfg = { channels: { slack: { groupPolicy: "open" as const } } };
      setRuntimeConfigSnapshot(cfg, cfg);
      onTestFinished(() => clearRuntimeConfigSnapshot());
      const { ctx, getHandler, app } = createContext({ cfg });
      const monitor = Object.assign(createMonitorTestContext({ cfg, teamId: "T_TEST" }), ctx);
      monitor.readRuntimeContext = createSlackRuntimeContextReader(monitor, "synthetic-lookup");
      registerSlackInteractionEvents({ ctx: monitor, handleSlackMessage: vi.fn() });
      if (state !== "captured") {
        captureInteraction.mockRejectedValueOnce(new Error("Capture unavailable"));
      }
      const { started, dispatch } = pauseDispatch();
      const handling = getHandler()({ ...interaction(), respond });
      await started.promise;
      expect(captureInteraction).toHaveBeenCalledOnce();
      expect(respond).not.toHaveBeenCalled();
      const reloaded: OpenClawConfig =
        state === "revoked"
          ? { channels: { slack: { enabled: false } } }
          : { ...cfg, logging: { level: "debug" } };
      setRuntimeConfigSnapshot(reloaded, reloaded);
      dispatch.resolve({
        matched: true,
        handled: state === "handled" || state === "duplicate",
        duplicate: state === "duplicate",
      });
      await handling;
      expect(app.client.chat.update).not.toHaveBeenCalled();
      expect(enqueueSessionEventMock).not.toHaveBeenCalled();
      if (state === "logging") {
        expect(respond).toHaveBeenCalledExactlyOnceWith({
          text: "This action didn't reach the agent. Send your request as a message.",
          response_type: "ephemeral",
          replace_original: false,
        });
      } else {
        expect(respond).not.toHaveBeenCalled();
      }
    },
  );

  it.each([
    { missing: "system", handled: false },
    { missing: "system", handled: true },
    { missing: "host capture", handled: false },
    { missing: "host capture", handled: true },
    { missing: "binding inspection", handled: false },
    { missing: "binding inspection", handled: true },
  ])(
    "preserves independent controls without $missing (handled: $handled)",
    async ({ missing, handled }) => {
      await verifyInteractionSender();
      const { getHandler, runtimeLog, resolveSessionKey, app } = setupInteractions({}, () => {
        if (missing === "system") {
          Reflect.deleteProperty(getSlackRuntime(), "system");
        } else if (missing === "host capture") {
          Reflect.deleteProperty(getSlackRuntime().system, "captureChannelInteractionTargetV1");
        }
      });
      using inspection = vi
        .spyOn(getSessionBindingService(), "inspectByConversationAsync")
        .mockResolvedValue({ status: "unavailable" });
      if (missing === "binding inspection") {
        resolveSessionKey.mockImplementation(
          createMonitorTestContext().resolveSlackSystemEventRoute,
        );
      }
      dispatchPluginInteractiveHandlerMock.mockResolvedValueOnce({
        matched: handled,
        handled,
        duplicate: false,
      });
      await getHandler()({ ...interaction(), respond });
      if (missing !== "binding inspection") {
        expect(runtimeLog).toHaveBeenCalledWith(
          expect.stringContaining("registered Slack channel"),
        );
        expect(runtimeLog).toHaveBeenCalledWith(expect.stringContaining("trusted official"));
        expect(runtimeLog).not.toHaveBeenCalledWith(expect.stringContaining("Update OpenClaw"));
      } else {
        expect(inspection).toHaveBeenCalledOnce();
      }
      expect(ack).toHaveBeenCalledOnce();
      expect(dispatchPluginInteractiveHandlerMock).toHaveBeenCalledOnce();
      expect(captureInteraction).not.toHaveBeenCalled();
      expect(capturePublicTarget).not.toHaveBeenCalled();
      expect(enqueueSessionEventMock).not.toHaveBeenCalled();
      expect(app.client.chat.update).not.toHaveBeenCalled();
      if (handled || missing === "binding inspection") {
        expect(respond).not.toHaveBeenCalled();
      } else {
        expect(respond).toHaveBeenCalledExactlyOnceWith({
          text: "This action didn't reach the agent. Send your request as a message.",
          response_type: "ephemeral",
          replace_original: false,
        });
      }
    },
  );

  it("keeps a Bolt fork submission without a channel in its bound session", async () => {
    const { createSlackShortcut } = await import("../../../interaction.test-api.js");
    const { installSlackTestRuntime } = await import("../../test-runtime.test-support.js");
    await withOpenClawTestState({ label: "slack-fork-modal" }, async ({ stateDir }) => {
      const sessionKey = "agent:main:fork:556fdd5d-4e49-4099-8fa4-33527b988d57";
      const threadId = "1712345678.123456";
      const conversation = {
        channel: "slack",
        accountId: "team",
        parentConversationId: "C99",
        conversationId: threadId,
      };
      using listed = vi.spyOn(getSessionBindingService(), "listBySessionAsync").mockResolvedValue([
        {
          bindingId: "current",
          targetSessionKey: sessionKey,
          targetKind: "session",
          conversation,
          status: "active",
          boundAt: 1,
        },
      ]);
      using inspected = inspectRoomBinding(threadId, () => sessionKey);
      const form = createSlackShortcut({
        runtime: installSlackTestRuntime(),
        cfg: { channels: { slack: { groupPolicy: "open", accounts: { team: {} } } } },
        stateDir,
        actionTs: "1712345679.000001",
        senderId: "U900",
        initialName: "Ada",
        modal: { sessionKey },
      });
      try {
        await form.receive();
        expect(listed).toHaveBeenCalledWith(sessionKey);
        expect(inspected).toHaveBeenCalledWith(conversation);
        const source = captureInteraction.mock.calls[0]?.[2];
        expect(source?.context).toMatchObject({
          SessionKey: sessionKey,
          SenderId: "U900",
          AccountId: "team",
          ChatId: "C99",
          MessageThreadId: threadId,
        });
        expect(enqueueSessionEventMock.mock.calls[0]?.[1]).toMatchObject({
          sessionKey,
          deliveryContext: { channel: "slack", accountId: "team", to: undefined, threadId },
        });
        await expect(source?.reauthorize()).resolves.toBeTruthy();
        form.stop();
        await expect(source?.reauthorize()).resolves.toBe(false);
      } finally {
        await form.close();
      }
    });
  });

  const modalBindingCases = [
    "active",
    "session only",
    "room denied",
    "other user",
    "ambiguous rooms",
    "stale",
    "ambiguous",
    "other account",
    "other room",
    "plugin",
    "expired",
    "unavailable",
    "Grid",
  ] as const;
  const boundModals = modalBindingCases.flatMap((state) =>
    ["fork", "ordinary", "channel", "group"].map((kind) => ({ state, kind })),
  );
  it.each(boundModals)("routes modal $state ($kind)", async ({ state, kind }) => {
    const service = getSessionBindingService();
    const fork = kind === "fork";
    const room = kind === "group" ? "G1" : "C1";
    const sessionKey = fork
      ? "agent:main:fork:556fdd5d-4e49-4099-8fa4-33527b988d57"
      : kind === "ordinary"
        ? "agent:ops:main"
        : `agent:ops:subagent:slack:${kind}:${room.toLowerCase()}`;
    const conversation = {
      channel: "slack",
      accountId: state === "other account" ? "other" : "default",
      parentConversationId: state === "other room" ? "C2" : room,
      conversationId: "200.100",
    };
    const binding = {
      bindingId: "current",
      targetSessionKey: sessionKey,
      targetKind: "session" as const,
      conversation,
      status: "active" as const,
      boundAt: 1,
      expiresAt: state === "expired" ? 2 : undefined,
      metadata:
        state === "plugin"
          ? { pluginBindingOwner: "plugin", pluginId: "handler", pluginRoot: "/test" }
          : undefined,
    };
    using listed = vi.spyOn(service, "listBySessionAsync").mockResolvedValue(
      state === "ambiguous" || state === "ambiguous rooms"
        ? [
            binding,
            {
              ...binding,
              bindingId: "other",
              conversation: {
                ...conversation,
                parentConversationId: state === "ambiguous rooms" ? "C2" : room,
                conversationId: "201.100",
              },
            },
          ]
        : [binding],
    );
    if (state === "unavailable") {
      listed.mockRejectedValue(new Error("Binding unavailable"));
    }
    let current = state === "stale" ? "agent:main:other" : sessionKey;
    using inspected = inspectRoomBinding("200.100", () => current);
    using touched = vi.spyOn(service, "touchAsync").mockResolvedValue(undefined);
    const sessionOnly =
      state === "session only" || (fork && (state === "room denied" || state === "other user"));
    let allowed = state !== "room denied";
    const { getViewHandler, resolveSessionKey } = setupInteractions({
      dmEnabled: false,
      resolveChannelName: async () => ({ type: kind === "group" ? "group" : "channel" }),
      isChannelAllowed: ({ channelId }) => allowed && channelId === room,
      installationIdentity:
        state === "Grid" ? { kind: "enterprise", enterpriseId: "E1" } : undefined,
    });
    resolveSessionKey.mockImplementation(createMonitorTestContext().resolveSlackSystemEventRoute);
    await getViewHandler()({
      ack,
      body: {
        user: { id: "U123" },
        view: {
          callback_id: "openclaw:routing_form",
          app_installed_team_id: "T11111111",
          private_metadata: JSON.stringify({
            userId: state === "other user" ? "U456" : "U123",
            sessionKey,
            channelId: sessionOnly ? undefined : room,
          }),
        },
      },
    });
    expect(ack).toHaveBeenCalledOnce();
    if (state === "Grid") {
      expect(listed).not.toHaveBeenCalled();
    }
    if (state !== "active" && !(state === "session only" && kind !== "ordinary")) {
      expect(dispatchPluginInteractiveHandlerMock).not.toHaveBeenCalled();
      expect(captureInteraction).not.toHaveBeenCalled();
      expect(enqueueSessionEventMock).not.toHaveBeenCalled();
      return;
    }
    expect(dispatchPluginInteractiveHandlerMock).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        conversation: expect.objectContaining({
          threadId: "200.100",
          parentConversationId: room,
        }),
      }),
    );
    expect(inspected).toHaveBeenCalledWith(conversation);
    expect(captureInteraction).toHaveBeenCalledExactlyOnceWith(
      fork ? "main" : "ops",
      sessionKey,
      expect.objectContaining({
        context: expect.objectContaining({
          SenderId: "U123",
          ChatId: room,
          ChatType: "channel",
          MessageThreadId: "200.100",
        }),
      }),
    );
    expect(enqueueSessionEventMock).toHaveBeenCalledOnce();
    expect(enqueueSessionEventMock.mock.calls[0]?.[1]).toMatchObject({
      sessionKey,
      deliveryContext: { to: sessionOnly ? undefined : `channel:${room}`, threadId: "200.100" },
    });
    const source = captureInteraction.mock.calls[0]?.[2];
    await expect(source?.reauthorize()).resolves.toBeTruthy();
    allowed = false;
    await expect(source?.reauthorize()).resolves.toBe(false);
    allowed = true;
    current = "agent:main:other";
    await expect(source?.reauthorize()).resolves.toBe(false);
    expect(touched).not.toHaveBeenCalled();
  });

  it.each([
    { conflict: "room", peer: "channel:c2", channelType: "channel" },
    { conflict: "team", peer: "group:team:t22222222:channel:c1", channelType: "group" },
    { conflict: "DM", peer: "channel:c1", channelType: "im" },
  ])(
    "rejects a wrapped modal with conflicting $conflict before authorization",
    async ({ peer, channelType }) => {
      const teamId = "T11111111";
      const sessionKey = `agent:ops:subagent:slack:${peer}`;
      const resolveChannelName = vi.fn(async () => ({ type: "channel" as const }));
      const { ctx, getViewHandler, resolveSessionKey } = setupInteractions({
        installationIdentity: { kind: "workspace", teamId },
        resolveChannelName,
      });
      Object.assign(ctx, { teamId });
      resolveSessionKey.mockResolvedValue({ agentId: "ops", sessionKey });
      await getViewHandler()({
        ack,
        body: {
          user: { id: "U123" },
          view: {
            callback_id: "openclaw:routing_form",
            private_metadata: JSON.stringify({
              userId: "U123",
              sessionKey,
              channelId: "C1",
              channelType,
            }),
          },
        },
      });
      expect(ack).toHaveBeenCalledOnce();
      expect(dispatchPluginInteractiveHandlerMock).not.toHaveBeenCalled();
      expect(captureInteraction).not.toHaveBeenCalled();
      expect(enqueueSessionEventMock).not.toHaveBeenCalled();
      expect(resolveChannelName).not.toHaveBeenCalled();
      expect(resolveSessionKey).not.toHaveBeenCalled();
    },
  );

  it.each([
    "unassigned room",
    "plugin room",
    "claimed room",
    "claim outage",
    "unrecognized caller",
    "normalized",
    "local",
    "duplicate",
    "ambiguous",
    "partial outage",
    "room outage",
    "thread outage",
    "plugin thread",
    "stale thread",
    "wrong room",
  ])("checks the current thread owner for a modal with %s", async (state) => {
    const teamId = "T11111111";
    const matchingPlugin = ["claimed room", "claim outage", "unrecognized caller"].includes(state);
    if (matchingPlugin) {
      canReportRefusal.mockImplementation(({ bindingPluginId }) => {
        if (state === "claim outage") {
          throw new Error("Owner unavailable");
        }
        return state !== "unrecognized caller" && !bindingPluginId;
      });
    }
    const qualified = ["normalized", "local", "duplicate", "ambiguous", "partial outage"].includes(
      state,
    );
    const requested = qualified
      ? `agent:ops:slack:channel:team:${teamId}:channel:C1`
      : matchingPlugin
        ? "agent:main:slack:channel:c1"
        : "agent:ops:main";
    const local = qualified ? "agent:ops:slack:channel:c1" : requested;
    const normalized = requested.toLowerCase();
    const sessionKey = state === "normalized" ? normalized : local;
    const service = getSessionBindingService();
    const thread = {
      bindingId: "thread",
      targetKind: "session" as const,
      targetSessionKey: sessionKey,
      conversation: {
        channel: "slack",
        accountId: "default",
        conversationId: "200.100",
        parentConversationId: "C1",
      },
      status: "active" as const,
      boundAt: 1,
    };
    const plugin = { pluginBindingOwner: "plugin", pluginId: "forms", pluginRoot: "/test" };
    using listed = vi.spyOn(service, "listBySessionAsync").mockImplementation(async (key) => {
      if (state === "partial outage" && key === normalized) {
        throw new Error("unavailable");
      }
      if (state === "ambiguous" && key === normalized) {
        return [
          {
            ...thread,
            bindingId: "second",
            targetSessionKey: key,
            conversation: { ...thread.conversation, conversationId: "200.200" },
          },
        ];
      }
      return key === sessionKey || state === "duplicate" ? [thread] : [];
    });
    let current = state;
    using inspected = vi
      .spyOn(service, "inspectByConversationAsync")
      .mockImplementation(async (conversation) => {
        const room = conversation.conversationId === "C1";
        if (room ? state === "room outage" : current === "thread outage") {
          return { status: "unavailable" };
        }
        if (room ? state !== "plugin room" && !matchingPlugin : current === "removed thread") {
          return { status: "available", binding: null };
        }
        return {
          status: "available",
          binding: {
            ...thread,
            bindingId: room ? "room" : thread.bindingId,
            boundAt: current === "stale thread" ? 2 : 1,
            conversation:
              current === "wrong room"
                ? { ...conversation, parentConversationId: "C2" }
                : conversation,
            metadata: room || current === "plugin thread" ? plugin : undefined,
          },
        };
      });
    const { ctx, getViewHandler, resolveSessionKey } = setupInteractions({
      installationIdentity: { kind: "workspace", teamId },
    });
    Object.assign(ctx, { teamId });
    resolveSessionKey.mockImplementation(
      createMonitorTestContext({
        teamId,
        cfg:
          state === "unassigned room"
            ? { agents: { ownership: "explicit", entries: { main: {}, ops: {} } } }
            : {},
      }).resolveSlackSystemEventRoute,
    );
    await getViewHandler()({
      ack,
      body: {
        user: { id: "U123" },
        view: {
          callback_id: "openclaw:routing_form",
          private_metadata: JSON.stringify({
            userId: "U123",
            sessionKey: requested,
            channelId: "C1",
          }),
        },
      },
    });
    expect(ack).toHaveBeenCalledOnce();
    expect(inspected).toHaveBeenCalledWith({
      channel: "slack",
      accountId: "default",
      conversationId: "C1",
    });
    const unavailable = ["room outage", "claim outage", "unrecognized caller"].includes(state);
    expect(listed).toHaveBeenCalledTimes(unavailable ? 0 : qualified ? 3 : 1);
    if (
      unavailable ||
      [
        "ambiguous",
        "partial outage",
        "thread outage",
        "plugin thread",
        "stale thread",
        "wrong room",
      ].includes(state)
    ) {
      expect(dispatchPluginInteractiveHandlerMock).not.toHaveBeenCalled();
      expect(captureInteraction).not.toHaveBeenCalled();
      expect(enqueueSessionEventMock).not.toHaveBeenCalled();
      return;
    }
    expect(dispatchPluginInteractiveHandlerMock).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        conversation: expect.objectContaining({ threadId: "200.100", parentConversationId: "C1" }),
      }),
    );
    expect(enqueueSessionEventMock).toHaveBeenCalledExactlyOnceWith(
      expect.any(String),
      expect.objectContaining({
        sessionKey,
        deliveryContext: expect.objectContaining({ threadId: "200.100", to: "channel:C1" }),
      }),
    );
    const source = captureInteraction.mock.calls[0]?.[2];
    await expect(source?.reauthorize()).resolves.toBeTruthy();
    if (matchingPlugin) {
      current = "removed thread";
      await expect(source?.reauthorize()).resolves.toBe(false);
    }
    for (current of ["plugin thread", "stale thread", "wrong room"]) {
      if (state === "unassigned room" && current === "plugin thread") {
        await expect(source?.reauthorize()).rejects.toMatchObject({
          code: "AGENT_SELECTION_REQUIRED",
        });
      } else {
        await expect(source?.reauthorize(), current).resolves.toBe(false);
      }
    }
    current = "thread outage";
    await expect(source?.reauthorize()).rejects.toThrow("current conversation binding");
  });

  it("keeps a matching workspace room binding without inferring a thread", async () => {
    const sessionKey = "agent:ops:main";
    using inspected = inspectRoomBinding("C1", () => sessionKey);
    using listed = vi.spyOn(getSessionBindingService(), "listBySessionAsync");
    const { getViewHandler, resolveSessionKey } = setupInteractions();
    resolveSessionKey.mockImplementation(createMonitorTestContext().resolveSlackSystemEventRoute);
    await getViewHandler()({
      ack,
      body: {
        user: { id: "U123" },
        view: {
          callback_id: "openclaw:routing_form",
          private_metadata: JSON.stringify({ userId: "U123", sessionKey, channelId: "C1" }),
        },
      },
    });
    expect(ack).toHaveBeenCalledOnce();
    expect(inspected).toHaveBeenCalledOnce();
    expect(listed).not.toHaveBeenCalled();
    expect(dispatchPluginInteractiveHandlerMock).toHaveBeenCalledOnce();
    expect(enqueueSessionEventMock).toHaveBeenCalledExactlyOnceWith(
      expect.any(String),
      expect.objectContaining({
        sessionKey,
        deliveryContext: expect.objectContaining({ to: "channel:C1", threadId: undefined }),
      }),
    );
  });

  it.each(["C1", "200.100"])(
    "rejects a workspace modal before capture and plugin dispatch when %s has moved",
    async (id) => {
      const service = getSessionBindingService();
      using inspection = inspectRoomBinding(id, () => "agent:ops:main");
      using touched = vi.spyOn(service, "touchAsync").mockResolvedValue(undefined);
      const { getViewHandler, resolveSessionKey } = setupInteractions();
      resolveSessionKey.mockImplementation(createMonitorTestContext().resolveSlackSystemEventRoute);
      await getViewHandler()({
        ack,
        body: {
          user: { id: "U123" },
          view: {
            callback_id: "openclaw:routing_form",
            private_metadata: JSON.stringify({
              userId: "U123",
              sessionKey: "agent:main:slack:channel:C1:thread:200.100",
              channelId: id === "C1" ? undefined : "C1",
            }),
          },
        },
      });
      expect(ack).toHaveBeenCalledOnce();
      expect(dispatchPluginInteractiveHandlerMock).not.toHaveBeenCalled();
      expect(captureInteraction).not.toHaveBeenCalled();
      expect(enqueueSessionEventMock).not.toHaveBeenCalled();
      expect(inspection).toHaveBeenLastCalledWith(expect.objectContaining({ conversationId: id }));
      expect(touched).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["200.100", "agent:main:main"],
    ["C1", "agent:ops:other"],
  ])(
    "checks binding %s without renewing it and refuses a new destination",
    async (id, replacement) => {
      const service = getSessionBindingService();
      let targetSessionKey = "agent:ops:main";
      using inspected = inspectRoomBinding(id, () => targetSessionKey);
      using touched = vi.spyOn(service, "touchAsync").mockResolvedValue(undefined);
      const { getHandler, resolveSessionKey } = setupInteractions();
      resolveSessionKey.mockImplementation(createMonitorTestContext().resolveSlackSystemEventRoute);
      await getHandler()({ ...interaction(), body: actionBody({}, { threadTs: "200.100" }) });
      expect(captureInteraction).toHaveBeenCalledWith("ops", targetSessionKey, expect.anything());
      expect(touched).toHaveBeenCalledOnce();
      const source = captureInteraction.mock.calls[0]?.[2];
      await expect(source?.reauthorize()).resolves.toBeTruthy();
      targetSessionKey = replacement;
      await expect(source?.reauthorize()).resolves.toBe(false);
      expect(inspected).toHaveBeenLastCalledWith(expect.objectContaining({ conversationId: id }));
      inspected.mockResolvedValueOnce({ status: "unavailable" });
      await expect(source?.reauthorize()).rejects.toThrow("current conversation binding");
      expect(touched).toHaveBeenCalledOnce();
      expect(enqueueSessionEventMock).toHaveBeenCalledOnce();
    },
  );

  it.each([false, true])(
    "refuses ACP agent follow-ups at capture and after reassignment (initial ACP binding: %s)",
    async (bound) => {
      await verifyInteractionSender();
      const { slackPlugin } = await import("../../../channel-plugin-api.js");
      setActivePluginRegistry(
        createTestRegistry([{ pluginId: "slack", source: "test", plugin: slackPlugin }]),
      );
      onTestFinished(resetPluginRuntimeStateForTest);
      const address = { channel: "slack", accountId: "default" };
      const initial: OpenClawConfig = {
        agents: { ownership: "explicit", entries: { main: {}, work: {} } },
        channels: { slack: { enabled: true, groupPolicy: "open" } },
        bindings: [{ agentId: "main", match: address }],
      };
      const configured: OpenClawConfig = {
        ...initial,
        bindings: [
          ...(initial.bindings ?? []),
          {
            type: "acp",
            agentId: "work",
            match: { ...address, peer: { kind: "channel", id: "C1" } },
          },
        ],
      };
      const cfg = bound ? configured : initial;
      setRuntimeConfigSnapshot(cfg, cfg);
      onTestFinished(() => clearRuntimeConfigSnapshot());
      const { ctx, getHandler, getViewHandler } = createContext({ cfg });
      const monitor = Object.assign(createMonitorTestContext({ cfg }), ctx);
      monitor.readRuntimeContext = createSlackRuntimeContextReader(monitor, "synthetic-lookup");
      registerSlackInteractionEvents({ ctx: monitor, handleSlackMessage: vi.fn() });
      const current = await monitor.readRuntimeContext();
      await expect(current.resolveSlackSystemEventRoute({ channelId: "C1" })).resolves.toEqual({
        agentId: "main",
        sessionKey: "agent:main:slack:channel:c1",
      });
      await getHandler()({ ...interaction(), respond });
      if (bound) {
        const { sessionKey } = await current.resolveSlackSystemEventRoute({
          channelId: "C1",
          interaction: "revalidate",
        });
        expect(sessionKey).toMatch(/^agent:work:acp:binding:/);
        expect(respond).toHaveBeenCalledWith(
          expect.objectContaining({ response_type: "ephemeral" }),
        );
        await getViewHandler()({
          ack,
          body: {
            user: { id: "U123" },
            view: {
              callback_id: "openclaw:routing_form",
              private_metadata: JSON.stringify({ userId: "U123", channelId: "C1", sessionKey }),
            },
          },
        });
        expect(captureInteraction).not.toHaveBeenCalled();
        expect(enqueueSessionEventMock).not.toHaveBeenCalled();
        return;
      }
      expect(captureInteraction).toHaveBeenCalledWith(
        "main",
        "agent:main:slack:channel:c1",
        expect.anything(),
      );
      const source = captureInteraction.mock.calls[0]?.[2];
      await expect(source?.reauthorize()).resolves.toBeTruthy();
      setRuntimeConfigSnapshot(configured, configured);
      await expect(source?.reauthorize()).resolves.toBe(false);
      expect(enqueueSessionEventMock).toHaveBeenCalledOnce();
    },
  );

  async function captureAccountButton(accountId: string, cfg: OpenClawConfig) {
    setRuntimeConfigSnapshot(cfg, cfg);
    onTestFinished(() => clearRuntimeConfigSnapshot());
    const { ctx, getHandler } = createContext({ cfg });
    const monitor = Object.assign(createMonitorTestContext({ cfg, teamId: "T_TEST" }), ctx, {
      accountId,
    });
    monitor.readRuntimeContext = createSlackRuntimeContextReader(monitor, "synthetic-lookup");
    registerSlackInteractionEvents({ ctx: monitor, handleSlackMessage: vi.fn() });
    await getHandler()(interaction());
    const source = captureInteraction.mock.calls[0]?.[2];
    expect(source?.context.AccountId).toBe(accountId);
    await expect(source?.reauthorize()).resolves.toBeTruthy();
    return async (reloaded: OpenClawConfig) => {
      setRuntimeConfigSnapshot(reloaded, reloaded);
      expect(monitor.isInstallationCurrent()).toBe(true);
      return source?.reauthorize();
    };
  }

  it.each(["disabled", "removed", "removed default", "provider disabled", "unrelated"])(
    "requires an active account while its previous monitor is still running (%s)",
    async (change) => {
      const accountId = change === "removed default" ? "default" : "team";
      const account = { botToken: "xoxb-fixture", appToken: "xapp-fixture" };
      const slack = { groupPolicy: "open" as const, accounts: { [accountId]: account } };
      const recheck = await captureAccountButton(accountId, { channels: { slack } });
      const reloaded: OpenClawConfig = {
        channels: {
          slack: {
            ...slack,
            enabled: change !== "provider disabled",
            accounts: change.startsWith("removed")
              ? {}
              : { team: { ...account, enabled: change !== "disabled" }, other: { enabled: false } },
          },
        },
      };
      await expect(recheck(reloaded)).resolves.toEqual(
        change === "unrelated" ? { senderName: undefined } : false,
      );
    },
  );

  const socket = { botToken: "xoxb-fixture", appToken: "xapp-fixture" };
  const relay = { url: "https://relay.example.test", gatewayId: "one", authToken: "fixture" };
  it.each([
    { change: "bot", before: socket, after: { botToken: "xoxb-next" } },
    { change: "app", before: socket, after: { appToken: "xapp-next" } },
    {
      change: "user",
      before: { ...socket, postAs: "user", userToken: "xoxp-first" },
      after: { userToken: "xoxp-next" },
    },
    {
      change: "identity",
      before: { ...socket, userToken: "xoxp-first" },
      after: { postAs: "user" },
    },
    {
      change: "HTTP signer",
      before: { ...socket, mode: "http", signingSecret: "fixture" },
      after: { signingSecret: "replacement" },
    },
    {
      change: "relay",
      before: { ...socket, mode: "relay", relay },
      after: { relay: { ...relay, gatewayId: "two" } },
    },
    { change: "unrelated", before: socket, after: { name: "renamed" } },
  ] satisfies { change: string; before: SlackAccountConfig; after: SlackAccountConfig }[])(
    "binds the interaction to the monitor installation across a same-account reload ($change)",
    async ({ change, before, after }) => {
      const config = (account: SlackAccountConfig): OpenClawConfig => ({
        channels: { slack: { groupPolicy: "open", accounts: { team: account } } },
      });
      const recheck = await captureAccountButton("team", config(before));
      await expect(recheck(config({ ...before, ...after }))).resolves.toEqual(
        change === "unrelated" ? { senderName: undefined } : false,
      );
    },
  );

  const unavailable = new WebAPIHTTPError(503, "Service Unavailable", {}, "outage");
  const platformError = (error: string) => new WebAPIPlatformError({ ok: false, error });
  const activeProfile = { ok: true, user: { id: "U123", name: "Ada" } };
  it.each([
    { initialOutage: false, privateReply: false },
    { initialOutage: true, privateReply: false },
    { initialOutage: false, privateReply: true },
    { initialOutage: true, privateReply: true },
  ])(
    "warns once and refuses every start after a missing scope refresh (outage $initialOutage, private reply $privateReply)",
    async ({ initialOutage, privateReply }) => {
      await verifyInteractionSender();
      const monitor = createMonitorTestContext();
      using warning = vi.spyOn(monitor.logger, "warn").mockImplementation(() => {});
      const info = vi
        .fn()
        .mockResolvedValueOnce(activeProfile)
        .mockRejectedValue(platformError("missing_scope"));
      if (initialOutage) {
        info.mockRejectedValueOnce(unavailable);
      }
      Object.assign(monitor.app.client, { users: { info } });
      const { getHandler, app } = setupInteractions({
        allowFrom: ["U123"],
        resolveUserName: monitor.resolveUserName,
      });
      for (let attempt = 1; attempt <= 2; attempt++) {
        const settled = createDeferred<Awaited<SessionEvent["settled"]>>();
        enqueueSessionEventMock.mockReturnValueOnce({
          id: "refused",
          cancel: () => false,
          accepted: Promise.resolve({ ok: false, error: "Access ended" }),
          settled: settled.promise,
        });
        const tap = interaction();
        if (privateReply) {
          tap.body.response_url = "https://hooks.slack.test/response";
        }
        await getHandler()({ ...tap, respond });
        expect(captureInteraction).toHaveBeenCalledTimes(attempt);
        const source = captureInteraction.mock.lastCall?.[2];
        await expect(source?.reauthorize()).resolves.toBe(false);
        await expect(source?.reauthorize()).resolves.toBe(false);
        expect(respond).toHaveBeenCalledTimes(privateReply ? attempt - 1 : 0);
        settled.resolve({
          status: "failed",
          executionStarted: false,
          delivered: false,
          error: "Access ended",
        });
        await nextTurn();
        await expect(source?.reauthorize()).resolves.toBe(false);
        expect.soft(info).toHaveBeenCalledTimes(1 + attempt + Number(initialOutage));
        expect(respond).toHaveBeenCalledTimes(privateReply ? attempt : 0);
        if (privateReply) {
          expect(respond).toHaveBeenLastCalledWith({
            text: "This action didn't reach the agent. Send your request as a message.",
            response_type: "ephemeral",
            replace_original: false,
          });
        }
      }
      expect(app.client.chat.update).not.toHaveBeenCalled();
      expect(warning).toHaveBeenCalledExactlyOnceWith(
        "OpenClaw can't verify the Slack interaction sender. Add the users:read scope to the Slack app and reauthorize it in your workspace.",
      );
    },
  );

  it.each([
    "unclaimed",
    "revoked",
    "inactive",
    "unconfirmed",
    "asserted",
    "wildcard",
    "removed ID",
    "renamed",
    "unavailable",
    "claimed",
    "retired",
    "unsupported",
    "started",
    "completed",
    "committed",
  ])("rechecks access for a private notice after a refused profile refresh (%s)", async (state) => {
    if (state !== "asserted") {
      await verifyInteractionSender();
    }
    const monitor = createMonitorTestContext();
    using warning = vi.spyOn(monitor.logger, "warn").mockImplementation(() => {});
    const info = vi.fn().mockResolvedValueOnce(activeProfile);
    if (state === "inactive") {
      info.mockResolvedValue({ ok: true, user: { ...activeProfile.user, deleted: true } });
    } else {
      info.mockRejectedValue(
        state === "unconfirmed" ? new Error("missing_scope") : platformError("missing_scope"),
      );
    }
    Object.assign(monitor.app.client, { users: { info } });
    let room = "general";
    const resolveChannelName = vi.fn(async () => ({ name: room, type: "channel" as const }));
    const users = [state === "wildcard" ? "*" : "U123"];
    const { getHandler, ctx, app, resolveSessionKey } = setupInteractions(
      {
        channelsConfig: {
          "*": { users },
          "#restricted": { users: ["U999"] },
        },
        allowFrom: [],
        allowNameMatching: true,
        resolveChannelName,
        resolveUserName: monitor.resolveUserName,
      },
      () => {
        if (state === "unsupported") {
          Reflect.deleteProperty(getSlackRuntime().system, "canReportChannelInteractionRefusalV1");
        }
      },
    );
    resolveSessionKey.mockResolvedValue({
      agentId: "ops",
      sessionKey: "agent:ops:slack:channel:C1",
      bindingPluginId: "room-owner",
    });
    const settled = createDeferred<Awaited<SessionEvent["settled"]>>();
    enqueueSessionEventMock.mockReturnValueOnce({
      id: "button",
      cancel: () => false,
      accepted: Promise.resolve({ ok: false, error: "Refused" }),
      settled: settled.promise,
    });
    const tap = interaction();
    tap.body.response_url = "https://hooks.slack.test/response";
    await getHandler()({ ...tap, respond });
    expect(captureInteraction).toHaveBeenCalledOnce();
    const source = captureInteraction.mock.lastCall?.[2];
    await expect(source?.reauthorize()).resolves.toBe(false);
    ctx.isChannelAllowed = () => state !== "revoked";
    if (state === "removed ID") {
      users[0] = "U999";
    }
    if (state === "renamed") {
      room = "new-room";
    }
    if (state === "unavailable") {
      resolveSessionKey.mockRejectedValue(new Error("No destination"));
    }
    if (state === "retired") {
      canReportRefusal.mockImplementation(() => {
        throw new Error("Retired");
      });
    } else {
      canReportRefusal.mockReturnValue(state !== "claimed");
    }
    settled.resolve(
      state === "completed"
        ? {
            status: "completed",
            executionStarted: true,
            delivered: true,
          }
        : {
            status: "failed",
            executionStarted: state === "started",
            delivered: false,
            previouslyCommitted: state === "committed" ? true : undefined,
            error: "Refused",
          },
    );
    await nextTurn();
    await expect(source?.reauthorize()).resolves.toBe(false);
    expect(warning).toHaveBeenCalledTimes(state === "inactive" || state === "unconfirmed" ? 0 : 1);
    expect(info).toHaveBeenCalledTimes(2);
    if (state === "unclaimed" || state === "claimed" || state === "retired") {
      expect(resolveChannelName).toHaveBeenCalledTimes(3);
      expect(resolveChannelName).toHaveBeenLastCalledWith("C1", undefined, "fresh");
      expect(canReportRefusal).toHaveBeenCalledExactlyOnceWith({ bindingPluginId: "room-owner" });
    } else {
      expect(canReportRefusal).not.toHaveBeenCalled();
    }
    expect(respond).toHaveBeenCalledTimes(state === "unclaimed" ? 1 : 0);
    expect(app.client.chat.update).not.toHaveBeenCalled();
  });

  it.each([
    { failure: "token_revoked", error: platformError("token_revoked") },
    { failure: "team_access_not_granted", error: platformError("team_access_not_granted") },
    { failure: "account_inactive", error: platformError("account_inactive") },
    { failure: "HTTP 401", error: new WebAPIHTTPError(401, "Access denied", {}, "") },
    { failure: "HTTP 403", error: new WebAPIHTTPError(403, "Access denied", {}, "") },
    { failure: "outage", error: unavailable, retry: true, recoverable: true },
    { failure: "retry then revoked", error: platformError("token_revoked"), retry: true },
    { failure: "user_not_found", error: platformError("user_not_found") },
    { failure: "retry then missing", error: platformError("user_not_found"), retry: true },
    { failure: "missing user", result: { ok: true } },
    { failure: "wrong user", result: { ok: true, user: { id: "U999" } } },
    { failure: "unconfirmed scope error", error: new Error("missing_scope") },
  ])(
    "distinguishes revoked Slack access from an unavailable sender profile ($failure)",
    async ({ error, result, retry, recoverable }) => {
      const monitor = createMonitorTestContext();
      using warning = vi.spyOn(monitor.logger, "warn").mockImplementation(() => {});
      const info = vi.fn().mockResolvedValueOnce(activeProfile);
      if (retry) {
        info.mockRejectedValueOnce(unavailable);
      }
      if (result) {
        info.mockResolvedValue(result);
      } else {
        info.mockRejectedValue(error);
      }
      Object.assign(monitor.app.client, { users: { info } });
      const { getHandler } = setupInteractions({
        allowFrom: ["U123"],
        resolveUserName: monitor.resolveUserName,
      });
      await getHandler()(interaction());
      const source = captureInteraction.mock.calls[0]?.[2];
      await expect(source?.reauthorize()).resolves.toEqual(
        recoverable ? { unavailableProfile: { conversationSenderKeys: [] } } : false,
      );
      expect(info).toHaveBeenCalledTimes(retry ? 3 : 2);
      expect(warning).not.toHaveBeenCalled();
    },
  );

  it("accepts a confirmed sender without warning about profile access", async () => {
    const monitor = createMonitorTestContext();
    using warning = vi.spyOn(monitor.logger, "warn").mockImplementation(() => {});
    const info = vi.fn().mockResolvedValue(activeProfile);
    Object.assign(monitor.app.client, { users: { info } });
    const { getHandler } = setupInteractions({ resolveUserName: monitor.resolveUserName });
    await getHandler()(interaction());
    await expect(captureInteraction.mock.lastCall?.[2].reauthorize()).resolves.toEqual({
      senderName: "Ada",
    });
    expect(warning).not.toHaveBeenCalled();
  });

  it("refuses a deactivated sender even when the fresh Slack profile still has a name", async () => {
    const monitor = createMonitorTestContext();
    const user = { id: "U123", name: "Ada" };
    const info = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, user })
      .mockResolvedValue({
        ok: true,
        user: { ...user, deleted: true },
      });
    Object.assign(monitor.app.client, { users: { info } });
    const { getHandler } = setupInteractions({ resolveUserName: monitor.resolveUserName });
    await getHandler()(interaction());
    const source = captureInteraction.mock.calls[0]?.[2];
    expect(source?.context).toMatchObject({ SenderId: user.id, SenderName: user.name });
    await expect(source?.reauthorize()).resolves.toBe(false);
    expect(info).toHaveBeenCalledTimes(2);
  });

  it("rechecks channel access for the original actor when a queued interaction starts", async () => {
    let allowed = true;
    const resolveUserName = vi.fn(async () => ({ name: "Ada" }));
    const { getHandler } = setupInteractions({ isChannelAllowed: () => allowed, resolveUserName });
    await getHandler()(interaction());
    const source = captureInteraction.mock.calls[0]?.[2];
    expect(resolveUserName).toHaveBeenCalledOnce();
    expect(source?.context).toMatchObject({
      SenderId: "U123",
      SenderName: "Ada",
      From: "slack:channel:C1",
    });
    await expect(source?.reauthorize()).resolves.toEqual({ senderName: "Ada" });
    allowed = false;
    await expect(source?.reauthorize()).resolves.toBe(false);
  });

  it.each([
    "renamed",
    "outage",
    "nameless",
    "wrong room",
    "same",
    "stable ID",
    "wildcard",
    "disabled matching",
  ])("rechecks name-dependent room access before queued work (%s)", async (state) => {
    const channelsConfig = {
      "*": { users: [] },
      ...(state === "stable ID" ? { "channel:C1": { users: [] } } : {}),
      ...(state === "wildcard" ? {} : { "#restricted": { enabled: false, users: [] } }),
    };
    const allowNameMatching = state !== "disabled matching";
    const monitor = createMonitorTestContext({ channelsConfig, allowNameMatching });
    const channel = { id: "C1", name: "general", is_channel: true };
    const info = vi.fn().mockResolvedValueOnce({ ok: true, channel });
    if (state === "outage") {
      info.mockRejectedValue(new Error("Room unavailable"));
    } else if (state === "wrong room") {
      info.mockResolvedValue({ ok: true, channel: { ...channel, id: "C2" } });
    } else {
      const name = state === "nameless" ? undefined : state === "same" ? "general" : "restricted";
      info.mockResolvedValue({ ok: true, channel: { ...channel, name } });
    }
    Object.assign(monitor.app.client, { conversations: { info } });
    const { getHandler } = setupInteractions({
      channelsConfig,
      allowNameMatching,
      resolveChannelName: monitor.resolveChannelName,
      isChannelAllowed: monitor.isChannelAllowed.bind(monitor),
    });
    await getHandler()(interaction());
    const source = captureInteraction.mock.calls[0]?.[2];
    expect(info).toHaveBeenCalledOnce();
    const stable = ["stable ID", "wildcard", "disabled matching"].includes(state);
    await expect(source?.reauthorize()).resolves.toEqual(
      stable || state === "same" ? { senderName: undefined } : false,
    );
    expect(info).toHaveBeenCalledTimes(stable ? 1 : 2);
  });

  it.each([false, true])(
    "rechecks queued group DM access by name unless pinned by ID (%s)",
    async (pinned) => {
      const groupDmChannels = pinned ? ["channel:G1", "#general"] : ["#general"];
      const monitor = createMonitorTestContext({ groupDmEnabled: true, groupDmChannels });
      const channel = { id: "G1", name: "general", is_mpim: true };
      const info = vi
        .fn()
        .mockResolvedValueOnce({ ok: true, channel })
        .mockResolvedValue({ ok: true, channel: { ...channel, name: "restricted" } });
      Object.assign(monitor.app.client, { conversations: { info } });
      const { getHandler, ctx } = setupInteractions({
        allowFrom: ["U123"],
        resolveChannelName: monitor.resolveChannelName,
        isChannelAllowed: monitor.isChannelAllowed.bind(monitor),
      });
      Object.assign(ctx, { groupDmChannels });
      await getHandler()({ ...interaction(), body: actionBody({}, { channelId: "G1" }) });
      const source = captureInteraction.mock.calls[0]?.[2];
      await expect(source?.reauthorize()).resolves.toEqual(
        pinned ? { senderName: undefined } : false,
      );
      expect(info).toHaveBeenCalledTimes(pinned ? 1 : 2);
    },
  );

  it("checks the bound room on a Bolt shortcut with no available profile", async () => {
    const { createSlackShortcut } = await import("../../../interaction.test-api.js");
    const { installSlackTestRuntime } = await import("../../test-runtime.test-support.js");
    const { slackPlugin } = await import("../../../channel-plugin-api.js");
    const cfg: OpenClawConfig = {
      channels: {
        slack: {
          groupPolicy: "open",
          accounts: { team: {} },
          channels: {
            "team:T1:channel:C1": {},
            "team:T1:channel:C2": {
              toolsBySender: { "name:Ada": { deny: ["exec"] }, "*": { allow: ["exec"] } },
            },
          },
        },
      },
    };
    await withOpenClawTestState({ label: "slack-bound-shortcut" }, async ({ stateDir }) => {
      const sessionKey = "agent:main:slack:channel:c2";
      using inspected = inspectRoomBinding("C1", () => sessionKey);
      using touched = vi
        .spyOn(getSessionBindingService(), "touchAsync")
        .mockResolvedValue(undefined);
      const shortcut = createSlackShortcut({
        runtime: installSlackTestRuntime(),
        cfg,
        stateDir,
        actionTs: "1712345679.000002",
        senderId: "U901",
        profileFailure: "ongoing",
      });
      try {
        await shortcut.receive();
        const source = captureInteraction.mock.calls[0]?.[2];
        expect(source?.context).toMatchObject({
          SessionKey: sessionKey,
          SenderId: "U901",
          ChatId: "C1",
        });
        const room = { cfg, accountId: "team", groupSpace: "T1", groupId: "c2", senderId: "U901" };
        const resolve = slackPlugin.groups?.resolveToolPolicy;
        expect(resolve?.(room)).toEqual({ allow: ["exec"] });
        expect(resolve?.({ ...room, senderName: "Ada" })).toEqual({ deny: ["exec"] });
        await expect(source?.reauthorize()).resolves.toEqual({
          unavailableProfile: { conversationSenderKeys: ["name:Ada", "*"] },
        });
        expect(inspected).toHaveBeenCalledTimes(2);
        expect(touched).toHaveBeenCalledOnce();
      } finally {
        await shortcut.close();
      }
    });
  });

  it("checks the admitted fallback as well as a bound thread on profile outage", async () => {
    const sessionKey = "agent:main:slack:group:team:t1:channel:c2:thread:123.456";
    const channels = {
      C1: { users: [], toolsBySender: { "name:Lin": { deny: ["edit"] } } },
      "team:T1:channel:C2": { users: [], toolsBySender: { "name:Ada": { deny: ["exec"] } } },
      C99: { users: [], toolsBySender: { "name:Cedar": { deny: ["read"] } } },
    };
    using inspected = inspectRoomBinding("C1", () => sessionKey);
    using touched = vi.spyOn(getSessionBindingService(), "touchAsync").mockResolvedValue(undefined);
    const { getHandler, resolveSessionKey } = setupInteractions({
      cfg: { channels: { slack: { channels } } },
      channelsConfig: channels,
      resolveUserName: async () => ({
        error: unavailable,
      }),
    });
    resolveSessionKey.mockImplementation(createMonitorTestContext().resolveSlackSystemEventRoute);
    await getHandler()(interaction());
    expect(captureInteraction).toHaveBeenCalledWith("main", sessionKey, expect.anything());
    const source = captureInteraction.mock.calls[0]?.[2];
    await expect(source?.reauthorize()).resolves.toEqual({
      unavailableProfile: { conversationSenderKeys: ["name:Ada", "name:Lin"] },
    });
    expect(inspected).toHaveBeenCalledTimes(2);
    expect(touched).toHaveBeenCalledOnce();
  });

  it.each(["C1", "*"])(
    "limits profile outage checks to the matched Slack scope %s",
    async (scope) => {
      const channels = {
        [scope]: { users: [], toolsBySender: { "name:Ada": { deny: ["edit"] } } },
        C99: { users: [], toolsBySender: { "name:Cedar": { deny: ["read"] } } },
      };
      const { getHandler } = setupInteractions({
        cfg: { channels: { slack: { channels } } },
        channelsConfig: channels,
        resolveUserName: async () => ({
          error: unavailable,
        }),
      });
      await getHandler()(interaction());
      const source = captureInteraction.mock.calls[0]?.[2];
      await expect(source?.reauthorize()).resolves.toEqual({
        unavailableProfile: { conversationSenderKeys: ["name:Ada"] },
      });
    },
  );

  it("drops an interaction when its policy retires during plugin dispatch", async () => {
    const { started, dispatch } = pauseDispatch();
    const { ctx, app, getHandler } = setupInteractions();
    const handling = getHandler()(interaction());
    await started.promise;
    Object.assign(ctx, { isRuntimePolicyCurrent: () => false });
    dispatch.resolve({ matched: false, handled: false, duplicate: false });
    await handling;
    expect(enqueueSessionEventMock).not.toHaveBeenCalled();
    expect(app.client.chat.update).not.toHaveBeenCalled();
  });

  it("hands an agent button to the message owner as the tapper's message", async () => {
    const { getHandler, handleSlackMessage } = setupInteractions();
    await getHandler()({
      ack,
      body: actionBody({ text: "Choose", blocks: [] }),
      action: {
        type: "button",
        action_id: "openclaw:callback_button:1:1",
        action_ts: "1700000000.000100",
        value: "::/pick a",
        text: plainText("Choose"),
      },
    });
    expect(handleSlackMessage).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        channel: "C1",
        user: "U123",
        text: "callback_data: /pick a",
        ts: "1700000000.000100",
      }),
      expect.objectContaining({ source: "block_action", wasMentioned: true, awaitDispatch: true }),
    );
    expect(dispatchPluginInteractiveHandlerMock.mock.calls[0]?.[0].data).toBe("::/pick a");
    expect(enqueueSessionEventMock).not.toHaveBeenCalled();
  });

  it("lets a plugin that owns the namespace handle a marked button first", async () => {
    dispatchPluginInteractiveHandlerMock.mockResolvedValueOnce({
      matched: true,
      handled: true,
      duplicate: false,
    });
    const { getHandler, handleSlackMessage } = setupInteractions();
    await getHandler()({
      ack,
      body: actionBody({ text: "Deploy", blocks: [] }),
      action: {
        type: "button",
        action_id: "openclaw:callback_button:1:1",
        value: "::deploy:prod",
        text: plainText("Deploy"),
      },
    });
    expect(handleSlackMessage).not.toHaveBeenCalled();
  });
});
