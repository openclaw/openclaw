import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ErrorCodes,
  GatewayErrorDetailCodes,
} from "../../../packages/gateway-protocol/src/index.js";
import { createDeferred } from "../../../test/helpers/promise.js";
import { jsonResult } from "../../agents/tools/common.js";
import type { ChannelPlugin } from "../../channels/plugins/types.public.js";
import { createChannelPartialDeliveryError } from "../../channels/turn/delivery-result.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import type { SessionTranscriptAppendResult } from "../../config/sessions/transcript.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { ignoreMissingPath } from "../../infra/errno.js";
import { OutboundDeliveryError } from "../../infra/outbound/deliver-types.js";
import { resolveOutboundTargetWithPlugin } from "../../infra/outbound/targets-resolve-shared.js";
import { buildOutboundMediaLoadOptions } from "../../media/load-options.js";
import { loadWebMediaRaw } from "../../media/web-media.js";
import { resetPluginRuntimeStateForTest, setActivePluginRegistry } from "../../plugins/runtime.js";
import { AGENT_HARNESS_SESSION_KEY_RESERVED_MESSAGE } from "../../sessions/agent-harness-session-key.js";
import { chatRef } from "../../sessions/chat-ref.js";
import { prepareUserProfileCatalog } from "../../state/user-profile-list.js";
import { ensureProfileForEmail } from "../../state/user-profiles.js";
import { loadBundledPluginFacade } from "../../test-utils/bundled-plugin-public-surface.js";
import {
  createChannelTestPluginBase,
  createTestRegistry,
} from "../../test-utils/channel-plugins.js";
import { captureEnv, setTestEnvValue } from "../../test-utils/env.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { bindInProcessSessionDeliveryGeneration } from "../in-process-session-delivery.js";
import { DEDUPE_MAX, DEDUPE_TTL_MS } from "../server-constants.js";
import { startGatewayMaintenanceTimers } from "../server-maintenance.js";
import { gatewayProfile } from "../server/client-fixtures.test-support.js";
import { createGatewayMaintenanceStateForTest } from "../test-helpers.maintenance-state.js";
import { registerSendDeliveryAttemptTests } from "./send.delivery-attempt.test-support.js";
import { registerMessageActionProvenanceTests } from "./send.message-action-provenance.test-support.js";
import { registerSendSessionRoutingTests } from "./send.session-routing.test-support.js";
import {
  agentRuntimeClientForTests as agentRuntimeClient,
  createMessageActionTurnClientForTests,
  createTelegramSourceSendRequest,
  directCliClientForTests as directCliClient,
  firstRespondCall,
  messageActionClientForTests,
  resolveAgentIdFromSessionKeyForTests,
} from "./send.test-helpers.js";
import {
  createMessageMethodPluginFixtures,
  createMessageMethodTestDriver,
  makeContext,
} from "./send.test-support.js";
import { registerSendUploadPolicyTests } from "./send.upload-policy.test-support.js";
import type { GatewayRequestContext } from "./types.js";

type ResolveOutboundTarget = typeof import("../../infra/outbound/targets.js").resolveOutboundTarget;

function transcriptResult(messageId: string): SessionTranscriptAppendResult {
  return {
    ok: true,
    target: { sessionId: "x", sessionKey: "x", storePath: "/tmp/sessions.json" },
    messageId,
  };
}

const mocks = vi.hoisted(() => ({
  deliverOutboundPayloads: vi.fn(),
  appendAssistantMessageToSessionTranscript: vi.fn<() => Promise<SessionTranscriptAppendResult>>(
    async () => transcriptResult("message-x"),
  ),
  recordSessionMetaFromInbound: vi.fn(async () => ({ ok: true })),
  resolveOutboundTarget: vi.fn<ResolveOutboundTarget>(),
  resolveOutboundSessionRoute: vi.fn(),
  ensureOutboundSessionEntry: vi.fn(async () => undefined),
  resolveMessageChannelSelection: vi.fn(),
  dispatchChannelMessageAction: vi.fn(),
  sendPoll: vi.fn<NonNullable<NonNullable<ChannelPlugin["outbound"]>["sendPoll"]>>(),
  getChannelPlugin: vi.fn(),
  loadOpenClawPlugins: vi.fn(),
  loadSessionEntry:
    vi.fn<
      (sessionKey: string) => { canonicalKey: string; entry: { sessionId: string } | undefined }
    >(),
}));

vi.mock("../../config/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../config/config.js")>()),
  getRuntimeConfig: () => ({}),
}));

vi.mock("../../channels/plugins/index.js", () => ({
  getLoadedChannelPlugin: mocks.getChannelPlugin,
  getChannelPlugin: mocks.getChannelPlugin,
  normalizeChannelId: (value: string) => (value === "webchat" ? null : value),
}));

vi.mock("../../channels/plugins/message-action-dispatch.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../channels/plugins/message-action-dispatch.js")>()),
  dispatchChannelMessageAction: mocks.dispatchChannelMessageAction,
  prepareExternalMessageActionTargetForResolution: (ctx: { params: Record<string, unknown> }) => ({
    params: ctx.params,
  }),
  shouldDeferExternalMessageActionTargetResolution: () => false,
}));

const TEST_AGENT_WORKSPACE = "/tmp/openclaw-test-workspace";
let sendHandlers: typeof import("./send.js").sendHandlers;

vi.mock("../../agents/agent-scope.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/agent-scope.js")>()),
  resolveSessionAgentId: ({
    sessionKey,
    agentId,
  }: {
    sessionKey?: string;
    config?: unknown;
    agentId?: string;
  }) => resolveAgentIdFromSessionKeyForTests({ sessionKey, agentId }),
  resolveAgentConfig: () => undefined,
  resolveDefaultAgentId: () => "main",
  resolveAgentWorkspaceDir: () => TEST_AGENT_WORKSPACE,
}));

vi.mock("../../plugins/loader.js", () => ({
  loadOpenClawPlugins: mocks.loadOpenClawPlugins,
  resolveRuntimePluginRegistry: vi.fn(),
}));

vi.mock("../../infra/outbound/channel-bootstrap.runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../infra/outbound/channel-bootstrap.runtime.js")>()),
  bootstrapOutboundChannelPlugin: vi.fn(),
  bootstrapOutboundChannelPluginAsync: vi.fn(),
}));

vi.mock("../../infra/outbound/targets.js", () => ({
  resolveOutboundTarget: mocks.resolveOutboundTarget,
}));

vi.mock("../../infra/outbound/outbound-session.js", () => ({
  resolveOutboundSessionRoute: mocks.resolveOutboundSessionRoute,
  ensureOutboundSessionEntry: mocks.ensureOutboundSessionEntry,
}));

vi.mock("../../infra/outbound/channel-selection.js", () => ({
  resolveMessageChannelSelection: mocks.resolveMessageChannelSelection,
}));

vi.mock("../../infra/outbound/deliver.js", () => ({
  deliverOutboundPayloads: mocks.deliverOutboundPayloads,
  deliverOutboundPayloadsInternal: mocks.deliverOutboundPayloads,
}));

vi.mock("../../config/sessions.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../config/sessions.js")>()),
  appendAssistantMessageToSessionTranscript: mocks.appendAssistantMessageToSessionTranscript,
  recordSessionMetaFromInbound: mocks.recordSessionMetaFromInbound,
}));

// mock-isolation: Send-method fixtures bind synthetic session rows without opening session storage.
vi.mock("../session-utils-store-worker.js", () => ({
  loadGatewaySessionEntryReadOnlyInWorker: async (params: { key: string }) =>
    mocks.loadSessionEntry(params.key),
}));

const {
  invokeGatewayMessageMethod,
  runSendWithClient: sendWithClient,
  runPoll,
  runMessageActionRequest: actionWithClient,
  runTelegramTerminalAction: terminalAction,
} = createMessageMethodTestDriver(() => sendHandlers);

const terminalRequest = {
  sessionId: "session-terminal",
  idempotencyKey: "idem-terminal",
  sourceTurnId: "channel-user:v1:terminal",
  toolCallId: "tool-terminal",
  message: "terminal reply",
};
const runTelegramTerminalAction = (params: Partial<Parameters<typeof terminalAction>[0]> = {}) =>
  terminalAction({ ...terminalRequest, ...params });

function runSendWithClient(...[params, ...args]: Parameters<typeof sendWithClient>) {
  return sendWithClient(
    {
      to: "channel:C1",
      message: "hello",
      channel: "slack",
      idempotencyKey: "send-test",
      ...params,
    },
    ...args,
  );
}
const runSend = runSendWithClient;

function runMessageActionRequest(...[params, ...args]: Parameters<typeof actionWithClient>) {
  return actionWithClient(
    { channel: "slack", action: "send", idempotencyKey: "action-test", ...params },
    ...args,
  );
}

function startRequest(
  request: Record<string, unknown>,
  options: Partial<Omit<Parameters<typeof invokeGatewayMessageMethod>[0], "request" | "respond">>,
) {
  const respond = vi.fn();
  const promise = invokeGatewayMessageMethod({
    method: "message.action",
    ...options,
    context: options.context ?? makeContext(),
    request,
    respond,
  });
  return { respond, promise };
}

async function withTempOpenClawStateDir<T>(test: (stateDir: string) => Promise<T>): Promise<T> {
  const envSnapshot = captureEnv(["OPENCLAW_STATE_DIR"]);
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "gateway-send-state-"));
  setTestEnvValue("OPENCLAW_STATE_DIR", stateDir);
  try {
    return await test(stateDir);
  } finally {
    envSnapshot.restore();
    await fs.rm(stateDir, { recursive: true, force: true });
  }
}

async function stagedOutboundFiles(stateDir: string) {
  return (
    (await fs.readdir(path.join(stateDir, "media", "outbound")).catch(ignoreMissingPath)) ?? []
  );
}

function mockArgument(calls: unknown[][], index = 0): Record<string, any> | undefined {
  return calls.at(index)?.[0] as ReturnType<typeof mockArgument>;
}
const deliveryCall = (index = 0) => mockArgument(mocks.deliverOutboundPayloads.mock.calls, index);
const appendTranscriptCall = (index = 0) =>
  mockArgument(mocks.appendAssistantMessageToSessionTranscript.mock.calls, index);
const lastDispatchChannelMessageActionCall = () =>
  mockArgument(mocks.dispatchChannelMessageAction.mock.calls, -1);
const ensureSessionEntryCall = (index = 0) =>
  mockArgument(mocks.ensureOutboundSessionEntry.mock.calls, index);

function mockDeliverySuccess(messageId: string) {
  mocks.deliverOutboundPayloads.mockResolvedValue([{ messageId, channel: "slack" }]);
}

const { registerMessageThreadAddressingPlugin, registerMessageActionPlugin, routePlugin } =
  createMessageMethodPluginFixtures(mocks);

async function expectRejectedSend(params: Record<string, unknown>, message: string) {
  const { respond } = await runSend({ message: "hi", ...params });
  const response = firstRespondCall(respond);
  expect(response[0]).toBe(false);
  expect(response[1]).toBeUndefined();
  expect(response[2]?.message).toContain(message);
  expect(mocks.deliverOutboundPayloads).not.toHaveBeenCalled();
  return response;
}

function fixedStoreContext(): GatewayRequestContext {
  return makeContext(() => ({
    session: { store: "/tmp/shared-sessions.sqlite", scope: "global" },
    agents: {
      ownership: "explicit",
      entries: { ops: {}, research: {} },
      defaults: { sessionStore: { agentId: "ops" } },
    },
  }));
}

