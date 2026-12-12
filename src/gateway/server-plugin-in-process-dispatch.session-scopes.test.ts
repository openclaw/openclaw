import { createServer } from "node:http";
import { expectDefined } from "@openclaw/normalization-core";
import { describe, expect, it, vi } from "vitest";
import { slackPlugin } from "../../extensions/slack/src/channel.js";
import { createDeferred } from "../../test/helpers/promise.js";
import { prepareSystemAgentRunAdmission } from "../agents/admitted-run-context.js";
import {
  createAdmittedGatewayToolCallerIdentity,
  withGatewayToolCallerIdentity,
} from "../agents/tools/gateway-caller-context.js";
import {
  callInProcessGatewayTool,
  callInProcessGatewayToolWithCreation,
} from "../agents/tools/in-process-gateway.js";
import { createSessionsCreateTool } from "../agents/tools/sessions-create-tool.js";
import { createSessionsSpawnTool } from "../agents/tools/sessions-spawn-tool.js";
import { maybeSpawnVisibleSession } from "../agents/tools/sessions-spawn-visible.js";
import { prepareChannelRunAdmission } from "../auto-reply/reply/channel-run-admission.js";
import { withVisibleWorkSessionReporter } from "../auto-reply/reply/visible-work-sessions.js";
import { getRequesterProfile, transferRequesterProfile } from "../auto-reply/requester-profile.js";
import { readChannelContextAdmissionEvidence } from "../channels/message-access/admission-evidence.js";
import {
  createHostIngressFixture,
  ingressInput,
  ingressMessage,
} from "../channels/message-access/host-ingress.test-support.js";
import type { ChannelPlugin } from "../channels/plugins/types.public.js";
import { setRuntimeConfigSnapshot } from "../config/config.js";
import {
  assignSessionOwner,
  listSessionEntryKeysReadOnly,
  loadSessionEntry,
  upsertSessionEntryCore,
} from "../config/sessions/session-accessor.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { prepareCronRunAdmission } from "../cron/run-admission.js";
import { TEST_SCHEDULED_EXECUTION } from "../cron/scheduled-occurrence.test-support.js";
import { runMessageAction } from "../infra/outbound/message-action-runner.js";
import {
  captureActivePluginRegistrySnapshot,
  restoreActivePluginRegistrySnapshot,
  setActivePluginRegistry,
} from "../plugins/runtime.js";
import {
  bindGatewayContextResolver,
  withPluginRuntimeGatewayRequestScope,
} from "../plugins/runtime/gateway-request-scope.js";
import { createReplyTurnParticipants } from "../sessions/session-controller.tool-authority.js";
import { drainGlobalSingletonLifecycleState } from "../shared/global-singleton.js";
import { linkUserChannelIdentity } from "../state/user-channel-identities.js";
import { createOutboundTestPlugin, createTestRegistry } from "../test-utils/channel-plugins.js";
import {
  withOpenClawTestState,
  type OpenClawTestState,
} from "../test-utils/openclaw-test-state.js";
import {
  mintMessageActionTurnCapability,
  resolveMessageActionTurnAuthorization,
  resolveSessionOpeningReceipt,
  revokeMessageActionTurnCapability,
} from "./message-action-turn-capability.js";
import {
  createCoreGatewayMethodDescriptors,
  createGatewayMethodRegistry,
} from "./methods/registry.js";
import { prepareGatewayOperatorRunAuthority } from "./operator-run-authority.js";
import { createDirectChatContext } from "./server-chat.agent-events.test-helpers.js";
import { readGatewayRequestMutationAuthority } from "./server-methods/session-mutation-guards.js";
import { sessionCreateHandlers } from "./server-methods/sessions-create.js";
import type { GatewayRequestHandlerOptions } from "./server-methods/types.js";
import type { TrustedSessionCreation } from "./session-creation-provenance.js";
import { roleClient } from "./session-sharing.test-utils.js";

const kickoff = vi.hoisted(() => ({ internal: vi.fn(), external: vi.fn() }));
// mock-isolation: Control kickoff receipts without admitting or running a chat turn after creation.
vi.mock("./server-methods/chat-send-handler.js", () => ({
  handleTrustedInternalChatSend: kickoff.internal,
}));

const parentKey = "agent:main:scope-parent";
const childKey = "agent:main:dashboard:scope-child";
const missingAdmin = {
  name: "GatewayClientRequestError",
  details: {
    code: "MISSING_SCOPE",
    missingScope: "operator.admin",
    requiredScopes: ["operator.admin"],
  },
};

// These tests own spawn admission and persisted permissions, not model availability
// or inference. The router and SQLite creation owner below are never replaced.
vi.mock("../agents/subagents/spawn/subagent-spawn.runtime.js", () => ({
  prepareModelChoice: async () => ({
    kind: "resolved",
    ref: { provider: "test-provider", model: "scope-model" },
    model: { id: "scope-model", provider: "test-provider" },
  }),
}));
// mock-isolation: Isolate external chat and cron-creator admission while checking kickoff routing.
vi.mock("./server-methods/chat-send-external-entry.js", () => ({
  handleDirectExternalChatSend: async (options: GatewayRequestHandlerOptions) => {
    kickoff.external(options);
    options.respond(true, { status: "started", runId: "scope-child-run" });
  },
}));

type HostedSource = "operator" | "unidentified" | "scheduled" | "channel";

type ChannelCase =
  | "unlinked"
  | "linked"
  | "linked-other-account"
  | "unverified"
  | "mismatched"
  | "system"
  | "serialized"
  | "bot";

async function createHostedCreation(
  state: OpenClawTestState,
  source: HostedSource,
  channelCase: ChannelCase = "unlinked",
) {
  kickoff.internal.mockReset().mockImplementation(async (options: GatewayRequestHandlerOptions) => {
    options.respond(true, { status: "started", runId: "scope-independent-run" });
  });
  kickoff.external.mockClear();
  const storePath = state.path("sessions.json");
  const cfg: OpenClawConfig = {
    session: { store: storePath },
    agents: {
      defaults: {
        workspace: state.workspaceDir,
        model: { primary: "test-provider/scope-model" },
        subagents: { allowAgents: ["main", "reviewer"] },
      },
      entries: { main: {}, reviewer: {} },
    },
    gateway: {
      roles: {
        default: "view",
        definitions: {
          view: {
            agents: ["main"],
            scopes: ["operator.sessions.write"],
            sessions: { others: "none" },
            sandbox: "required",
          },
        },
      },
    },
  };
  await state.writeConfig(cfg);
  setRuntimeConfigSnapshot(cfg);
  const client = roleClient("view", "native-session-scope");
  client.connect.scopes = ["operator.sessions.write"];
  const profileId = expectDefined(client.authenticatedUserProfile, "original person").profileId;
  const person = { type: "human", source: "profile", id: profileId } as const;
  const parentScope = { agentId: "main", sessionKey: parentKey, storePath };
  const childScope = { ...parentScope, sessionKey: childKey };
  await upsertSessionEntryCore(parentScope, {
    sessionId: "scope-parent-session",
    updatedAt: 1,
    sandbox: "required",
    permissionMode: "full",
    ...(source === "scheduled" ? {} : { createdActor: person }),
  });
  if (source === "channel") {
    assignSessionOwner(parentScope, {
      owner: { type: "human", id: profileId },
      assignedBy: { type: "system", id: "fixture" },
    });
  }
  expect(loadSessionEntry(parentScope)?.sessionId).toBe("scope-parent-session");
  const context = createDirectChatContext({
    getRuntimeConfig: () => cfg,
    loadGatewayModelCatalog: async () => [
      { id: "scope-model", name: "Scope model", provider: "test-provider" },
    ],
  });
  context.resolveGatewayContext = () => context;
  const sourceController = new AbortController();
  const captured =
    source === "operator"
      ? expectDefined(
          await prepareGatewayOperatorRunAuthority({
            client,
            context,
            sourceAuthority: {
              signal: sourceController.signal,
              assertCurrent: () => sourceController.signal.throwIfAborted(),
            },
          }),
          "original source",
        )
      : undefined;
  const scheduled =
    source === "scheduled"
      ? prepareCronRunAdmission({
          scheduledExecution: TEST_SCHEDULED_EXECUTION,
          deliveryAttemptFence: { beforeAttempt: async () => {}, assertCurrent: () => {} },
          cfg,
          runId: "scope-parent-run",
          agentId: "main",
          sessionId: "scope-parent-session",
          sessionKey: parentKey,
          jobId: "scope-test-job",
        })
      : undefined;
  const channelHost =
    source === "channel" ? createHostIngressFixture("discord", cfg, context) : undefined;
  const senderId = "channel-person";
  if (channelCase === "linked" || channelCase === "linked-other-account") {
    linkUserChannelIdentity(profileId, {
      channelId: "discord",
      accountId: channelCase === "linked" ? "default" : "other-account",
      senderId,
    });
  }
  const message = ingressMessage("discord", parentKey, senderId, {
    sender: { id: senderId, isBot: channelCase === "bot" },
  });
  const channelContext = channelHost
    ? channelHost.buildContext({
        ...message,
        channelIngress: await channelHost.ingress.resolveStable(
          ingressInput(message, {
            identity: { authentication: "verified" },
            ...(channelCase === "unverified"
              ? { subject: { stableId: senderId, authentication: { stableId: "asserted" } } }
              : {}),
          }),
        ),
      })
    : undefined;
  const channelRun = {};
  if (channelContext) {
    if (channelCase === "linked") {
      expect(getRequesterProfile(channelContext)?.id).toBe(profileId);
    }
    if (channelCase === "mismatched") {
      channelContext.AccountId = "different-account";
    }
    if (channelCase === "system") {
      channelContext.InputProvenance = { kind: "internal_system" };
    }
    // Same private source-to-run handoff used by get-reply-run-execute.ts.
    transferRequesterProfile(channelContext, {}, channelRun);
  }
  const channelAdmission = channelContext
    ? prepareChannelRunAdmission({
        cfg,
        runId: "scope-parent-run",
        agentId: "main",
        ingressKind: "channel",
        boundary: "discord",
        sourceContext:
          channelCase === "serialized" ? structuredClone(channelRun) : { ...channelRun },
        evidence: readChannelContextAdmissionEvidence(channelContext),
      })
    : undefined;
  const parent =
    channelAdmission ??
    scheduled?.preparedRunAdmission ??
    prepareSystemAgentRunAdmission(
      cfg,
      "scope-parent-run",
      "main",
      "scope-test",
      undefined,
      captured?.authority,
    );
  const admitted = await parent.admit("embedded");
  bindGatewayContextResolver(admitted, () => context);
  const caller = expectDefined(
    createAdmittedGatewayToolCallerIdentity({
      admittedRunContext: admitted,
      // Operator scenarios start with a human request, not only an execution grant.
      // Keep those causal facts separate from the authority captured above.
      requesterOrigin:
        source === "operator" ? { sessionKey: parentKey, operatorProfileId: profileId } : undefined,
      agentId: "main",
      sessionKey: parentKey,
      approvalSignals: [sourceController.signal],
    }),
    "hosted caller",
  );
  const channelParticipants = channelHost ? createReplyTurnParticipants(undefined) : undefined;
  if (channelParticipants) {
    caller.personalToolParticipants = channelParticipants;
  }
  const beforeCreate = vi.fn(async () => {});
  const handler = vi.fn(async (options: GatewayRequestHandlerOptions) => {
    // Observe the real router admission, then call the real SQLite creation owner.
    expect(options.client?.internal?.syntheticClient).toBe(true);
    expect(options.client?.connect.scopes).not.toContain("operator.admin");
    if (source === "operator") {
      expect(options.client?.connect.scopes).toEqual(["operator.sessions.write"]);
      expect(readGatewayRequestMutationAuthority(options).sessionScope).toBe(
        "operator.sessions.write",
      );
      const original = expectDefined(captured, "original source").authority;
      expect(options.client?.internal?.operatorRunAuthority?.source).toBe(original.source);
      expect(options.client?.internal?.operatorRoleActor).toEqual({ kind: "operator", profileId });
    } else {
      expect(options.client?.internal?.operatorRunAuthority).toBeUndefined();
      expect(options.client?.internal?.operatorRoleActor).toEqual({ kind: "system" });
    }
    await beforeCreate();
    await expectDefined(sessionCreateHandlers["sessions.create"], "creation owner")(options);
  });
  const chatHandler = vi.fn(async (options: GatewayRequestHandlerOptions) => {
    options.sessionMutationAuthorization?.assertCurrent();
    options.respond(true, { status: "started" });
  });
  context.getGatewayMethodRegistry = () =>
    createGatewayMethodRegistry(
      createCoreGatewayMethodDescriptors({
        "sessions.create": handler,
        "chat.send": chatHandler,
      }),
    );
  const withCaller = <T>(run: () => T) => withGatewayToolCallerIdentity(caller, run);
  const create = (
    params: Record<string, unknown> = {},
    creation: Partial<TrustedSessionCreation> = {},
  ) => {
    const invoke = () =>
      withCaller(() =>
        callInProcessGatewayToolWithCreation<{ key: string; sessionId: string }>(
          "sessions.create",
          {
            agentId: "main",
            key: childKey,
            parentSessionKey: parentKey,
            spawnDepth: 1,
            ...params,
          },
          {
            via: "spawn",
            actor: { type: "agent", id: "main" },
            requesterSessionKey: parentKey,
            inheritedToolPolicy: { version: 1, allow: [], deny: [] },
            ...creation,
          },
        ),
      );
    if (source !== "unidentified") {
      return invoke();
    }
    // An unidentified external scope must not acquire the host's system identity.
    return withPluginRuntimeGatewayRequestScope(
      {
        context,
        client: { connect: client.connect },
        isWebchatConnect: () => false,
      },
      invoke,
    );
  };
  // Production assembly passes the run's trusted spawn context; see openclaw-tools.ts.
  const bindTool = async (extra: Parameters<typeof createSessionsCreateTool>[0] = {}) => {
    const tool = await withCaller(() =>
      createSessionsCreateTool({
        config: cfg,
        agentSessionKey: parentKey,
        expectedParentSessionId: "scope-parent-session",
        requesterAgentIdOverride: "main",
        workspaceDir: state.workspaceDir,
        ...extra,
      }),
    );
    return {
      tool,
      toolCreate: (
        params: Record<string, unknown> = {},
        toolCallId = "create-independent",
        signal?: AbortSignal,
      ) => withCaller(() => tool.execute(toolCallId, params, signal)),
    };
  };
  return {
    ...(await bindTool()),
    bindTool,
    withCaller,
    cfg,
    workspaceDir: state.workspaceDir,
    create,
    spawn: (mode: SessionEntry["permissionMode"], agentId?: string) =>
      withCaller(() =>
        maybeSpawnVisibleSession({
          raw: { visible: true, model: "test-provider/scope-model" },
          task: "Inspect the isolated workspace.",
          label: "Scheduled child",
          runtime: "subagent",
          requestedAgentId: agentId,
          sandbox: "inherit",
          expectsCompletionMessage: false,
          options: {
            config: cfg,
            agentSessionKey: parentKey,
            ...(mode ? { sessionPermissionPolicy: { mode, root: state.workspaceDir } } : {}),
            countActiveRuns: () => 0,
            registerRun: vi.fn(),
          },
        }),
      ),
    read: (key = childKey, agentId = "main") =>
      loadSessionEntry({ storePath, sessionKey: key, agentId }),
    keys: () => listSessionEntryKeysReadOnly({ agentId: "main", storePath }),
    seedForeign: async () => {
      await upsertSessionEntryCore(childScope, {
        sessionId: "foreign-session",
        updatedAt: 1,
        label: "Foreign unchanged",
        createdActor: { type: "human", source: "profile", id: "other-person" },
      });
    },
    seedThreadRoot: async (key: string) => {
      await upsertSessionEntryCore(
        { agentId: "main", sessionKey: key, storePath },
        {
          sessionId: "scope-thread-root-session",
          updatedAt: 1,
          sandbox: "required",
        },
      );
    },
    handler,
    chatHandler,
    send: (key: string) =>
      withCaller(() =>
        callInProcessGatewayTool("chat.send", {
          sessionKey: key,
          message: "Follow up",
          idempotencyKey: "guest-followup",
        }),
      ),
    beforeCreate,
    revoke: () => sourceController.abort(new Error("original native source revoked")),
    profileId,
    retireChannel: () => channelHost?.retire(),
    dispose: async () => {
      channelParticipants?.close();
      channelHost?.retire();
      (scheduled ?? parent).close();
      captured?.release();
      // Retire the embedded placement owner before removing this fixture's state directory.
      await drainGlobalSingletonLifecycleState();
    },
  };
}