function mockMutableMessageRouteAccounts(resolveDefaultAccountId: (channel: string) => string) {
  mocks.getChannelPlugin.mockImplementation((channel: string) =>
    routePlugin(channel, {
      listAccountIds: () => ["primary", "secondary"],
      defaultAccountId: () => resolveDefaultAccountId(channel),
    }),
  );
}

function startDedupeMaintenance(context: GatewayRequestContext) {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-07-26T00:00:00Z"));
  return startGatewayMaintenanceTimers({
    ...createGatewayMaintenanceStateForTest(),
    dedupe: context.dedupe,
  });
}

function dedupeRouteFixture() {
  let defaultAccountId = "primary";
  mockMutableMessageRouteAccounts(() => defaultAccountId);
  const context = makeContext(),
    maintenance = startDedupeMaintenance(context);
  return {
    context,
    invoke: (idempotencyKey: string) =>
      startRequest(
        {
          channel: "slack",
          action: "send",
          params: { target: "channel:current", message: "hi" },
          idempotencyKey,
        },
        { context },
      ),
    changeDefault: () => {
      defaultAccountId = "secondary";
    },
    close: async () => {
      await maintenance.stopPeriodicTasks();
      await maintenance.skillUsageCleanup();
      vi.useRealTimers();
    },
  };
}

function expectFailure(respond: ReturnType<typeof vi.fn>, error: Record<string, unknown>) {
  const response = firstRespondCall(respond);
  expect(response[0]).toBe(false);
  expect(response[2]).toMatchObject(error);
  return response;
}

function expectCall(mock: ReturnType<typeof vi.fn>, fields: Record<string, unknown>) {
  expect(mock).toHaveBeenCalledWith(expect.objectContaining(fields));
}

const waitForCalls = (mock: ReturnType<typeof vi.fn>, count = 1) =>
  vi.waitFor(() => expect(mock).toHaveBeenCalledTimes(count));

function expectSuccess(respond: ReturnType<typeof vi.fn>, payload?: unknown, channel?: string) {
  const response = firstRespondCall(respond);
  expect(response[0]).toBe(true);
  expect(response[2]).toBeUndefined();
  if (payload !== undefined) {
    expect(response[1]).toEqual(payload);
  }
  if (channel !== undefined) {
    expect(response[3]?.channel).toBe(channel);
  }
  return response;
}