async function withHostedCreation(
  run: (fixture: Awaited<ReturnType<typeof createHostedCreation>>) => Promise<void>,
  source: HostedSource = "operator",
  channelCase: ChannelCase = "unlinked",
) {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const fixture = await createHostedCreation(state, source, channelCase);
    try {
      await run(fixture);
    } finally {
      await fixture.dispose();
    }
  });
}

describe("hosted session tool narrow scope projection", () => {
  it("creates through the real router with the original narrow operator source", () =>
    withHostedCreation(async (fixture) => {
      const created = await fixture.create();
      expect(created.key).toBe(childKey);
      expect(fixture.handler).toHaveBeenCalledOnce();
      expect(fixture.read()).toMatchObject({
        sessionId: created.sessionId,
        sandbox: "required",
        createdActor: { type: "human", source: "profile", id: fixture.profileId },
      });
    }));

  it("does not mutate a foreign target through the native creation alias", () =>
    withHostedCreation(async (fixture) => {
      await fixture.seedForeign();
      const before = fixture.read();
      await expect(fixture.create({ label: "Rejected" })).rejects.toThrow(
        'Session "agent:main:dashboard:scope-child" was not found.',
      );
      expect(fixture.handler).not.toHaveBeenCalled();
      expect(fixture.read()).toEqual(before);
    }));

  it("hides an existing parent from a hosted caller without external provenance", () =>
    withHostedCreation(async (fixture) => {
      await expect(fixture.create()).rejects.toThrow(`Session "${parentKey}" was not found.`);
      expect(fixture.handler).not.toHaveBeenCalled();
      expect(fixture.read()).toBeUndefined();
    }, "unidentified"));

  it.each(["operator", "scheduled"] as const)(
    "cancels %s session creation when its invocation ends before COMMIT",
    (source) =>
      withHostedCreation(async (fixture) => {
        const entered = createDeferred();
        const release = createDeferred();
        fixture.beforeCreate.mockImplementation(async () => {
          entered.resolve();
          await release.promise;
        });
        const request = fixture.create({}, { inheritedPermissionMode: "full" });
        const rejected = expect(request).rejects.toThrow("original native source revoked");
        try {
          await Promise.race([entered.promise, request]);
          expect(fixture.handler).toHaveBeenCalledOnce();
          fixture.revoke();
        } finally {
          release.resolve();
          await rejected;
        }
        expect(fixture.read()).toBeUndefined();
      }, source),
  );
});

describe("hosted visible spawn permission inheritance", () => {
  it.each([
    { mode: undefined, agentId: "main", source: "scheduled" },
    { mode: "read-only", agentId: "main", source: "scheduled" },
    { mode: "full", agentId: "reviewer", source: "scheduled" },
    { mode: "full", agentId: "main", source: "operator" },
  ] as const)(
    "persists effective $mode permission for $agentId from $source without granting admin scope",
    ({ mode, agentId, source }) =>
      withHostedCreation(async (fixture) => {
        // Runtime narrowing must survive the child's next turn, not reload full access.
        expect(fixture.read(parentKey)?.permissionMode).toBe("full");
        const result = await fixture.spawn(mode, agentId);
        expect(result).toMatchObject({
          status: "accepted",
          childSessionKey: expect.stringContaining(`agent:${agentId}:dashboard:`),
        });
        const key = result?.childSessionKey;
        if (typeof key !== "string") {
          throw new Error("visible spawn did not return its committed child");
        }
        expect(fixture.handler).toHaveBeenCalledOnce();
        const child = fixture.read(key, agentId);
        expect(child).toMatchObject({
          parentSessionKey: parentKey,
          spawnDepth: 1,
          sandbox: "required",
        });
        expect(child?.permissionMode).toBe(mode);
      }, source),
  );

  it("keeps an explicit public full-access request admin-gated", () =>
    withHostedCreation(async (fixture) => {
      await expect(
        fixture.create({ permissionMode: "full" }, { inheritedPermissionMode: "full" }),
      ).rejects.toMatchObject(missingAdmin);
      expect(fixture.handler).not.toHaveBeenCalled();
      expect(fixture.read()).toBeUndefined();
    }));

  it("rejects inherited permission when the spawn actor is not the current requester", () =>
    withHostedCreation(async (fixture) => {
      await expect(
        fixture.create(
          {},
          {
            actor: { type: "agent", id: "reviewer" },
            inheritedPermissionMode: "full",
          },
        ),
      ).rejects.toThrow(/permission inheritance/i);
      expect(fixture.read()).toBeUndefined();
    }, "scheduled"));
});