describe("gateway send conversation ownership", () => {
  let registrySeq = 0;

  beforeAll(async () => {
    ({ sendHandlers } = await import("./send.js"));
    await import("../../infra/outbound/message-action-runner.js");
  });

  afterEach(() => {
    clearRuntimeConfigSnapshot();
    resetPluginRuntimeStateForTest();
  });

  beforeEach(async () => {
    vi.clearAllMocks();
    registrySeq += 1;
    setActivePluginRegistry(createTestRegistry([]), `send-test-${registrySeq}`);
    mocks.loadSessionEntry.mockImplementation((sessionKey: string) => ({
      canonicalKey: sessionKey,
      entry: undefined,
    }));
    mocks.resolveOutboundTarget.mockResolvedValue({ ok: true, to: "resolved" });
    mocks.resolveOutboundSessionRoute.mockImplementation(
      async ({ agentId, channel }: { agentId?: string; channel?: string }) => ({
        sessionKey:
          channel === "slack"
            ? `agent:${agentId ?? "main"}:slack:channel:resolved`
            : `agent:${agentId ?? "main"}:${channel ?? "main"}:resolved`,
      }),
    );
    mocks.resolveMessageChannelSelection.mockImplementation(async ({ channel = "slack" }) => ({
      channel,
      plugin: mocks.getChannelPlugin(channel),
      configured: [channel],
    }));
    mocks.dispatchChannelMessageAction.mockResolvedValue({
      details: { action: "handled" },
    });
    mocks.sendPoll.mockResolvedValue({ messageId: "poll-1" });
    mocks.getChannelPlugin.mockImplementation((channel: string) => routePlugin(channel));
  });

  it.each([
    ["missing", "Unknown account"],
    ["disabled", "is disabled"],
    ["sut", "does not match"],
  ] as const)(
    "rejects message.action account %s before provider code",
    async (accountId, expectedError) => {
      const resolveAccountAsync = vi.fn(
        async (_cfg: unknown, resolvedAccountId?: string | null) => ({
          enabled: resolvedAccountId !== "disabled",
        }),
      );
      mocks.getChannelPlugin.mockReturnValue(
        routePlugin("slack", {
          listAccountIds: () => ["default", "sut", "disabled"],
          resolveAccountAsync,
          resolveAccount: (_cfg: unknown, resolvedAccountId?: string | null) => ({
            enabled: resolvedAccountId !== "disabled",
          }),
        }),
      );

      const { respond } = await runMessageActionRequest({
        accountId,
        params: { target: "channel:current", message: "hi", accountId: "default" },
      });
      const response = firstRespondCall(respond);
      expect(response[0]).toBe(false);
      expect(response[2]?.code).toBe(ErrorCodes.INVALID_REQUEST);
      expect(JSON.stringify(response[2])).toContain(expectedError);
      expect(mocks.dispatchChannelMessageAction).not.toHaveBeenCalled();
      if (accountId === "missing") {
        expect(resolveAccountAsync).not.toHaveBeenCalled();
      }
    },
  );

  it("uses the resolved runtime config when the source snapshot matches", async () => {
    const sourceAccount = {
      token: { source: "env", provider: "default", id: "DISCORD_BOT_TOKEN_DRCLAW" },
    } as const;
    const sourceConfig = { channels: { discord: { accounts: { drclaw: sourceAccount } } } };
    const runtimeAccount = { token: "resolved-token" };
    const runtimeConfig = {
      channels: { discord: { enabled: true, accounts: { drclaw: runtimeAccount } } },
      plugins: { allow: ["discord"] },
    };
    setRuntimeConfigSnapshot(runtimeConfig, sourceConfig);
    const { respond } = await runMessageActionRequest(
      {
        channel: "discord",
        action: "channel-info",
        params: { channelId: "123", accountId: "drclaw" },
      },
      null,
      makeContext(() => sourceConfig),
    );
    expect(lastDispatchChannelMessageActionCall()?.cfg).toBe(runtimeConfig);
    expect(firstRespondCall(respond)[0]).toBe(true);
  });

  it("does not share message.action idempotency results across authority origins", async () => {
    const context = makeContext();
    const controller = new AbortController();
    const firstDeferred = createDeferred<{ details: { action: string } }>();
    const secondDeferred = createDeferred<{ details: { action: string } }>();
    mocks.dispatchChannelMessageAction
      .mockReturnValueOnce(firstDeferred.promise)
      .mockReturnValueOnce(secondDeferred.promise);
    const params = {
      channel: "slack",
      action: "read",
      params: { channelId: "C1", limit: 1 },
      idempotencyKey: "idem-action-mixed-authority",
    };
    const sessionKey = "agent:main:slack:channel:C1";

    const direct = startRequest(
      { ...params, conversationReadOrigin: "direct-operator" },
      {
        context,
        signal: controller.signal,
        requestId: "direct",
      },
    );
    const delegated = startRequest(
      { ...params, sessionKey, agentId: "main", conversationReadOrigin: "direct-operator" },
      {
        context,
        requestId: "delegated",
        client: { ...directCliClient(), ...messageActionClientForTests(sessionKey) } as never,
      },
    );

    await waitForCalls(mocks.dispatchChannelMessageAction, 2);
    expect(mocks.dispatchChannelMessageAction.mock.calls[0]?.[0]).toMatchObject({
      conversationReadOrigin: "direct-operator",
      abortSignal: controller.signal,
    });
    expect(mocks.dispatchChannelMessageAction.mock.calls[1]?.[0]).toMatchObject({
      conversationReadOrigin: "delegated",
    });

    firstDeferred.resolve({ details: { action: "direct" } });
    secondDeferred.resolve({ details: { action: "delegated" } });
    await Promise.all([direct.promise, delegated.promise]);
    expect(firstRespondCall(direct.respond)?.[1]).toEqual({ action: "direct" });
    expect(firstRespondCall(delegated.respond)?.[1]).toEqual({ action: "delegated" });
    expect(mocks.appendAssistantMessageToSessionTranscript).not.toHaveBeenCalled();
  });

  function topicRoutingContext(withMediaLimits = false, agentId = "qa") {
    const cfg: OpenClawConfig = {
      agents: { entries: { [agentId]: {} } },
      channels: {
        telegram: {
          accounts: {
            default: withMediaLimits ? { mediaMaxMb: 5 / (1024 * 1024) } : {},
            builds: withMediaLimits ? { mediaMaxMb: 7 / (1024 * 1024) } : {},
          },
        },
      },
      bindings: [
        {
          agentId,
          match: {
            channel: "telegram",
            accountId: "default",
            peer: { kind: "group", id: "-1001" },
          },
        },
        {
          agentId,
          match: {
            channel: "telegram",
            accountId: "builds",
            peer: { kind: "group", id: "-1001:topic:77" },
          },
        },
        {
          agentId,
          match: {
            channel: "telegram",
            accountId: "builds",
            peer: { kind: "group", id: "-1002" },
          },
        },
      ],
    };
    return makeContext(() => cfg);
  }

  function resolveCurrentChannelId({
    to,
    threadId,
  }: {
    to: string;
    threadId?: string | number | null;
  }) {
    return threadId == null ? to : `${to}:topic:${threadId}`;
  }

  function registerTopicSendPlugin(threading: ChannelPlugin["threading"] = {}) {
    const plugin = registerMessageActionPlugin({
      chatType: "group",
      threading: {
        ...threading,
        deliveryThreadIds: {
          send: ({ threadId }) => (threadId === "-1001:topic:77" ? "77" : undefined),
        },
        resolveCurrentChannelId,
      },
    });
    plugin.config = { ...plugin.config, listAccountIds: () => ["default", "builds"] };
    plugin.messaging = { ...plugin.messaging, inferTargetChatType: () => "group" };
    return plugin;
  }

  it("checks a scoped send once across Gateway binding and runner admission", async () => {
    const plugin = registerTopicSendPlugin();
    const parsed: unknown[] = [];
    plugin.threading!.deliveryThreadIds!.send = ({ threadId }) => {
      parsed.push(threadId);
      return (to) => {
        if (threadId !== to + ":topic:77") {
          throw new Error("Wrong thread recipient");
        }
        return 77;
      };
    };
    const request = await runMessageActionRequest(
      {
        channel: "telegram",
        agentId: "qa",
        idempotencyKey: "selected-id",
        params: { target: "-1001", threadId: "-1001:topic:77", message: "ship" },
      },
      directCliClient(),
      topicRoutingContext(true),
    );
    expect(firstRespondCall(request.respond)[0]).toBe(true);
    expect(parsed).toEqual(["-1001:topic:77"]);
    expect(lastDispatchChannelMessageActionCall()).toMatchObject({
      accountId: "builds",
      params: { to: "-1001", threadId: "77" },
    });
  });

  it.each(["malformed", "wrong recipient", "revoked upload", "default limit"] as const)(
    "validates an unbound delivery before staging the buffer for %s",
    async (reason) => {
      const plugin = registerTopicSendPlugin();
      let enabled = true;
      const selected = vi.fn(({ threadId }: Readonly<Record<string, unknown>>) => {
        if (reason === "malformed") {
          throw new Error("Expected a root event");
        }
        if (reason === "revoked upload") {
          enabled = false;
        }
        if (reason === "wrong recipient") {
          return (to: string) => {
            if (threadId !== to + ":topic:77") {
              throw new Error("Wrong thread recipient");
            }
            return "77";
          };
        }
        return "77";
      });
      plugin.threading!.deliveryThreadIds!.send = selected;
      const cfg = topicRoutingContext(reason === "default limit").getRuntimeConfig();
      await withTempOpenClawStateDir(async (stateDir) => {
        const request = await runMessageActionRequest(
          {
            channel: "telegram",
            params: {
              target: "-1001",
              threadId: reason === "wrong recipient" ? "-1002:topic:77" : "77",
              message: "hi",
              buffer: Buffer.from("abcdef").toString("base64"),
              filename: "note.txt",
            },
          },
          directCliClient(),
          makeContext(() => ({ ...cfg, gateway: { uploads: { enabled } } })),
        );
        const [ok, , error] = firstRespondCall(request.respond);
        expect(ok).toBe(false);
        expect(error?.message).toContain(
          {
            malformed: "Expected a root event",
            "wrong recipient": "Wrong thread recipient",
            "revoked upload": "uploads are disabled",
            "default limit": "Media too large: 6 bytes (limit: 5 bytes)",
          }[reason],
        );
        expect(selected).toHaveBeenCalledOnce();
        expect(await stagedOutboundFiles(stateDir)).toEqual([]);
        expect(mocks.dispatchChannelMessageAction).not.toHaveBeenCalled();
        expect(mocks.deliverOutboundPayloads).not.toHaveBeenCalled();
        expect(mocks.ensureOutboundSessionEntry).not.toHaveBeenCalled();
      });
    },
  );

  it.each(["send", "message.action"] as const)(
    "checks the selected account before staging a scoped %s upload",
    async (method) => {
      let enabled = true;
      const prepareThreadUpload = vi.fn<
        NonNullable<NonNullable<ChannelPlugin["threading"]>["prepareThreadUpload"]>
      >(async () => {
        throw new Error("Wrong thread recipient");
      });
      registerTopicSendPlugin({ prepareThreadUpload });
      mocks.resolveOutboundTarget.mockResolvedValue({ ok: true, to: "-1001" });
      const cfg = topicRoutingContext(true).getRuntimeConfig();
      const context = makeContext(() => ({ ...cfg, gateway: { uploads: { enabled } } }));
      const client = { connect: { ...directCliClient().connect, scopes: ["operator.write"] } };
      const attempt = async (key: string, buffer: string) => {
        const request = {
          channel: "telegram",
          accountId: "builds",
          agentId: "qa",
          idempotencyKey: key,
        };
        const upload = { threadId: "-1001:topic:77", buffer, filename: "note.txt", message: "hi" };
        const { respond } =
          method === "send"
            ? await runSend({ ...request, to: "-1001", ...upload }, client, context)
            : await runMessageActionRequest(
                { ...request, params: { target: "-1001", ...upload } },
                client,
                context,
              );
        const [ok, , error] = firstRespondCall(respond);
        expect(ok).toBe(false);
        return error?.message;
      };
      await withTempOpenClawStateDir(async (stateDir) => {
        expect(await attempt("large", Buffer.from("12345678").toString("base64"))).toContain(
          "Media too large",
        );
        expect(await attempt("invalid", "!!")).toContain("invalid base64");
        expect(prepareThreadUpload).not.toHaveBeenCalled();
        const buffer = Buffer.from("123456").toString("base64");
        expect(await attempt("wrong", buffer)).toContain("Wrong thread recipient");
        expect(prepareThreadUpload).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ accountId: "builds", to: "-1001", threadId: "77" }),
        );
        prepareThreadUpload.mockImplementationOnce(async () => {
          enabled = false;
          return undefined;
        });
        expect(await attempt("revoked", buffer)).toContain("uploads are disabled");
        expect(prepareThreadUpload).toHaveBeenCalledTimes(2);
        expect(await stagedOutboundFiles(stateDir)).toEqual([]);
        expect(mocks.dispatchChannelMessageAction).not.toHaveBeenCalled();
        expect(mocks.ensureOutboundSessionEntry).not.toHaveBeenCalled();
        expect(mocks.deliverOutboundPayloads).not.toHaveBeenCalled();
      });
    },
  );

  it("checks the same buffer against the topic and parent account limits before dispatch", async () => {
    registerTopicSendPlugin();
    const context = topicRoutingContext(true);
    const buffer = Buffer.from("abcdef").toString("base64");
    const send = (threadId: string) =>
      runMessageActionRequest(
        {
          channel: "telegram",
          agentId: "qa",
          idempotencyKey: "media-" + threadId,
          params: { target: "-1001", threadId, message: "hi", buffer, filename: "note.txt" },
        },
        directCliClient(),
        context,
      );
    await withTempOpenClawStateDir(async () => {
      mocks.dispatchChannelMessageAction.mockResolvedValueOnce(jsonResult({ ok: true }));
      const allowed = await send("-1001:topic:77");
      expect(firstRespondCall(allowed.respond)[0]).toBe(true);
      expect(lastDispatchChannelMessageActionCall()?.accountId).toBe("builds");
      expect(lastDispatchChannelMessageActionCall()?.params).not.toHaveProperty("buffer");
      const rejected = firstRespondCall((await send("78")).respond);
      expect(rejected[0]).toBe(false);
      expect(rejected[2]?.message).toContain("Media too large: 6 bytes (limit: 5 bytes)");
      expect(mocks.dispatchChannelMessageAction).toHaveBeenCalledOnce();
    });
  });

  it("reserves the inherited topic sender for a scheduled Gateway send", async () => {
    const sessionKey = "agent:main:cron:scheduled-topic:run:fixture";
    const turn = createMessageActionTurnClientForTests({
      sessionKey,
      runId: "scheduled-topic-send",
      scheduled: { policy: { version: 1, mode: "trusted" }, assertCurrent: () => {} },
    });
    using _ = { [Symbol.dispose]: turn.close };
    const resolveAutoThreadId = vi.fn(() => "77");
    registerTopicSendPlugin({ resolveAutoThreadId });
    const request = await runMessageActionRequest(
      {
        channel: "telegram",
        sessionKey,
        params: { target: "-1001", message: "scheduled update" },
        idempotencyKey: "scheduled-topic",
      },
      turn.client,
      { ...turn.context, getRuntimeConfig: topicRoutingContext(false, "main").getRuntimeConfig },
    );
    expect(firstRespondCall(request.respond)[0]).toBe(true);
    expect(resolveAutoThreadId).toHaveBeenCalledOnce();
    expect(lastDispatchChannelMessageActionCall()).toMatchObject({
      accountId: "builds",
      params: { accountId: "builds", threadId: "77" },
    });
  });

  it.each([undefined, "", "77"])(
    "keeps the automatic thread decision %s from account reservation through Gateway dispatch",
    async (initial) => {
      const resolveAutoThreadId = vi.fn(({ accountId }: { accountId?: string | null }) =>
        accountId ? "88" : initial,
      );
      registerTopicSendPlugin({ resolveAutoThreadId });
      const request = await runMessageActionRequest(
        {
          channel: "telegram",
          agentId: "qa",
          sessionKey: "agent:qa:telegram:group:-1001",
          params: { target: "-1001", message: "hi" },
          toolContext: { currentMessageId: "123", replyToMode: "all" },
          idempotencyKey: `thread-resolution-${initial ?? "parent"}`,
        },
        undefined,
        topicRoutingContext(),
      );
      expect(firstRespondCall(request.respond)[0]).toBe(true);
      expect(resolveAutoThreadId).toHaveBeenCalledOnce();
      expect(resolveAutoThreadId.mock.calls[0]?.[0].accountId).toBeUndefined();
      const dispatched = lastDispatchChannelMessageActionCall();
      expect(dispatched?.accountId).toBe(initial ? "builds" : "default");
      expect(dispatched?.params.threadId).toBe(initial || undefined);
      if (!initial) {
        expect(dispatched?.params.replyTo).toBe("123");
      }
    },
  );

  it.each(["threadId", "thread_id"])(
    "resolves the directory recipient before reserving a bot with blank %s",
    async (field) => {
      const context = topicRoutingContext();
      const resolveAutoThreadId = vi.fn(({ to }: { to: string }) =>
        to === "-1001" ? "77" : undefined,
      );
      const plugin = registerTopicSendPlugin({ resolveAutoThreadId });
      const listGroups = vi.fn(async () => [{ kind: "group" as const, id: "-1001" }]);
      plugin.directory = { listGroups };
      plugin.messaging = {
        ...plugin.messaging,
        targetResolver: { looksLikeId: (raw) => raw.startsWith("-") },
      };
      const send = () =>
        runMessageActionRequest(
          {
            channel: "telegram",
            agentId: "qa",
            sessionKey: "agent:qa:telegram:group:-1001",
            params: { target: "channel:-1001", [field]: "  ", message: "hi" },
            toolContext: {
              currentMessageId: "123",
              currentThreadTs: "77",
              currentChannelId: "-1001",
            },
            idempotencyKey: "directory-" + field,
          },
          undefined,
          context,
        );
      const first = firstRespondCall((await send()).respond);
      expect(first[0]).toBe(true);
      expect(lastDispatchChannelMessageActionCall()).toMatchObject({
        accountId: "builds",
        params: { to: "-1001", target: "-1001", threadId: "77" },
      });
      const replay = firstRespondCall((await send()).respond);
      expect(replay[3]?.cached).toBe(true);
      expect(mocks.dispatchChannelMessageAction).toHaveBeenCalledOnce();
      expect(listGroups).toHaveBeenCalledOnce();
      expect(resolveAutoThreadId).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ to: "-1001", accountId: undefined }),
      );
    },
  );

  it.each([
    { action: "send", threadId: "77", to: "-1001" },
    { action: "thread-close", threadId: "77", to: "-1001" },
    { action: "topic-create", threadId: undefined, to: "-1002" },
  ] as const)(
    "resolves a direct directory recipient before reserving $action",
    async ({ action, threadId, to }) => {
      const context = topicRoutingContext();
      const listGroups = vi.fn(async () => [{ id: to, name: "Work", kind: "group" as const }]);
      const resolveAutoThreadId = vi.fn(() => "88");
      const plugin = routePlugin("telegram");
      mocks.getChannelPlugin.mockReturnValue({
        ...plugin,
        directory: { listGroups },
        messaging: {
          targetResolver: { looksLikeId: (raw: string) => raw.startsWith("-") },
          inferTargetChatType: () => "group",
        },
        threading: {
          resolveCurrentChannelId,
          resolveAutoThreadId,
        },
      });
      const send = (accountId?: string) =>
        runMessageActionRequest(
          {
            channel: "telegram",
            action,
            agentId: "qa",
            conversationReadOrigin: "direct-operator",
            idempotencyKey: "direct-directory-" + action,
            ...(accountId ? { accountId } : {}),
            params: {
              target: "channel:Work",
              ...(threadId ? { thread_id: threadId } : { name: "Builds" }),
              ...(action === "send" ? { message: "Update" } : {}),
            },
          },
          directCliClient(),
          context,
        );
      const first = firstRespondCall((await send()).respond);
      expect(first[0]).toBe(true);
      expect(lastDispatchChannelMessageActionCall()).toMatchObject({
        accountId: "builds",
        params: { to, target: to, ...(threadId ? { threadId } : {}) },
      });
      expect(firstRespondCall((await send()).respond)[3]?.cached).toBe(true);
      expect(firstRespondCall((await send("builds")).respond)[3]?.cached).toBe(true);
      expect(mocks.dispatchChannelMessageAction).toHaveBeenCalledOnce();
      expect(listGroups).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ query: "Work" }),
      );
      expect(resolveAutoThreadId).not.toHaveBeenCalled();
    },
  );

  it("checks the agent allowlist before looking up a named send recipient", async () => {
    const base = topicRoutingContext().getRuntimeConfig();
    const allow = ["read"];
    const context = makeContext(() => ({
      ...base,
      tools: { message: { actions: { allow: ["send"] } } },
      agents: { entries: { qa: { tools: { message: { actions: { allow } } } } } },
    }));
    const listGroups = vi.fn(async () => [{ id: "-1001", name: "Work", kind: "group" as const }]);
    const plugin = registerTopicSendPlugin();
    plugin.directory = { listGroups };
    plugin.messaging = {
      ...plugin.messaging,
      targetResolver: { looksLikeId: (raw) => raw.startsWith("-") },
    };
    const send = (accountId?: string) =>
      runMessageActionRequest(
        {
          channel: "telegram",
          agentId: "qa",
          conversationReadOrigin: "direct-operator",
          idempotencyKey: "directory-policy",
          ...(accountId ? { accountId } : {}),
          params: { target: "channel:Work", threadId: "77", message: "Update" },
        },
        directCliClient(),
        context,
      );
    expectFailure((await send()).respond, {
      code: ErrorCodes.UNAVAILABLE,
      message: expect.stringContaining('Message action "send" is disabled for this agent.'),
    });
    expect(listGroups).not.toHaveBeenCalled();
    expect(mocks.dispatchChannelMessageAction).not.toHaveBeenCalled();
    expect(context.dedupe.size).toBe(0);

    allow.push("send");
    expect(firstRespondCall((await send()).respond)[0]).toBe(true);
    expect(lastDispatchChannelMessageActionCall()).toMatchObject({ accountId: "builds" });
    expect(firstRespondCall((await send("builds")).respond)[3]?.cached).toBe(true);
    expect(listGroups).toHaveBeenCalledOnce();
    expect(mocks.dispatchChannelMessageAction).toHaveBeenCalledOnce();
  });

  it("reserves the topic bot before confirming a normalized send and its retry", async () => {
    const context = topicRoutingContext();
    registerTopicSendPlugin();
    const result = { ok: true, chatId: "-1001", receipt: { threadId: "77" } };
    mocks.dispatchChannelMessageAction.mockResolvedValueOnce(jsonResult(result));
    const send = (idempotencyKey: string, accountId?: string) =>
      runMessageActionRequest(
        {
          channel: "telegram",
          agentId: "qa",
          idempotencyKey,
          ...(accountId ? { accountId } : {}),
          params: { target: "-1001", threadId: "-1001:topic:77", message: "hi" },
        },
        directCliClient(),
        context,
      );

    const first = await send("bound-send");
    expect(firstRespondCall(first.respond).slice(0, 3)).toEqual([true, result, undefined]);
    expect(lastDispatchChannelMessageActionCall()).toMatchObject({
      accountId: "builds",
      params: { to: "-1001", threadId: "77" },
    });
    const replay = await send("bound-send", "builds");
    expect(firstRespondCall(replay.respond)[3]?.cached).toBe(true);
    expect(mocks.dispatchChannelMessageAction).toHaveBeenCalledOnce();
    await send("override-send", "default");
    expect(lastDispatchChannelMessageActionCall()?.accountId).toBe("default");
  });

  it.for([
    { action: "topic-create", destination: { target: "-1001", to: "-1002" } },
    { action: "topic-edit", destination: { target: "-1001", to: "-1002" } },
    { action: "topic-edit", destination: { target: "-1001", to: -1002 } },
    { action: "thread-create", destination: { target: "-1001", to: "-1002" } },
    { action: "topic-create", destination: { to: "-1001", channelId: "-1002" } },
    { action: "thread-create", destination: { to: "-1001", channelId: "-1002" } },
    { action: "thread-create", destination: { target: "-1001", channel_id: "-1002" } },
    { action: "topic-edit", destination: { to: "-1001", channelId: "-1002" } },
    { action: "topic-edit", destination: { to: "-1001", channelId: -1002 } },
    { action: "topic-edit", destination: { to: -1002 } },
  ] as const)(
    "uses the native channel destination for direct $action $destination and its replay",
    async ({ action, destination }) => {
      const context = topicRoutingContext();
      mocks.getChannelPlugin.mockReturnValue({
        ...routePlugin("telegram"),
        messaging: { inferTargetChatType: () => "group" },
      });
      for (const accountId of [undefined, "default"]) {
        const send = () =>
          runMessageActionRequest(
            {
              channel: "telegram",
              action,
              conversationReadOrigin: "direct-operator",
              agentId: "qa",
              idempotencyKey: `native-destination-${accountId ?? "bound"}`,
              ...(accountId ? { accountId } : {}),
              params: {
                ...destination,
                name: "Builds",
                ...(action === "topic-edit" ? { threadId: "77" } : {}),
              },
            },
            directCliClient(),
            context,
          );
        expect(firstRespondCall((await send()).respond)[0]).toBe(true);
        expect(lastDispatchChannelMessageActionCall()).toMatchObject({
          accountId: accountId ?? "builds",
          params: { to: "-1002" },
        });
        expect(firstRespondCall((await send()).respond)[3]?.cached).toBe(true);
      }
      expect(mocks.dispatchChannelMessageAction).toHaveBeenCalledTimes(2);
    },
  );

  it.for([
    { destination: { target: "-1001" }, to: "-1001" },
    { destination: { channelId: -1001, to: "-1002", target: "-1003" }, to: "-1001" },
    { destination: { chatId: "-1001", target: "-1003" }, to: "-1003" },
  ])(
    "selects the Telegram topic once after normalizing direct edits to $destination",
    async ({ destination, to }) => {
      const { telegramPlugin } = await loadBundledPluginFacade<{ telegramPlugin: ChannelPlugin }>({
        pluginId: "telegram",
        artifactBasename: "channel-plugin-api.ts",
      });
      const select = vi.fn(
        expectDefined(
          telegramPlugin.threading?.deliveryThreadIds?.["topic-edit"],
          "Telegram topic edit selector",
        ),
      );
      const plugin = routePlugin("telegram");
      mocks.getChannelPlugin.mockReturnValue({
        ...plugin,
        messaging: { ...plugin.messaging, inferTargetChatType: () => "group" },
        actions: {
          ...plugin.actions,
          messageActionTargetAliases: telegramPlugin.actions?.messageActionTargetAliases,
        },
        threading: { deliveryThreadIds: { "topic-edit": select }, resolveCurrentChannelId },
      });
      const context = topicRoutingContext();
      const edit = (
        key: string,
        accountId?: string,
        address: Record<string, unknown> = destination,
        messageThreadId: string | number = 77,
      ) =>
        runMessageActionRequest(
          {
            channel: "telegram",
            action: "topic-edit",
            agentId: "qa",
            idempotencyKey: key,
            conversationReadOrigin: "direct-operator",
            ...(accountId ? { accountId } : {}),
            params: { ...address, messageThreadId, threadId: "78", name: "Deploys" },
          },
          directCliClient(),
          context,
        );

      expect(firstRespondCall((await edit("edit")).respond)[0]).toBe(true);
      expect(select).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ to }), "action");
      expect(lastDispatchChannelMessageActionCall()).toMatchObject({
        accountId: "builds",
        params: { to, threadId: "77" },
      });
      expect(firstRespondCall((await edit("edit", "builds")).respond)[3]?.cached).toBe(true);
      expect(mocks.dispatchChannelMessageAction).toHaveBeenCalledOnce();
      select.mockClear();
      expect(firstRespondCall((await edit("explicit", "default")).respond)[0]).toBe(true);
      expect(select).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ to }), "action");
      expect(lastDispatchChannelMessageActionCall()?.accountId).toBe("default");
      expectFailure((await edit("inbox", "default", { target: "-1001:direct-topic:77" })).respond, {
        code: ErrorCodes.INVALID_REQUEST,
        message: expect.stringContaining("channel inbox"),
      });
      expect(mocks.dispatchChannelMessageAction).toHaveBeenCalledTimes(2);
      select.mockClear();
      expect(
        firstRespondCall((await edit("decimal", undefined, destination, "77.0")).respond)[0],
      ).toBe(true);
      expect(select).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ to }), "action");
      expect(lastDispatchChannelMessageActionCall()).toMatchObject({
        accountId: "builds",
        params: { to, threadId: "77" },
      });
      expect(mocks.dispatchChannelMessageAction).toHaveBeenCalledTimes(3);
    },
  );

  it.for(["topic-edit", "topic-create", "thread-create"] as const)(
    "reserves the bound account for a direct %s before recording the retry key",
    async (action) => {
      const context = topicRoutingContext();
      const plugin = routePlugin("telegram");
      mocks.getChannelPlugin.mockReturnValue({
        ...plugin,
        messaging: { ...plugin.messaging, inferTargetChatType: () => "group" },
        actions: {
          ...plugin.actions,
          messageActionTargetAliases: {
            "topic-edit": {
              aliases: ["chatId"],
              resolveDeliveryTarget: ({ args }: { args: Record<string, unknown> }) =>
                !args.target && !args.to && typeof args.chatId === "string"
                  ? args.chatId
                  : undefined,
            },
          },
        },
        threading: {
          deliveryThreadIds: { "topic-edit": () => 77 },
          resolveCurrentChannelId,
        },
      });
      const send = (accountId?: string) =>
        runMessageActionRequest(
          {
            channel: "telegram",
            action,
            idempotencyKey: "bound-topic",
            conversationReadOrigin: "direct-operator",
            agentId: "qa",
            ...(accountId ? { accountId } : {}),
            params:
              action === "topic-edit"
                ? { target: "-1003", chatId: "-1001", threadId: "77", name: "Releases" }
                : { target: "-1002", name: "Releases" },
          },
          directCliClient(),
          context,
        );
      const first = await send();
      expect(firstRespondCall(first.respond)[0]).toBe(true);
      expect(lastDispatchChannelMessageActionCall()).toMatchObject({
        accountId: "builds",
        params: {
          accountId: "builds",
          to: action === "topic-edit" ? "-1003" : "-1002",
          ...(action === "topic-edit" ? { chatId: "-1001", threadId: "77" } : {}),
        },
      });
      const replay = await send("builds");
      expect(firstRespondCall(replay.respond)[3]?.cached).toBe(true);
      expect(mocks.dispatchChannelMessageAction).toHaveBeenCalledOnce();
    },
  );

  it("reserves the topic bot before dispatching a direct thread control", async () => {
    const context = topicRoutingContext();
    const plugin = routePlugin("telegram");
    mocks.getChannelPlugin.mockReturnValue({
      ...plugin,
      messaging: { ...plugin.messaging, inferTargetChatType: () => "group" },
      threading: {
        resolveCurrentChannelId,
      },
    });
    const send = (key: string, params: Record<string, unknown>, accountId?: string) =>
      runMessageActionRequest(
        {
          channel: "telegram",
          action: "thread-close",
          idempotencyKey: key,
          conversationReadOrigin: "direct-operator",
          agentId: "qa",
          ...(accountId ? { accountId } : {}),
          params,
        },
        directCliClient(),
        context,
      );
    const first = await send("bound", { target: "-1001", thread_id: "77" });
    expect(firstRespondCall(first.respond)[0]).toBe(true);
    expect(lastDispatchChannelMessageActionCall()).toMatchObject({
      accountId: "builds",
      params: { accountId: "builds", to: "-1001", threadId: "77" },
    });
    const replay = await send("bound", { to: "-1001:topic:77" }, "builds");
    expect(firstRespondCall(replay.respond)[3]?.cached).toBe(true);
    expect(mocks.dispatchChannelMessageAction).toHaveBeenCalledOnce();
    await send("explicit", { target: "-1001:topic:77" }, "default");
    expect(lastDispatchChannelMessageActionCall()).toMatchObject({
      accountId: "default",
      params: { to: "-1001:topic:77", accountId: "default" },
    });
    await send("inline", { to: "-1001:topic:77" });
    expect(lastDispatchChannelMessageActionCall()?.accountId).toBe("builds");
    await runMessageActionRequest(
      {
        channel: "telegram",
        action: "thread-delete",
        idempotencyKey: "operator-only",
        conversationReadOrigin: "direct-operator",
        agentId: "qa",
        params: { to: "-1001:topic:77" },
      },
      directCliClient(),
      context,
    );
    expect(mocks.dispatchChannelMessageAction).toHaveBeenCalledTimes(4);
    expect(lastDispatchChannelMessageActionCall()?.accountId).toBeUndefined();
  });

  it("dedupes omitted and explicit default message.action accounts", async () => {
    const context = makeContext();
    const actionDeferred = createDeferred<{ details: { action: string } }>();
    mocks.dispatchChannelMessageAction.mockReturnValueOnce(actionDeferred.promise);

    const request = {
      channel: "slack",
      action: "send",
      params: { target: "channel:current", message: "hi" },
      idempotencyKey: "idem-action-effective-default",
    };
    const omitted = startRequest(request, { context, requestId: "omitted" });
    const explicit = startRequest(
      { ...request, accountId: "default" },
      { context, requestId: "explicit" },
    );

    await waitForCalls(mocks.dispatchChannelMessageAction);
    actionDeferred.resolve({ details: { action: "handled" } });
    await Promise.all([omitted.promise, explicit.promise]);

    for (const [index, { respond }] of [omitted, explicit].entries()) {
      expect(respond).toHaveBeenCalledOnce();
      const response = firstRespondCall(respond);
      expect(response.slice(0, 3)).toEqual([true, { action: "handled" }, undefined]);
      expect(response[3]?.channel).toBe("slack");
      expect(response[3]?.cached).toBe(index === 0 ? undefined : true);
    }
    expect(mocks.dispatchChannelMessageAction).toHaveBeenCalledTimes(1);
  });

  it("keeps a pending message.action route bound through maintenance and default changes", async () => {
    const fixture = dedupeRouteFixture();
    const { context } = fixture;
    const actionDeferred = createDeferred<{ details: { action: string } }>();
    mocks.dispatchChannelMessageAction.mockReturnValueOnce(actionDeferred.promise);
    try {
      const first = fixture.invoke("idem-action-pending-maintenance");
      await waitForCalls(mocks.dispatchChannelMessageAction);
      expect([...context.dedupe.keys()].some((key) => key.includes(":route-binding:"))).toBe(false);

      await vi.advanceTimersByTimeAsync(DEDUPE_TTL_MS + 60_000);
      fixture.changeDefault();
      const retry = fixture.invoke("idem-action-pending-maintenance");
      await waitForCalls(mocks.dispatchChannelMessageAction);

      actionDeferred.resolve({ details: { action: "handled" } });
      await Promise.all([first.promise, retry.promise]);

      expect(firstRespondCall(first.respond)?.[0]).toBe(true);
      expect(firstRespondCall(retry.respond)?.[0]).toBe(true);
      expect(firstRespondCall(retry.respond)?.[3]?.cached).toBe(true);
      expect(mocks.dispatchChannelMessageAction).toHaveBeenCalledTimes(1);
    } finally {
      await fixture.close();
    }
  });

  it("does not let settled route aliases evict canonical results before ttl", async () => {
    const fixture = dedupeRouteFixture();
    const { context } = fixture;
    const operationCount = Math.floor(DEDUPE_MAX / 2) + 1;

    try {
      for (let index = 0; index < operationCount; index += 1) {
        await fixture.invoke(`idem-action-capacity-${index}`).promise;
      }

      expect(mocks.dispatchChannelMessageAction).toHaveBeenCalledTimes(operationCount);
      expect(context.dedupe.size).toBe(operationCount);
      expect([...context.dedupe.keys()].some((key) => key.includes(":route-binding:"))).toBe(false);

      await vi.advanceTimersByTimeAsync(60_000);
      fixture.changeDefault();
      const retry = fixture.invoke("idem-action-capacity-0");
      await retry.promise;

      expect(mocks.dispatchChannelMessageAction).toHaveBeenCalledTimes(operationCount);
      expect(firstRespondCall(retry.respond)?.[0]).toBe(true);
      expect(firstRespondCall(retry.respond)?.[3]?.cached).toBe(true);
    } finally {
      await fixture.close();
    }
  });

  it("reports queue custody without advertising retryability", async () => {
    const error = new OutboundDeliveryError("connect ECONNREFUSED", {
      cause: new Error("connect ECONNREFUSED"),
      stage: "platform_send",
    });
    error.queueCustody = "held";
    mocks.dispatchChannelMessageAction.mockRejectedValueOnce(error);
    const { respond } = await runMessageActionRequest(
      {
        params: { channelId: "C1", message: "hi" },
      },
      directCliClient(),
    );
    expect(firstRespondCall(respond)[2]).toMatchObject({
      code: ErrorCodes.UNAVAILABLE,
      details: { code: GatewayErrorDetailCodes.OUTBOUND_DELIVERY_QUEUED },
    });
    expect(firstRespondCall(respond)[2]?.retryable).toBeUndefined();
  });

  registerSendDeliveryAttemptTests({ mocks, invokeGatewayMessageMethod, mockDeliverySuccess });

  it("keeps the first deferred send route when a retry sees newer defaults", async () => {
    const firstSelection = createDeferred<{ channel: string; configured: string[] }>();
    mocks.resolveMessageChannelSelection
      .mockImplementationOnce(async () => await firstSelection.promise)
      .mockResolvedValue({ channel: "discord", configured: ["discord"] });
    mockMutableMessageRouteAccounts(() => "primary");

    const providerDeferred = createDeferred<Array<{ messageId: string; channel: string }>>();
    mocks.deliverOutboundPayloads.mockReturnValueOnce(providerDeferred.promise);
    const request = { to: "channel:C1", message: "hi", idempotencyKey: "deferred-route-race" };

    const context = makeContext();
    const first = startRequest(request, { method: "send", context });
    await waitForCalls(mocks.resolveMessageChannelSelection);

    const retry = startRequest(request, { method: "send", context });
    await Promise.resolve();
    expect(mocks.resolveMessageChannelSelection).toHaveBeenCalledTimes(1);

    firstSelection.resolve({ channel: "slack", configured: ["slack"] });
    await waitForCalls(mocks.deliverOutboundPayloads);
    providerDeferred.resolve([{ messageId: "m-race", channel: "slack" }]);
    await Promise.all([first.promise, retry.promise]);

    expect(mocks.resolveMessageChannelSelection).toHaveBeenCalledTimes(1);
    expect(mocks.deliverOutboundPayloads).toHaveBeenCalledTimes(1);
    expect(firstRespondCall(first.respond)?.[0]).toBe(true);
    expect(firstRespondCall(retry.respond)?.[0]).toBe(true);
    expect(firstRespondCall(retry.respond)?.[3]?.cached).toBe(true);
  });

  it("preserves authored media captions and their selected agent session", async () => {
    mockDeliverySuccess("m-whatsapp-media");

    await runSend({
      to: "+15551234567",
      message: " \tcaption  \n\n",
      mediaUrl: "file:///tmp/workspace/photo.png",
      channel: "whatsapp",
      agentId: "work",
      replyToId: "media-parent",
    });

    expect(deliveryCall()).toMatchObject({
      channel: "whatsapp",
      replyToId: "media-parent",
      session: { agentId: "work", policyKey: "agent:work:whatsapp:resolved" },
    });
    expect(deliveryCall()?.session?.key).toBeUndefined();
    expect(deliveryCall()?.payloads).toEqual([
      {
        text: " \tcaption  \n\n",
        mediaUrl: "file:///tmp/workspace/photo.png",
        mediaUrls: undefined,
      },
    ]);
  });

  it("hands each internally bound session result to the durable queue with its original generation", async () => {
    mockDeliverySuccess("m-session-result");
    const generation = chatRef({
      agentId: "main",
      storePath: "/test/agents/main/sessions/sessions.json",
      sessionKey: "agent:main:main",
    });
    const { respond } = await sendWithClient(
      bindInProcessSessionDeliveryGeneration(
        {
          channel: "telegram",
          to: "original-recipient",
          message: "Task complete",
          idempotencyKey: "sessions-send:accepted-run",
        },
        generation,
      ),
    );
    expect(firstRespondCall(respond)[0]).toBe(true);
    expect(deliveryCall()).toMatchObject({
      sessionGeneration: generation,
      deliveryIntentId: "sessions-send:accepted-run",
      reusePendingDeliveryIntent: true,
      queuePolicy: "required",
      skipQueue: false,
    });
  });

  registerSendUploadPolicyTests({
    mocks,
    runSendWithClient,
    runMessageActionRequest,
    registerMessageActionPlugin,
    mockDeliverySuccess,
  });

  it("maps gateway asVoice sends onto outbound audioAsVoice payloads", async () => {
    mockDeliverySuccess("m-voice");

    const { respond } = await runSend({
      message: "voice note",
      mediaUrl: "file:///tmp/openclaw-voice.ogg",
      asVoice: true,
    });

    expect(deliveryCall()?.payloads?.[0]).toMatchObject({
      text: "voice note",
      mediaUrl: "file:///tmp/openclaw-voice.ogg",
      audioAsVoice: true,
    });
    expectSuccess(respond, expect.objectContaining({ messageId: "m-voice" }), "slack");
  });

  it.each([
    ["slack", "   ", "text or media is required"],
    ["webchat", "hi", "unsupported channel: webchat"],
    [
      "definitely-not-a-real-channel-xyz",
      "hi",
      "unsupported channel: definitely-not-a-real-channel-xyz",
    ],
    ["slack", "hi", "target not found"],
  ])("rejects channel %s and message %j: %s", async (channel, message, error) => {
    if (channel === "definitely-not-a-real-channel-xyz") {
      mocks.getChannelPlugin.mockReturnValue(undefined);
    }
    if (error === "target not found") {
      mocks.resolveOutboundTarget.mockResolvedValue({ ok: false, error: new Error(error) });
    }
    const response = await expectRejectedSend({ channel, message }, error);
    if (channel === "webchat") {
      expect(response[2]?.message).toContain("Use `chat.send`");
    }
    if (error === "target not found") {
      expect(response[3]?.channel).toBe("slack");
    }
  });

  it("rejects a disabled channel before resolving a default send target", async () => {
    const context = makeContext(() => ({ channels: { slack: { enabled: false } } }));
    const { respond } = await runSend({}, null, context);
    expect(firstRespondCall(respond)[2]).toMatchObject({
      code: ErrorCodes.INVALID_REQUEST,
      message:
        "Channel slack is disabled. Choose an enabled channel or ask the operator to enable this one.",
    });
    expect(mocks.resolveOutboundTarget).not.toHaveBeenCalled();
    expect(mocks.deliverOutboundPayloads).not.toHaveBeenCalled();
  });

  it("includes optional poll delivery identifiers in the gateway payload", async () => {
    const result = {
      messageId: "poll-rich",
      channelId: "C123",
      conversationId: "conv-1",
      toJid: "jid-1",
      pollId: "poll-meta-1",
    };
    mocks.sendPoll.mockResolvedValue(result);

    const { respond } = await runPoll({
      to: "channel:C1",
      question: "Q?",
      options: ["A", "B"],
      channel: "slack",
      idempotencyKey: "idem-poll-rich",
    });

    expectSuccess(respond, { ...result, runId: "idem-poll-rich", channel: "slack" }, "slack");
  });

  it("returns invalid request when poll channel selection is ambiguous", async () => {
    mocks.resolveMessageChannelSelection.mockRejectedValueOnce(
      new Error("Channel is required when multiple channels are configured: telegram, slack"),
    );

    const { respond } = await runPoll({
      to: "x",
      question: "Q?",
      options: ["A", "B"],
      idempotencyKey: "idem-poll-missing-channel-ambiguous",
    });

    const response = firstRespondCall(respond);
    expect(response?.[0]).toBe(false);
    expect(response?.[1]).toBeUndefined();
    expect(response?.[2]?.message).toContain("Channel is required");
  });

  it("rejects outbound delivery without a result", async () => {
    mocks.deliverOutboundPayloads.mockResolvedValue([]);

    const { respond } = await runSend({
      message: "hi",
      sessionKey: "agent:main:main",
    });

    expectFailure(respond, { code: ErrorCodes.UNAVAILABLE });
    expect(deliveryCall()?.session?.policyKey).toBe("agent:main:main");
  });

  it("carries an authenticated creator's required sandbox into an outbound session", async () =>
    await withOpenClawTestState({ scenario: "minimal" }, async () => {
      const profile = ensureProfileForEmail("required-outbound@example.test");
      using _ = { [Symbol.dispose]: (await prepareUserProfileCatalog()).release };
      const cfg = {
        gateway: {
          roles: {
            default: "guest",
            definitions: {
              guest: {
                sessions: { others: "view" as const },
                agents: "*" as const,
                scopes: ["operator.write"],
                sandbox: "required" as const,
              },
            },
          },
        },
      } satisfies OpenClawConfig;
      setRuntimeConfigSnapshot(cfg);
      const context = makeContext(() => cfg);
      const client = {
        authenticatedUserProfile: gatewayProfile(
          profile.id,
          profile.displayName,
          profile.updatedAt,
        ),
        connect: { scopes: ["operator.write"] },
      };
      mockDeliverySuccess("required-outbound-message");

      const { respond } = await runSendWithClient(
        {
          to: "channel:first-contact",
        },
        client,
        context,
      );

      expect(firstRespondCall(respond)[0]).toBe(true);
      expect(ensureSessionEntryCall()?.creation).toEqual({
        via: "operator",
        actor: { type: "human", source: "profile", id: profile.id },
        sandbox: "required",
      });
    }));

  it("uses the persisted fixed-store owner for a bare send session key", async () => {
    mockDeliverySuccess("m-persisted-owner");
    const context = fixedStoreContext();

    const { respond } = await runSendWithClient({ sessionKey: "global" }, null, context);

    expect(firstRespondCall(respond)[0]).toBe(true);
    expect(deliveryCall()?.session?.agentId).toBe("ops");
  });

  it("rejects a missing reserved agent-harness session before persistence or delivery", async () => {
    const sessionKey = "agent:main:harness:codex:supervision:missing";

    const { respond } = await runSend({
      sessionKey,
    });

    const response = firstRespondCall(respond);
    expect(response[0]).toBe(false);
    expect(response[2]?.message).toBe(AGENT_HARNESS_SESSION_KEY_RESERVED_MESSAGE);
    expect(mocks.ensureOutboundSessionEntry).not.toHaveBeenCalled();
    expect(mocks.deliverOutboundPayloads).not.toHaveBeenCalled();
  });

  it("falls back to the provided sessionKey when outbound route lookup returns null", async () => {
    mockDeliverySuccess("m-session-fallback");
    mocks.resolveOutboundSessionRoute.mockResolvedValueOnce(null);

    await runSend({
      sessionKey: "agent:work:slack:channel:c1",
    });

    expect(mocks.ensureOutboundSessionEntry).not.toHaveBeenCalled();
    expect(deliveryCall()).toMatchObject({
      session: { agentId: "work", policyKey: "agent:work:slack:channel:c1" },
    });
    expect(deliveryCall()?.session?.key).toBeUndefined();
  });

  it("rejects an explicit agentId that conflicts with the session key owner", async () => {
    mockDeliverySuccess("m-agent-precedence");

    const { respond } = await runSendWithClient(
      {
        agentId: "work",
        sessionKey: "agent:main:slack:channel:c1",
      },
      null,
      makeContext(() => ({ agents: { entries: { main: {}, work: {} } } })),
    );

    expectFailure(respond, { message: 'agent "work" does not match session key agent "main"' });
    expect(mocks.deliverOutboundPayloads).not.toHaveBeenCalled();
  });

  registerSendSessionRoutingTests({
    mocks,
    runSend,
    mockDeliverySuccess,
    registerMessageThreadAddressingPlugin,
  });

  it("rejects a message action whose bare key conflicts with the persisted owner", async () => {
    registerMessageActionPlugin({
      id: "whatsapp",
      action: "send",
    });
    const context = fixedStoreContext();

    const { respond } = await runMessageActionRequest(
      {
        channel: "whatsapp",
        params: { to: "alice", message: "hello" },
        sessionKey: "global",
        agentId: "research",
      },
      agentRuntimeClient("global", "research"),
      context,
    );

    expectFailure(respond, { message: 'agent "research" does not match session key agent "ops"' });
    expect(mocks.dispatchChannelMessageAction).not.toHaveBeenCalled();
  });

  registerMessageActionProvenanceTests({
    mocks,
    registerMessageActionPlugin,
    runMessageActionRequest,
  });

  it("mirrors the single file staged for a buffer-only Gateway source reply", async () => {
    registerMessageActionPlugin();
    mocks.dispatchChannelMessageAction.mockResolvedValueOnce(
      jsonResult({ ok: true, messageId: "tg-buffer" }),
    );
    const request = createTelegramSourceSendRequest("chat-123", "", "source-buffer-only");
    await withTempOpenClawStateDir(async (stateDir) => {
      const { respond } = await runMessageActionRequest(
        {
          ...request,
          params: {
            to: "chat-123",
            buffer: Buffer.from("hello").toString("base64"),
            filename: "note.txt",
            contentType: "text/plain",
          },
        },
        agentRuntimeClient(request.sessionKey),
      );
      expect(firstRespondCall(respond)[0]).toBe(true);
      const files = await stagedOutboundFiles(stateDir);
      expect(files).toHaveLength(1);
      const file = path.join(
        stateDir,
        "media",
        "outbound",
        expectDefined(files[0], "source reply attachment"),
      );
      expect(await fs.readFile(file, "utf8")).toBe("hello");
      const params = lastDispatchChannelMessageActionCall()?.params;
      expect(params).not.toHaveProperty("buffer");
      expect(params).toMatchObject({ media: file, mediaUrls: [file] });
      expect(mocks.appendAssistantMessageToSessionTranscript).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ sessionKey: request.sessionKey, mediaUrls: [file] }),
      );
    });
  });

  it("uses the signed run session for gateway-owned source reply transcript mirrors", async () => {
    registerMessageActionPlugin();
    mocks.dispatchChannelMessageAction.mockResolvedValueOnce(
      jsonResult({ ok: true, messageId: "tg-split-session" }),
    );
    const policySessionKey = "agent:main:telegram:default:direct:chat-123";
    const runSessionKey = "agent:main:main";

    const { respond } = await runTelegramTerminalAction({
      sessionKey: policySessionKey,
      sourceReplySessionKey: runSessionKey,
    });

    expect(firstRespondCall(respond)[0]).toBe(true);
    expectCall(mocks.appendAssistantMessageToSessionTranscript, { sessionKey: runSessionKey });
    expectCall(mocks.dispatchChannelMessageAction, {
      sessionKey: policySessionKey,
      deliveryRetryOwner: "caller",
      skipQueue: true,
    });
  });

  it("uses a distinct transcript receipt key after progress with the same send key", async () => {
    mocks.dispatchChannelMessageAction
      .mockResolvedValueOnce(jsonResult({ ok: true, messageId: "tg-progress" }))
      .mockResolvedValueOnce(jsonResult({ ok: true, messageId: "tg-terminal" }));
    const progress = await runTelegramTerminalAction({
      message: "progress",
      sourceReplyFinal: false,
      toolCallId: "message-call-shared-progress",
    });
    const terminal = await runTelegramTerminalAction();
    expect(mocks.appendAssistantMessageToSessionTranscript.mock.calls).toHaveLength(2);
    expect(appendTranscriptCall(0)?.idempotencyKey).toBe("idem-terminal");
    expect(appendTranscriptCall(1)?.idempotencyKey).toBe(
      "idem-terminal:terminal-receipt:channel-user:v1:terminal",
    );
    for (const { respond } of [progress, terminal]) {
      expect(firstRespondCall(respond)[0]).toBe(true);
    }
    expect(mocks.dispatchChannelMessageAction).toHaveBeenCalledTimes(2);
  });

  it.each(["transcript mirroring is rejected", "transcript mirroring throws"])(
    "preserves a delivered terminal reply when %s",
    async (failure) => {
      mocks.dispatchChannelMessageAction.mockResolvedValueOnce(
        jsonResult({ ok: true, messageId: "tg-2" }),
      );
      if (failure === "transcript mirroring is rejected") {
        mocks.appendAssistantMessageToSessionTranscript.mockResolvedValueOnce({
          ok: false,
          code: "blocked",
          reason: "transcript write rejected",
        });
      } else {
        mocks.appendAssistantMessageToSessionTranscript.mockRejectedValueOnce(
          new Error("transcript unavailable"),
        );
      }
      const { respond } = await runTelegramTerminalAction();

      expectSuccess(respond, { ok: true, messageId: "tg-2" });
      expect(mocks.appendAssistantMessageToSessionTranscript).toHaveBeenCalledOnce();
    },
  );

  it("mirrors a Slack DM send after target resolution strips its user prefix", async () => {
    registerMessageActionPlugin({
      id: "slack",
      threading: {
        threadAddressing: "message",
        matchesToolContextTarget: ({ target, toolContext }) =>
          target.toLowerCase() ===
          toolContext.currentMessagingTarget?.replace(/^user:/i, "").toLowerCase(),
      },
    });
    mocks.dispatchChannelMessageAction.mockImplementationOnce(async ({ params }) => {
      params.to = "U123";
      return jsonResult({
        ok: true,
        result: {
          messageId: "slack-1",
          receipt: { threadId: "171.222" },
        },
      });
    });

    const { respond } = await runMessageActionRequest({
      params: {
        to: "user:U123",
        message: "visible Slack DM reply",
      },
      sessionKey: "agent:main:slack:direct:U123:thread:171.222",
      agentId: "main",
      toolContext: {
        currentChannelProvider: "slack",
        currentChannelId: "D123",
        currentMessagingTarget: "user:U123",
        currentThreadTs: "171.222",
        replyToMode: "all",
      },
      idempotencyKey: "idem-slack-dm-source-message-action",
    });

    expect(firstRespondCall(respond)[0]).toBe(true);
    expect(mocks.appendAssistantMessageToSessionTranscript).toHaveBeenCalledWith({
      agentId: "main",
      sessionKey: "agent:main:slack:direct:U123:thread:171.222",
      text: "visible Slack DM reply",
      mediaUrls: undefined,
      idempotencyKey: "idem-slack-dm-source-message-action",
      config: {},
    });
  });

  it("preserves source transcript mirror order before message.action responses", async () => {
    const firstMirrorDeferred = createDeferred<SessionTranscriptAppendResult>();
    registerMessageActionPlugin();
    mocks.dispatchChannelMessageAction.mockResolvedValue(
      jsonResult({ ok: true, messageId: "tg-ordered" }),
    );
    mocks.appendAssistantMessageToSessionTranscript
      .mockReturnValueOnce(firstMirrorDeferred.promise)
      .mockResolvedValueOnce(transcriptResult("message-second"));

    const first = startRequest(
      createTelegramSourceSendRequest(
        "chat-123",
        "first visible reply",
        "idem-ordered-source-message-action-1",
      ),
      {
        client: agentRuntimeClient("agent:main:telegram:direct:chat-123"),
      },
    );
    await waitForCalls(mocks.appendAssistantMessageToSessionTranscript);
    const second = startRequest(
      createTelegramSourceSendRequest(
        "chat-123",
        "second visible reply",
        "idem-ordered-source-message-action-2",
      ),
      {
        requestId: "2",
        client: agentRuntimeClient("agent:main:telegram:direct:chat-123"),
      },
    );

    expect(mocks.appendAssistantMessageToSessionTranscript).toHaveBeenCalledTimes(1);
    expect(first.respond).not.toHaveBeenCalled();
    expect(second.respond).not.toHaveBeenCalled();
    expect(appendTranscriptCall(0)).toMatchObject({ text: "first visible reply" });

    firstMirrorDeferred.resolve(transcriptResult("message-first"));
    await first.promise;
    await second.promise;

    expect(firstRespondCall(first.respond)[0]).toBe(true);
    expect(firstRespondCall(second.respond)[0]).toBe(true);
    expect(mocks.appendAssistantMessageToSessionTranscript).toHaveBeenCalledTimes(2);
    expect(appendTranscriptCall(1)).toMatchObject({ text: "second visible reply" });
  });

  it.each(["unknown outcome", "partial delivery"] as const)(
    "reports source reply delivery failures after %s",
    async (failure) => {
      const partial = failure === "partial delivery";
      const cause = new Error(partial ? "upload failed" : "provider timeout");
      mocks.dispatchChannelMessageAction.mockRejectedValueOnce(
        partial
          ? createChannelPartialDeliveryError(cause, {
              messageIds: ["caption_msg"],
              visibleReplySent: true,
            })
          : cause,
      );
      const { respond } = await runTelegramTerminalAction();
      const response = firstRespondCall(respond);
      expect(response[0]).toBe(false);
      expect(response[2]?.code).toBe(ErrorCodes.UNAVAILABLE);
      expect(response[2]?.retryable).toBe(partial ? false : undefined);
      if (partial) {
        expect(response[2]?.details).toMatchObject({
          partialDelivery: { messageIds: ["caption_msg"], visibleReplySent: true },
        });
        expect(JSON.stringify(response[2])).toContain("caption_msg");
        expect(mocks.appendAssistantMessageToSessionTranscript).not.toHaveBeenCalled();
      } else {
        expect(response[2]?.details).toBeUndefined();
      }
    },
  );

  describe("canonical outbound send", () => {
    let plugin: ChannelPlugin;

    beforeEach(() => {
      plugin = {
        ...createChannelTestPluginBase({
          id: "twitch",
          capabilities: { chatTypes: ["group"] },
          config: {
            listAccountIds: () => ["default", "secondary"],
            resolveAccount: () => ({ enabled: true }),
            isConfigured: () => true,
            resolveDefaultTo: ({ accountId }) => `${accountId ?? "default"}-room`,
          },
        }),
        actions: {
          describeMessageTool: () => ({ actions: ["send"] }),
        },
        messaging: {
          targetResolver: { looksLikeId: () => true, hint: "<room>" },
        },
        outbound: {
          deliveryMode: "direct",
          sendText: async () => ({ channel: "twitch", messageId: "core-send" }),
        },
      };
      mocks.getChannelPlugin.mockReturnValue(plugin);
      setActivePluginRegistry(
        createTestRegistry([{ pluginId: "twitch", source: "test", plugin }]),
        `send-test-canonical-${registrySeq}`,
      );
      mocks.resolveMessageChannelSelection.mockResolvedValue({ channel: "twitch", plugin });
      mocks.resolveOutboundTarget.mockImplementation(async (target) =>
        expectDefined(
          await resolveOutboundTargetWithPlugin({ plugin, target }),
          "registered plugin resolves outbound targets",
        ),
      );
      mocks.dispatchChannelMessageAction.mockResolvedValue(null);
      mocks.deliverOutboundPayloads.mockResolvedValue([
        { channel: "twitch", messageId: "core-send" },
      ]);
    });

    it.each([
      ["send", undefined],
      ["send", ""],
      ["send", "  "],
      ["poll", undefined],
      ["poll", ""],
      ["poll", "  "],
    ] as const)(
      "treats an omitted or blank thread on the %s RPC as a parent request (%j)",
      async (action, threadId) => {
        plugin.capabilities.threads = false;
        plugin.outbound!.sendPoll = mocks.sendPoll;
        const select = vi.fn(() => "77");
        plugin.threading = { deliveryThreadIds: { [action]: select } };
        mocks.resolveOutboundTarget.mockResolvedValue({ ok: true, to: "room" });
        const base = {
          channel: "twitch",
          to: "room",
          ...(threadId === undefined ? {} : { threadId }),
          idempotencyKey: "parent-" + action,
        };
        const { respond } =
          action === "send"
            ? await runSend(base)
            : await runPoll({ ...base, question: "Ship it?", options: ["Yes", "No"] });
        expect(firstRespondCall(respond)[0]).toBe(true);
        expect(select).not.toHaveBeenCalled();
        if (action === "send") {
          expect(mocks.resolveOutboundSessionRoute).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ threadId: undefined }),
          );
          expect(mocks.deliverOutboundPayloads).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ to: "room", threadId: null }),
            undefined,
            undefined,
          );
        } else {
          expect(mocks.sendPoll).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ to: "room", threadId: undefined }),
          );
        }
      },
    );

    it("rejects a thread on a flat channel before preparing a Gateway delivery", async () => {
      plugin.capabilities.threads = false;
      const response = await expectRejectedSend(
        { channel: "twitch", threadId: "child" },
        "does not support thread delivery",
      );
      expect(response[2]?.code).toBe(ErrorCodes.INVALID_REQUEST);
      expect(mocks.resolveOutboundTarget).not.toHaveBeenCalled();
      expect(mocks.dispatchChannelMessageAction).not.toHaveBeenCalled();
    });

    it("rejects an unsupported thread on the poll RPC before resolving its recipient", async () => {
      plugin.capabilities.threads = false;
      plugin.outbound!.sendPoll = mocks.sendPoll;
      const { respond } = await runPoll({
        channel: "twitch",
        to: "room",
        question: "Ship it?",
        options: ["Yes", "No"],
        threadId: "77",
        idempotencyKey: "thread-poll",
      });
      expect(firstRespondCall(respond)[2]).toMatchObject({
        code: ErrorCodes.INVALID_REQUEST,
        message: expect.stringContaining("does not support thread delivery"),
      });
      expect(mocks.resolveOutboundTarget).not.toHaveBeenCalled();
      expect(mocks.sendPoll).not.toHaveBeenCalled();
    });

    it.each([
      ["poll", { to: "room", pollQuestion: "Ship it?", pollOption: ["Yes", "No"] }, "threadId"],
      ["upload-file", { chatJid: "room", media: "https://example.org/file.txt" }, "thread_id"],
      ["sendWithEffect", { chatGuid: "room", text: "hello", effect: "echo" }, "threadId"],
      ["sendAttachment", { chatGuid: "room", filename: "file.txt", buffer: "-_8=" }, "thread_id"],
    ] as const)(
      "checks the thread before direct %s dispatch without rewriting native fields",
      async (action, params, field) => {
        const nativeReplies = action === "sendWithEffect" || action === "sendAttachment";
        plugin.capabilities.threads = nativeReplies;
        if (nativeReplies) {
          plugin.threading = { acceptsThreadId: false };
        }
        plugin.actions = {
          describeMessageTool: () => ({ actions: [action] }),
          supportsAction: (ctx) => ctx.action === action,
          handleAction: async () => jsonResult({ ok: true }),
        };
        mocks.dispatchChannelMessageAction.mockResolvedValue(jsonResult({ ok: true }));
        const call = (thread: boolean) =>
          runMessageActionRequest(
            {
              channel: "twitch",
              action,
              params: thread ? { ...params, [field]: "77" } : params,
              idempotencyKey: `native-${action}-${thread}`,
            },
            directCliClient(),
          );
        const rejected = await call(true);
        expect(firstRespondCall(rejected.respond)[2]).toMatchObject({
          code: ErrorCodes.INVALID_REQUEST,
          message: expect.stringContaining("does not support thread delivery"),
        });
        expect(mocks.dispatchChannelMessageAction).not.toHaveBeenCalled();
        expect(mocks.sendPoll).not.toHaveBeenCalled();
        const allowed = await call(false);
        expect(firstRespondCall(allowed.respond)[0]).toBe(true);
        expect(mocks.dispatchChannelMessageAction).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ action, params: expect.objectContaining(params) }),
        );
      },
    );

    it("rejects a malformed standalone thread before staging or deriving a session", async () => {
      plugin.capabilities.threads = true;
      plugin.threading = {
        deliveryThreadIds: {
          send: () => {
            throw new Error("Expected a root event");
          },
        },
      };
      await withTempOpenClawStateDir(async (stateDir) => {
        const { respond } = await runSend(
          {
            channel: "twitch",
            to: "room",
            threadId: "!room:example.org",
            buffer: Buffer.from("note").toString("base64"),
            filename: "note.txt",
          },
          { connect: { ...directCliClient().connect, scopes: ["operator.write"] } },
        );
        expect(firstRespondCall(respond)[2]).toMatchObject({
          code: ErrorCodes.INVALID_REQUEST,
          message: expect.stringContaining("Expected a root event"),
        });
        expect(await stagedOutboundFiles(stateDir)).toEqual([]);
        expect(mocks.resolveOutboundSessionRoute).not.toHaveBeenCalled();
        expect(mocks.deliverOutboundPayloads).not.toHaveBeenCalled();
      });
    });

    it.each([
      ["send", "room:77", "77"],
      ["poll", "room:77", "77"],
      ["send", "88", "88"],
      ["poll", "88", "88"],
    ] as const)(
      "checks the resolved recipient on the standalone %s RPC with selected ID %s",
      async (action, wireId, effectiveId) => {
        plugin.capabilities.threads = true;
        plugin.outbound!.sendPoll = mocks.sendPoll;
        plugin.threading = {
          resolveCurrentChannelId: ({ to }) => to,
          deliveryThreadIds: {
            [action]: ({ threadId }: Readonly<Record<string, unknown>>) => {
              if (threadId === "88") {
                return (to: string) => {
                  if (to !== "room") {
                    throw new Error("Wrong thread recipient");
                  }
                  return 88;
                };
              }
              const select = (to: string) => {
                if (threadId !== to + ":77") {
                  throw new Error("Wrong thread recipient");
                }
                return 77;
              };
              return Object.assign(select, { scopedThreadId: String(threadId) });
            },
          },
        };
        mocks.resolveOutboundTarget.mockResolvedValue({ ok: true, to: "room" });
        const call = (threadId: string) => {
          const base = {
            channel: "twitch",
            to: "alias",
            threadId,
            idempotencyKey: action + "-" + threadId,
          };
          return action === "send"
            ? runSend(base)
            : runPoll({ ...base, question: "Ship it?", options: ["Yes", "No"] });
        };
        for (const id of ["other:77", "room:bad"]) {
          const { respond } = await call(id);
          expect(firstRespondCall(respond)[2]).toMatchObject({
            code: ErrorCodes.INVALID_REQUEST,
            message: expect.stringContaining("Wrong thread recipient"),
          });
        }
        expect(mocks.deliverOutboundPayloads).not.toHaveBeenCalled();
        expect(mocks.sendPoll).not.toHaveBeenCalled();
        const { respond } = await call(wireId);
        expect(firstRespondCall(respond)[0]).toBe(true);
        const expected = expect.objectContaining({ to: "room", threadId: effectiveId });
        if (action === "send") {
          expect(mocks.deliverOutboundPayloads).toHaveBeenCalledExactlyOnceWith(
            expected,
            undefined,
            undefined,
          );
        } else {
          expect(mocks.sendPoll).toHaveBeenCalledExactlyOnceWith(expected);
        }
      },
    );

    it.each(["to", "roomName"])(
      "checks the scoped thread against the native poll recipient (%s)",
      async (field) => {
        const select = vi.fn((to: string) => {
          if (to !== "room") {
            throw new Error("Wrong thread recipient");
          }
          return 77;
        });
        plugin.capabilities.threads = true;
        plugin.threading = {
          resolveCurrentChannelId: ({ to }) => to,
          deliveryThreadIds: {
            poll: ({ threadId }) => {
              if (threadId !== "room:77") {
                throw new Error("Missing qualified poll target");
              }
              return Object.assign(select, { scopedThreadId: threadId });
            },
          },
        };
        plugin.actions = {
          messageActionTargetAliases: {
            poll: {
              aliases: ["roomName"],
              resolveDeliveryTarget: ({ args }) =>
                args.roomName === "Builds"
                  ? "room"
                  : typeof args.roomName === "string"
                    ? args.roomName
                    : undefined,
            },
          },
          describeMessageTool: () => ({ actions: ["poll"] }),
          handleAction: async () => jsonResult({ ok: true }),
        };
        mocks.dispatchChannelMessageAction.mockResolvedValue(jsonResult({ ok: true }));
        const call = (to: string) =>
          runMessageActionRequest(
            {
              channel: "twitch",
              action: "poll",
              params: {
                [field]: to,
                pollQuestion: "Ship it?",
                pollOption: ["Yes", "No"],
                threadId: "room:77",
              },
              idempotencyKey: "scoped-poll-" + to,
            },
            directCliClient(),
          );
        const mismatch = await call("other");
        expect(firstRespondCall(mismatch.respond)[2]?.message).toContain("Wrong thread recipient");
        expect(mocks.dispatchChannelMessageAction).not.toHaveBeenCalled();
        const native = field === "to" ? "room" : "Builds";
        const accepted = await call(native);
        expect(firstRespondCall(accepted.respond)[0]).toBe(true);
        expect(select.mock.calls).toEqual([["other"], ["room"]]);
        expect(mocks.dispatchChannelMessageAction).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            params: expect.objectContaining({ [field]: native, threadId: "77" }),
          }),
        );
      },
    );

    it.each(["sendText", "sendPayload"] as const)(
      "routes the account default through one canonical gateway send with %s",
      async (sendMethod) => {
        plugin.outbound!.deliveryMode = "gateway";
        if (sendMethod === "sendPayload") {
          plugin.outbound!.sendText = undefined;
          plugin.outbound!.sendPayload = async () => ({
            channel: "twitch",
            messageId: "core-send",
          });
        }
        const { respond } = await runMessageActionRequest(
          {
            channel: "twitch",
            params: { message: "hello" },
            accountId: "secondary",
          },
          directCliClient(),
        );
        const response = firstRespondCall(respond);
        expect(response[2]).toBeUndefined();
        expect(response[0]).toBe(true);
        expect(response[1]).toMatchObject({
          channel: "twitch",
          to: "secondary-room",
          via: "gateway",
          deliveryStatus: "sent",
          result: { messageId: "core-send" },
        });
        expect(mocks.deliverOutboundPayloads).toHaveBeenCalledOnce();
        expect(deliveryCall()).toMatchObject({
          to: "secondary-room",
          accountId: "secondary",
          payloads: [expect.objectContaining({ text: "hello" })],
        });
        expect(lastDispatchChannelMessageActionCall()?.deliveryRetryOwner).toBeUndefined();
        expect(lastDispatchChannelMessageActionCall()?.skipQueue).toBe(false);
        expect(mocks.appendAssistantMessageToSessionTranscript).not.toHaveBeenCalled();
      },
    );

    it("rejects a channel without canonical outbound send capability", async () => {
      plugin.outbound = undefined;
      const { respond } = await runMessageActionRequest({
        channel: "twitch",
        params: { to: "explicit-room", message: "hello" },
      });

      expectFailure(respond, {
        code: ErrorCodes.INVALID_REQUEST,
        message: "Channel twitch does not support action send.",
      });
      expect(mocks.deliverOutboundPayloads).not.toHaveBeenCalled();
    });

    it("scopes reused idempotency keys to each message action", async () => {
      plugin.actions = {
        describeMessageTool: () => ({ actions: ["react"] }),
        supportsAction: ({ action }) => action === "react",
        handleAction: async () => jsonResult({ ok: true }),
      };
      plugin.outbound!.sendPoll = mocks.sendPoll;
      mocks.dispatchChannelMessageAction.mockImplementation(async ({ action }) =>
        action === "react" ? jsonResult({ ok: true, action }) : null,
      );
      const context = makeContext();
      const idempotencyKey = "shared-action-idempotency";
      const request = (action: string, params: Record<string, unknown>) =>
        runMessageActionRequest(
          { channel: "twitch", action, params, idempotencyKey },
          directCliClient(),
          context,
        );

      const send = await request("send", { to: "same-room", message: "hello" });
      const poll = await request("poll", {
        to: "same-room",
        pollQuestion: "Ship it?",
        pollOption: ["Yes", "No"],
      });
      const react = await request("react", {
        to: "same-room",
        messageId: "m-1",
        emoji: "ok",
      });

      expect(firstRespondCall(send.respond)[1]).toMatchObject({ deliveryStatus: "sent" });
      expect(firstRespondCall(poll.respond)[1]).toMatchObject({ question: "Ship it?" });
      expect(firstRespondCall(react.respond)[1]).toEqual({ ok: true, action: "react" });
      expect(mocks.deliverOutboundPayloads).toHaveBeenCalledOnce();
      expect(mocks.sendPoll).toHaveBeenCalledOnce();
      expect(mocks.dispatchChannelMessageAction).toHaveBeenCalledTimes(3);
    });
  });

  it("uses signed sender group policy without granting gateway send host reads", async () => {
    const plugin = registerMessageActionPlugin({
      chatType: "group",
    });
    const resolveToolPolicy = vi.fn(({ senderId }: { senderId?: string | null }) =>
      senderId === "blocked-sender" ? { deny: ["read"] } : undefined,
    );
    plugin.groups = { resolveToolPolicy };
    const sessionKey = "agent:work:telegram:group:ops";

    const { respond } = await runMessageActionRequest(
      {
        channel: "telegram",
        params: { to: "ops", message: "chart", mediaUrl: "chart.png" },
        requesterSenderId: "forged-allowed-sender",
        sessionKey,
        agentId: "work",
      },
      messageActionClientForTests(sessionKey, {
        agentId: "work",
        messageActionContext: {
          expiresAtMs: Date.now() + 60_000,
          requesterSenderId: "blocked-sender",
        },
      }),
      makeContext(() => ({
        agents: { entries: { main: {}, work: {} } },
        tools: { allow: ["read"] },
      })),
    );

    expect(firstRespondCall(respond)[0]).toBe(true);
    expectCall(resolveToolPolicy, { groupId: "ops", senderId: "blocked-sender" });
    const actionCall = lastDispatchChannelMessageActionCall();
    expect(actionCall?.requesterSenderId).toBe("blocked-sender");
    expect(actionCall?.mediaAccess.workspaceDir).toBe(TEST_AGENT_WORKSPACE);
    expect(actionCall?.mediaAccess).not.toHaveProperty("readFile");
    expect(actionCall?.mediaReadFile).toBeUndefined();
  });

  it("applies signed sender aliases to gateway send media policy", async () => {
    const action = "send";
    const params = { to: "123", message: "chart" };
    registerMessageActionPlugin({
      action,
    });
    const sessionKey = "agent:work:telegram:direct:123";

    await withTempOpenClawStateDir(async (stateDir) => {
      const workspaceFile = path.join(
        TEST_AGENT_WORKSPACE,
        `gateway-alias-denied-${process.pid}.bin`,
      );
      const managedFile = path.join(stateDir, "media", "outbound", "managed.bin");
      await fs.mkdir(TEST_AGENT_WORKSPACE, { recursive: true });
      await fs.mkdir(path.dirname(managedFile), { recursive: true });
      await fs.writeFile(workspaceFile, "private");
      await fs.writeFile(managedFile, "managed");

      try {
        const { respond } = await runMessageActionRequest(
          {
            channel: "telegram",
            action,
            params: { ...params, mediaUrl: workspaceFile },
            requesterSenderId: "forged-allowed-sender",
            sessionKey,
            agentId: "work",
            idempotencyKey: `idem-message-action-signed-sender-alias-policy-${action}`,
          },
          messageActionClientForTests(sessionKey, {
            agentId: "work",
            messageActionContext: {
              expiresAtMs: Date.now() + 60_000,
              requesterSenderId: "allowed-id",
              requesterSenderName: "Blocked Sender",
              requesterSenderUsername: "blocked-user",
              requesterSenderE164: "+15551234567",
            },
          }),
          makeContext(() => ({
            agents: { entries: { main: {}, work: {} } },
            tools: {
              allow: ["read"],
              toolsBySender: { "username:blocked-user": { deny: ["read"] } },
            },
          })),
        );

        expect(firstRespondCall(respond)[0]).toBe(true);
        const actionCall = lastDispatchChannelMessageActionCall();
        expect(actionCall?.requesterSenderId).toBe("allowed-id");
        expect(actionCall?.params).toMatchObject({ mediaUrl: workspaceFile });
        expect(actionCall?.params).not.toHaveProperty("buffer");
        const mediaAccess = actionCall?.mediaAccess;
        expect(mediaAccess.localRoots).not.toContain(TEST_AGENT_WORKSPACE);
        await expect(
          loadWebMediaRaw(workspaceFile, buildOutboundMediaLoadOptions({ mediaAccess })),
        ).rejects.toThrow(/not under an allowed directory/i);
        const managed = await loadWebMediaRaw(
          managedFile,
          buildOutboundMediaLoadOptions({ mediaAccess }),
        );
        expect(managed.buffer.toString()).toBe("managed");
      } finally {
        await fs.rm(workspaceFile, { force: true });
      }
    });
  });
});