describe("independent session creation tool", () => {
  it("creates once through the real Gateway for a confirmed unlinked-channel root", () =>
    withHostedCreation(
      async ({ bindTool, cfg, read, handler, send, chatHandler, workspaceDir }) => {
        const runId = "scope-parent-run";
        const messageId = "171.222";
        const title = "2026-12-08, Atomic opener #1, continue";
        const requests: Array<{ path: string; body: URLSearchParams }> = [];
        const server = createServer((request, response) => {
          const chunks: Buffer[] = [];
          request.on("data", (chunk: Buffer) => chunks.push(chunk));
          request.on("end", () => {
            const body = new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
            requests.push({ path: request.url ?? "", body });
            const ts = requests.length === 1 ? messageId : "171.223";
            response.writeHead(200, { "content-type": "application/json" });
            response.end(JSON.stringify({ ok: true, channel: "C123", ts }));
          });
        });
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        const address = server.address();
        if (!address || typeof address === "string") {
          throw new Error("isolated Slack transport did not bind a TCP port");
        }
        vi.stubEnv("SLACK_API_URL", `http://127.0.0.1:${address.port}/api/`);
        const token = mintMessageActionTurnCapability({
          agentId: "main",
          runId,
          sessionKey: parentKey,
          sessionId: "scope-parent-session",
        });
        const registrySnapshot = captureActivePluginRegistrySnapshot();
        try {
          const authorization = resolveMessageActionTurnAuthorization({
            token,
            agentId: "main",
            runId,
            sessionKey: parentKey,
            sessionId: "scope-parent-session",
          });
          expect(authorization).toBeDefined();
          setActivePluginRegistry(
            createTestRegistry([{ pluginId: "slack", source: "test", plugin: slackPlugin }]),
          );
          const sendOpening = (params: Record<string, unknown>) =>
            runMessageAction({
              cfg: {
                ...cfg,
                channels: { slack: { botToken: "xoxb-isolated-proof" } },
              },
              action: "send",
              params: { channel: "slack", target: "channel:C123", ...params },
              agentId: "main",
              runId,
              sessionId: "scope-parent-session",
              sessionKey: parentKey,
              sourceReplySessionKey: parentKey,
              defaultAccountId: "default",
              messageActionAuthorization: authorization,
            });
          await sendOpening({ message: title, topLevel: true });
          await sendOpening({ message: "First reply", threadId: messageId });
          expect(requests).toHaveLength(2);
          expect(requests.map((request) => request.path)).toEqual([
            "/api/chat.postMessage",
            "/api/chat.postMessage",
          ]);
          expect(requests[0]?.body.get("channel")).toBe("C123");
          expect(requests[0]?.body.get("text")).toContain("Atomic opener #1");
          expect(requests[0]?.body.get("thread_ts")).toBeNull();
          expect(requests[1]?.body.get("thread_ts")).toBe(messageId);
          const opening = resolveSessionOpeningReceipt({
            token,
            agentId: "main",
            runId,
            sessionKey: parentKey,
            sessionId: "scope-parent-session",
            messageId,
          });
          expect(opening).toMatchObject({ messageId, title, firstReplyConfirmed: true });
          const rootKey = expectDefined(opening, "confirmed opener receipt").parentSessionKey;
          expect(read(rootKey)).toMatchObject({ sessionId: opening?.parentSessionId });
          const { toolCreate } = await bindTool({
            messageActionTurnCapability: token,
            requesterModel: { provider: "test-provider", model: "scope-model" },
            requesterTurnRunId: runId,
            senderIsOwner: false,
            sessionPermissionPolicy: { mode: "read-only", root: workspaceDir },
          });

          const args = { label: title, parentMessageId: messageId };
          const [first, retry] = await Promise.all([
            toolCreate(args, "confirmed-root-create"),
            toolCreate(args, "confirmed-root-retry"),
          ]);
          const receipt = first.details as { sessionKey: string; sessionId: string };

          expect(retry.details).toEqual(first.details);
          expect(handler).toHaveBeenCalledOnce();
          expect(handler.mock.calls[0]?.[0].params).toMatchObject({
            model: "test-provider/scope-model",
          });
          expect(handler.mock.calls[0]?.[0].params).not.toHaveProperty("idempotencyKey");
          expect(read(receipt.sessionKey)).toMatchObject({
            sessionId: receipt.sessionId,
            parentSessionKey: rootKey,
            spawnedBy: rootKey,
            spawnDepth: 1,
            createdIndependently: true,
            permissionMode: "read-only",
          });
          await expect(send(receipt.sessionKey)).resolves.toMatchObject({ status: "started" });
          expect(chatHandler).toHaveBeenCalledOnce();
        } finally {
          restoreActivePluginRegistrySnapshot(registrySnapshot);
          revokeMessageActionTurnCapability(token);
          vi.unstubAllEnvs();
          await new Promise<void>((resolve, reject) =>
            server.close((error) => (error ? reject(error) : resolve())),
          );
        }
      },
      "channel",
    ));

  it.each([false, true])(
    "creates for an admitted unlinked channel (supplied user=%s)",
    (suppliedUser) =>
      withHostedCreation(async ({ bindTool, read, profileId, handler }) => {
        // The parent row deliberately names a real unrelated profile; it is metadata, not a grant.
        expect(read(parentKey)?.createdActor?.id).toBe(profileId);
        const { toolCreate } = await bindTool({
          inheritedToolDenylist: ["exec"],
          sessionPermissionPolicy: { mode: "read-only", root: "/workspace" },
        });
        const result = await toolCreate(suppliedUser ? { user: profileId } : {});
        const receipt = result.details as { sessionKey: string; sessionId: string };
        expect(result.details).toMatchObject({ runStarted: false });
        expect(handler).toHaveBeenCalledOnce();
        expect(read(receipt.sessionKey)).toMatchObject({
          sessionId: receipt.sessionId,
          sandbox: "required",
          permissionMode: "read-only",
          inheritedToolDeny: ["exec"],
          spawnedBy: parentKey,
        });
        expect(kickoff.internal).not.toHaveBeenCalled();
        expect(kickoff.external).not.toHaveBeenCalled();
      }, "channel"),
  );

  it.each([
    "linked",
    "unverified",
    "mismatched",
    "system",
    "serialized",
    "bot",
    "retired",
  ] as const)("keeps explicit-user validation for a %s channel source", (source) =>
    withHostedCreation(
      async ({ toolCreate, profileId, handler, keys, retireChannel }) => {
        const before = await keys();
        if (source === "retired") {
          retireChannel();
        }
        await expect(toolCreate({ user: profileId, message: "No fallback" })).rejects.toThrow(
          source === "retired" ? /channel requester is no longer current/i : /no person authority/i,
        );
        expect(await keys()).toEqual(before);
        expect(handler).not.toHaveBeenCalled();
        expect(kickoff.internal).not.toHaveBeenCalled();
        expect(kickoff.external).not.toHaveBeenCalled();
      },
      "channel",
      source === "retired" ? "unlinked" : source,
    ),
  );

  it("does not normalize user for sessions_spawn on the same unlinked channel turn", () =>
    withHostedCreation(async ({ cfg, withCaller, profileId, handler, keys }) => {
      const before = await keys();
      const spawn = createSessionsSpawnTool({ config: cfg, agentSessionKey: parentKey });
      await expect(
        withCaller(() =>
          spawn.execute("explicit-spawn", { user: profileId, visible: true, task: "Bounded work" }),
        ),
      ).rejects.toThrow(/no person authority/i);
      expect(await keys()).toEqual(before);
      expect(handler).not.toHaveBeenCalled();
    }, "channel"));

  it("uses the sender account linkage, not another account's profile", () =>
    withHostedCreation(
      async ({ toolCreate, handler }) => {
        expect((await toolCreate({ user: "unrelated-profile" })).details).toMatchObject({
          runStarted: false,
        });
        expect(handler).toHaveBeenCalledOnce();
      },
      "channel",
      "linked-other-account",
    ));

  it.each(["scheduled", "unidentified"] as const)(
    "refuses an unrelated owner/profile ID from a %s run before any creation effect",
    (source) =>
      withHostedCreation(async ({ toolCreate, read, profileId, keys, handler }) => {
        const before = await keys();
        const parent = read(parentKey);
        await expect(toolCreate({ user: profileId, message: "Wrong requester" })).rejects.toThrow(
          /active personal-tool turn/i,
        );
        expect(await keys()).toEqual(before);
        expect(read(parentKey)).toEqual(parent);
        expect(handler).not.toHaveBeenCalled();
        expect(kickoff.internal).not.toHaveBeenCalled();
        expect(kickoff.external).not.toHaveBeenCalled();
      }, source),
  );

  it("creates a guest-owned idle visible session with spawn lineage and a bounded receipt", () =>
    withHostedCreation(async ({ tool, toolCreate, read, profileId }) => {
      expect(tool?.name).toBe("sessions_create");
      const result = await toolCreate({ label: "Independent investigation" });
      expect(result.details).toEqual({
        sessionKey: expect.any(String),
        sessionId: expect.any(String),
        runStarted: false,
      });
      const receipt = result.details as { sessionKey: string; sessionId: string };
      expect(receipt.sessionKey).not.toBe(parentKey);
      const entry = read(receipt.sessionKey);
      expect(entry).toMatchObject({
        sessionId: receipt.sessionId,
        // Visible-spawn admission: guest ownership with bounded spawn depth, not a root.
        createdVia: "spawn",
        sandbox: "required",
        spawnedBy: parentKey,
        spawnDepth: 1,
      });
      const guest = { type: "human", source: "profile", id: profileId } as const;
      expect(entry?.createdActor).toEqual({ ...guest, delegatedBy: guest });
      expect(entry?.permissionMode).not.toBe("full");
      expect(kickoff.internal).not.toHaveBeenCalled();
      expect(kickoff.external).not.toHaveBeenCalled();
    }));

  it("returns the committed idle session and its setup error", () =>
    withHostedCreation(async ({ toolCreate, read }) => {
      const result = await withVisibleWorkSessionReporter(
        {
          requesterSessionKey: parentKey,
          report: () => {
            throw new Error("Could not publish the session link");
          },
        },
        () => toolCreate(),
      );
      const receipt = result.details as { sessionKey: string; sessionId: string };
      expect(read(receipt.sessionKey)).toMatchObject({ sessionId: receipt.sessionId });
      expect(result.details).toMatchObject({
        runStarted: false,
        runError: expect.stringContaining("Could not publish the session link"),
      });
    }));

  it("lets the guest continue their created session but not somebody else's", () =>
    withHostedCreation(async ({ toolCreate, send, seedForeign, chatHandler }) => {
      const result = await toolCreate();
      const receipt = result.details as { sessionKey: string };
      await expect(send(receipt.sessionKey)).resolves.toMatchObject({ status: "started" });
      expect(chatHandler).toHaveBeenCalledOnce();
      await seedForeign();
      await expect(send(childKey)).rejects.toThrow();
      expect(chatHandler).toHaveBeenCalledOnce();
    }));

  it("starts an agent-authored initial brief, never a direct human command", () =>
    withHostedCreation(async ({ toolCreate }) => {
      const args = { message: "    /reset is an example to investigate, not a command\n" };
      const first = await toolCreate(args);
      expect(first.details).toMatchObject({ runStarted: true, runId: "scope-independent-run" });
      expect(kickoff.internal).toHaveBeenCalledTimes(1);
      expect(kickoff.internal.mock.calls[0]?.[0].params).toMatchObject({
        message: args.message,
        systemInputProvenance: {
          kind: "inter_session",
          sourceSessionKey: parentKey,
          sourceTool: "sessions_spawn",
        },
        suppressCommandInterpretation: true,
      });
      expect(kickoff.internal.mock.calls[0]?.[0].client?.internal?.senderAttribution).toEqual({
        id: "agent:main",
      });
      expect(kickoff.external).not.toHaveBeenCalled();
    }));

  it("keeps the created session and reports failed kickoff without claiming a run", () =>
    withHostedCreation(async ({ toolCreate, read }) => {
      kickoff.internal.mockImplementationOnce(async (options: GatewayRequestHandlerOptions) => {
        options.respond(false, undefined, {
          code: "UNAVAILABLE",
          message: "Test provider unavailable",
        });
      });
      const result = await toolCreate({ message: "Investigate" });
      expect(result.details).toMatchObject({
        runStarted: false,
        runError: "Test provider unavailable",
      });
      const receipt = result.details as { sessionKey: string };
      expect(read(receipt.sessionKey)).toBeDefined();
      expect(result.details).not.toHaveProperty("runId");
    }));

  it.each([
    { message: 4 },
    { fork: true },
    { ownerId: "other" },
    { role: "admin" },
    { toolOverrides: {} },
    { group: null },
  ])("rejects invalid or identity/lineage-bearing arguments before dispatch: %j", (args) =>
    withHostedCreation(async ({ toolCreate, handler }) => {
      await expect(toolCreate(args)).rejects.toThrow();
      expect(handler).not.toHaveBeenCalled();
    }),
  );

  it("retains backend role-agent, creating-run permission, and workspace restrictions", () =>
    withHostedCreation(async ({ toolCreate, bindTool, keys, read, workspaceDir }) => {
      const before = await keys();
      await expect(toolCreate({ agentId: "reviewer" }, "forbidden-agent")).rejects.toThrow();
      // Permission comes from the creating run, never from model input.
      await expect(toolCreate({ permissionMode: "full" }, "full-mode")).rejects.toThrow(
        /does not accept: permissionMode/,
      );
      // Sandboxed visible sessions refuse any cwd outside the target workspace.
      for (const cwd of ["relative", "/"]) {
        const refused = await toolCreate({ cwd }, "outside-workspace");
        expect(refused.details).toMatchObject({ status: "forbidden" });
      }
      expect(await keys()).toEqual(before);
      const restricted = await bindTool({
        sessionPermissionPolicy: { mode: "read-only", root: workspaceDir },
      });
      const result = await restricted.toolCreate({}, "restricted-run");
      const receipt = result.details as { sessionKey: string };
      expect(read(receipt.sessionKey)?.permissionMode).toBe("read-only");
    }));

  it.each(["unidentified", "scheduled"] as const)(
    "creates from a %s run with the parent's owner and containment, never an operator grant",
    (source) =>
      withHostedCreation(async ({ toolCreate, handler, read, profileId }) => {
        const result = await toolCreate({ message: "Investigate" });
        const receipt = result.details as { sessionKey: string };
        // The handler asserts the router admitted no operator.admin or operator run authority.
        expect(handler).toHaveBeenCalledOnce();
        const entry = read(receipt.sessionKey);
        expect(entry).toMatchObject({
          createdVia: "spawn",
          sandbox: "required",
          spawnedBy: parentKey,
          spawnDepth: 1,
        });
        // Ownership is inherited from the parent row, never from the run's source.
        if (source === "scheduled") {
          expect(entry?.createdActor).toBeUndefined();
        } else {
          expect(entry?.createdActor).toMatchObject({
            type: "human",
            source: "profile",
            id: profileId,
          });
        }
        expect(entry?.permissionMode).not.toBe("full");
      }, source),
  );

  it("fences tool cancellation before the creation commit", () =>
    withHostedCreation(async ({ toolCreate, beforeCreate, keys }) => {
      const before = await keys();
      const abort = new AbortController();
      beforeCreate.mockImplementationOnce(async () => {
        abort.abort(new Error("Tool canceled"));
      });
      // The creation owner checks the tool's source at commit and leaves no new row.
      await expect(toolCreate({}, "canceled-create", abort.signal)).rejects.toThrow(
        "Tool canceled",
      );
      expect(await keys()).toEqual(before);
    }));
});
