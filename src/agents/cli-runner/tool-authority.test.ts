import { afterEach, describe, expect, it, vi } from "vitest";
import { buildReplyRunStateParams } from "../../auto-reply/reply/agent-runner-run-params.js";
import * as replyAuthority from "../../auto-reply/reply/reply-tool-authority.js";
import { resolveInboundReplyToolAuthorityOverlay } from "../../auto-reply/reply/reply-tool-authority.js";
import type { ReplyToolAuthorityInput } from "../../auto-reply/reply/reply-tool-authority.types.js";
import { prepareSteeringDelivery } from "../../auto-reply/reply/steering-delivery-preparation.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import {
  captureReplyExecutionSelection,
  isSameReplyExecutionSelection,
} from "../../sessions/session-controller.execution-selection.js";
import { createReplyOperation } from "../../sessions/session-controller.js";
import { captureReplyMessageInjectionTarget } from "../../sessions/session-controller.message-injection.js";
import * as joinObservation from "../../sessions/session-controller.message-join-observation.js";
import { prepareReplyMessageContinuation } from "../../sessions/session-controller.message-join.js";
import { testing as replyTesting } from "../../sessions/session-controller.test-support.js";
import { createTestOperatorAuthority } from "../admitted-run-context.test-support.js";
import { buildCommandAttemptToolContext } from "../command/attempt-tool-context.js";
import { withPreparedEmbeddedRunToolAuthority } from "../harness/tool-authority.runtime.js";
import { admitted as withAdmittedEmbeddedRun } from "../harness/tool-authority.runtime.test-support.js";
import { captureRequesterOrigin } from "../requester-origin.js";
import { captureCliRunToolAuthority } from "./tool-authority.js";
import type { RunCliAgentParams } from "./types.js";

afterEach(() => {
  replyTesting.resetSessionControllerForTest();
  vi.restoreAllMocks();
});

type AuthorityRead = { key: PropertyKey; present: boolean; value: unknown };
function observeReads<T extends object>(target: T, reads: AuthorityRead[]): T {
  return new Proxy(target, {
    get(object, key, receiver) {
      const value: unknown = Reflect.get(object, key, receiver);
      reads.push({ key, present: Object.hasOwn(object, key), value });
      return value;
    },
  });
}

describe("CLI question creator binding", () => {
  it("projects the same policy and execution facts without reading the prompt", () => {
    const optionalFacts = [
      "sessionKey",
      "runtimePolicySessionKey",
      "config",
      "agentDir",
      "agentAccountId",
      "operatorProfileId",
      "messageProvider",
      "requesterOrigin",
      "conversationId",
      "messageThreadId",
      "conversationToolPolicy",
      "senderIsOwner",
      "gitContributorProfileId",
      "inputProvenance",
      "trustedInternalHandoff",
      "scheduledToolPolicy",
      "execOverrides",
      "bashElevated",
      "approvalReviewerDeviceId",
      "authProfileId",
      "clientCaps",
      "gatewayUiCommandTarget",
      "toolBindings",
    ] as const satisfies readonly (keyof RunCliAgentParams)[];
    let promptReads = 0;
    const params: RunCliAgentParams = {
      ...Object.fromEntries(optionalFacts.map((key) => [key, undefined])),
      sessionId: "cli-policy-projection",
      sessionFile: "/workspace/session.jsonl",
      workspaceDir: "/caller-workspace",
      cwd: "/caller-cwd",
      provider: "cli",
      modelProvider: "fixture",
      model: "fixture-model",
      timeoutMs: 1_000,
      runId: "cli-policy-projection",
      get prompt() {
        promptReads++;
        return "private turn body";
      },
      messageProvider: "telegram",
      senderId: null,
      senderName: "Sender",
      sessionEntry: {
        sessionId: "cli-policy-projection",
        updatedAt: 1,
        chatType: "group",
        permissionMode: "full",
        toolOverrides: { webSearch: false },
      },
      authProfileId: "selected-profile",
    };
    const workspace = {
      agentId: "main",
      workspaceDir: "/workspace",
      cwd: "/workspace/subdir",
      agentDir: "/agent",
    };
    const absentKeys = [
      "authProfileIdSource",
      ...([
        "elevatedLevel",
        "memberRoleIds",
        "runtimePluginToolGrant",
        "traceAuthorized",
      ] as const satisfies readonly Exclude<
        keyof ReplyToolAuthorityInput["run"],
        keyof RunCliAgentParams
      >[]),
    ];
    const prepare = replyAuthority.prepareReplyToolAuthority;
    const capture = joinObservation.captureReplyMessageJoinObservation;
    const observationSpy = vi
      .spyOn(joinObservation, "captureReplyMessageJoinObservation")
      .mockImplementationOnce((input) => {
        const legacyReads: AuthorityRead[] = [];
        const projectedReads: AuthorityRead[] = [];
        const legacy = capture({
          ...input,
          run: observeReads(
            {
              ...params,
              ...workspace,
              cwd: params.cwd,
              authProfileIdSource: params.authProfileIdSource,
            },
            legacyReads,
          ),
        });
        const projected = capture({ ...input, run: observeReads(input.run, projectedReads) });
        expect(projectedReads).toEqual(legacyReads);
        expect(projectedReads.filter((read) => !read.present)).toEqual([]);
        expect(projected).toEqual(legacy);
        return projected;
      });
    const authoritySpy = vi
      .spyOn(replyAuthority, "prepareReplyToolAuthority")
      .mockImplementationOnce((input, ...rest) => {
        const legacyReads: AuthorityRead[] = [];
        const projectedReads: AuthorityRead[] = [];
        const legacyRun = {
          ...params,
          agentId: workspace.agentId,
          chatType: params.chatType ?? params.sessionEntry?.chatType,
          provider: params.modelProvider ?? params.provider,
          model: params.model ?? "default",
          workspaceDir: workspace.workspaceDir,
          cwd: workspace.cwd,
          permissionMode: params.sessionEntry?.permissionMode,
          toolOverrides: params.toolOverrides ?? params.sessionEntry?.toolOverrides,
          senderId: params.senderId ?? undefined,
          senderName: params.senderName ?? undefined,
          senderUsername: params.senderUsername ?? undefined,
          senderE164: params.senderE164 ?? undefined,
          groupId: params.groupId ?? undefined,
          groupChannel: params.groupChannel ?? undefined,
          groupSpace: params.groupSpace ?? undefined,
          spawnedBy: params.spawnedBy ?? undefined,
        };
        const legacy = prepare({ ...input, run: observeReads(legacyRun, legacyReads) }, ...rest);
        const projected = prepare(
          { ...input, run: observeReads(input.run, projectedReads) },
          ...rest,
        );
        try {
          expect(projectedReads).toEqual(legacyReads);
          expect(
            new Set(
              projectedReads
                .filter((read) => typeof read.key === "string" && !read.present)
                .map((read) => read.key),
            ),
          ).toEqual(new Set(absentKeys));
          expect(projected.personalToolOwner).toEqual(legacy.personalToolOwner);
          expect(projected.requesterPrincipalKey).toBe(legacy.requesterPrincipalKey);
          expect(projected.requestedRoute).toEqual(legacy.requestedRoute);
        } finally {
          legacy.close();
        }
        return projected;
      });
    using authority = captureCliRunToolAuthority(params, workspace);
    expect(observationSpy).toHaveBeenCalledOnce();
    expect(authoritySpy).toHaveBeenCalledOnce();
    // The two legacy reconstructions above read the getter once apiece; production must not.
    expect(promptReads).toBe(2);
    expect(authority.finalizeSessionEventSourcePolicy(params).settings?.toolOverrides).toEqual({
      webSearch: false,
    });
  });

  it("keeps group members of a hook cap in the completion cap", () => {
    const params: RunCliAgentParams = {
      sessionId: "agent:main:completion-cap",
      sessionFile: "/workspace/session.jsonl",
      workspaceDir: "/workspace",
      provider: "claude-cli",
      prompt: "start a background command",
      timeoutMs: 1_000,
      runId: "completion-cap",
    };
    using authority = captureCliRunToolAuthority(params, {
      agentId: "main",
      workspaceDir: "/workspace",
      cwd: "/workspace",
      agentDir: "/agent",
    });
    const hookCap = ["group:fs", "group:runtime", "message", "session_status", "WebSearch"];
    const openClaw = [
      "read",
      "write",
      "edit",
      "apply_patch",
      "exec",
      "process",
      "message",
      "session_status",
      "web_fetch",
    ];

    const withNativeTool = authority.finalizeSessionEventSourcePolicy(
      { ...params, cliToolAvailability: { native: ["WebSearch"], openClaw } },
      hookCap,
    ).toolsAllow;
    const withoutNativeTool = authority.finalizeSessionEventSourcePolicy(
      { ...params, cliToolAvailability: { native: [], openClaw } },
      hookCap,
    ).toolsAllow;

    for (const toolsAllow of [withNativeTool, withoutNativeTool]) {
      expect(toolsAllow).toEqual(
        expect.arrayContaining([
          "read",
          "write",
          "edit",
          "apply_patch",
          "exec",
          "process",
          "message",
          "session_status",
        ]),
      );
      expect(toolsAllow).not.toContain("web_fetch");
    }
  });

  it("carries the host-issued profile into question authority", async () => {
    const source = createTestOperatorAuthority({
      profileId: "creator-profile",
      scopes: ["operator.write"],
    });
    using authority = captureCliRunToolAuthority(
      {
        sessionId: "agent:main:question",
        sessionFile: "/workspace/session.jsonl",
        workspaceDir: "/workspace",
        provider: "fixture",
        prompt: "question",
        timeoutMs: 1_000,
        runId: "question-creator",
      },
      { agentId: "main", workspaceDir: "/workspace", cwd: "/workspace", agentDir: "/agent" },
    );
    const bound = await authority.bindQuestions(
      { provider: "fixture", model: "fixture" },
      () => source,
    );
    const question = bound.bindQuestionAnswerAuthority(() => {});
    expect(question.requesterProfileId).toBe("creator-profile");
    expect(() => question.assertActive()).not.toThrow();
  });

  it("allows the same Telegram topic owner to steer an active CLI requester-settle run", async () => {
    const sessionKey = "agent:main:telegram:group:-100123456:topic:42";
    const sessionId = "settle-topic-session";
    const config: OpenClawConfig = {
      channels: {
        telegram: {
          groups: {
            "-100123456": {
              tools: { allow: ["read", "exec"] },
              topics: {
                "42": {},
                "99": {},
              },
            },
          },
        },
      },
    };
    const requesterOrigin = captureRequesterOrigin({
      sessionKey,
      messageProvider: "telegram",
      agentAccountId: "default",
      chatType: "group",
      conversationId: "-100123456",
      messageThreadId: 42,
      groupId: "-100123456",
      senderId: "777001",
    });
    const commandContext = buildCommandAttemptToolContext({
      cfg: config,
      messageChannel: "telegram",
      opts: {
        message: "child settled",
        threadId: "42",
        requesterOrigin,
        senderIsOwner: true,
        inputProvenance: {
          kind: "inter_session",
          sourceSessionKey: "agent:main:subagent:child-1",
          sourceChannel: "internal",
          sourceTool: "subagent_settle",
        },
      },
      runContext: {
        messageChannel: "telegram",
        accountId: "default",
        groupId: "-100123456",
        chatId: "-100123456",
      },
      sessionEntry: {
        sessionId,
        updatedAt: 1,
        chatType: "group",
      },
      spawnedBy: undefined,
    });
    const operation = createReplyOperation({
      sessionKey,
      sessionId,
      resetTriggered: false,
      turnKind: "direct",
    });
    const workspace = {
      agentId: "main",
      workspaceDir: "/workspace",
      cwd: "/workspace",
      agentDir: "/agent",
    };
    const params: RunCliAgentParams = {
      ...commandContext,
      sessionId,
      sessionKey,
      sessionFile: "/workspace/session.jsonl",
      workspaceDir: workspace.workspaceDir,
      cwd: workspace.cwd,
      config,
      provider: "claude-cli",
      modelProvider: "claude-cli",
      model: "claude-sonnet-4-6",
      timeoutMs: 1_000,
      runId: "announce:requester-settle:main:topic:42:yield-1",
      prompt: "child settled",
      inputProvenance: {
        kind: "inter_session",
        sourceSessionKey: "agent:main:subagent:child-1",
        sourceChannel: "internal",
        sourceTool: "subagent_settle",
      },
      replyOperation: operation,
      sessionEntry: {
        sessionId,
        updatedAt: 1,
        chatType: "group",
      },
    };
    const delivery = prepareSteeringDelivery({ agentId: "main", assertCurrent() {} });
    try {
      using authority = captureCliRunToolAuthority(params, workspace);
      const { fingerprint } = await authority.bindQuestions(
        { provider: "claude-cli", model: "claude-sonnet-4-6" },
        () => undefined,
      );
      operation.attachBackend({
        kind: "embedded",
        runId: params.runId,
        toolAuthorityFingerprint: fingerprint,
        cancel() {},
        messageInjectionV2: {
          version: 2,
          isAvailable: () => true,
          queueMessage: async () => {},
          queueMessageAsync: async () => {},
        },
      });
      operation.setPhase("running");
      const target = captureReplyMessageInjectionTarget(operation);
      if (!target) {
        throw new Error("Expected active reply operation to be injectable");
      }
      const executionSelection = joinObservation.captureReplyMessageJoinObservation({
        run: {
          ...workspace,
          config,
          sessionFile: params.sessionFile,
        },
        sessionEntry: params.sessionEntry,
      }).executionSelection;

      const ownerOverlay = resolveInboundReplyToolAuthorityOverlay({
        ctx: {
          SessionKey: sessionKey,
          Provider: "telegram",
          Surface: "telegram",
          OriginatingChannel: "telegram",
          AccountId: "default",
          ChatType: "group",
          ChatId: "-100123456",
          MessageThreadId: 42,
          SenderId: "777001",
        },
        sessionEntry: params.sessionEntry,
        senderIsOwner: true,
        disableTools: false,
      });
      const {
        traceAuthorized: _t1,
        allowCollaborativeSteering: _c1,
        ...ownerCaller
      } = ownerOverlay;
      const sameOwnerJoin = await prepareReplyMessageContinuation({
        target,
        delivery,
        assertCurrent() {},
        input: {
          kind: "continuation",
          caller: {
            ...ownerCaller,
            senderIsOwner: ownerOverlay.senderIsOwner,
            disableTools: ownerOverlay.disableTools,
          },
          config,
          executionSelection,
          selectedRoute: { provider: "claude-cli", model: "claude-sonnet-4-6" },
          fallbackAvailability: { kind: "none_configured", source: "inherited" },
        },
      });
      expect(sameOwnerJoin.kind).toBe("prepared");
      if (sameOwnerJoin.kind === "prepared") {
        sameOwnerJoin.release();
      }

      // Security negative case 1: different sender in the same topic cannot steer.
      const otherOverlay = resolveInboundReplyToolAuthorityOverlay({
        ctx: {
          SessionKey: sessionKey,
          Provider: "telegram",
          Surface: "telegram",
          OriginatingChannel: "telegram",
          AccountId: "default",
          ChatType: "group",
          ChatId: "-100123456",
          MessageThreadId: 42,
          SenderId: "888002",
        },
        sessionEntry: params.sessionEntry,
        senderIsOwner: false,
        disableTools: false,
      });
      const {
        traceAuthorized: _t2,
        allowCollaborativeSteering: _c2,
        ...otherCaller
      } = otherOverlay;
      const otherSenderJoin = await prepareReplyMessageContinuation({
        target,
        delivery,
        assertCurrent() {},
        input: {
          kind: "continuation",
          caller: {
            ...otherCaller,
            senderIsOwner: otherOverlay.senderIsOwner,
            disableTools: otherOverlay.disableTools,
          },
          config,
          executionSelection,
          selectedRoute: { provider: "claude-cli", model: "claude-sonnet-4-6" },
          fallbackAvailability: { kind: "none_configured", source: "inherited" },
        },
      });
      expect(otherSenderJoin).toEqual({ kind: "unsupported" });

      // Security negative case 2: same owner from a different topic with narrower policy gets tool_authority_mismatch.
      const otherTopicOverlay = resolveInboundReplyToolAuthorityOverlay({
        ctx: {
          SessionKey: sessionKey,
          Provider: "telegram",
          Surface: "telegram",
          OriginatingChannel: "telegram",
          AccountId: "default",
          ChatType: "group",
          ChatId: "-100123456",
          MessageThreadId: 99,
          SenderId: "777001",
        },
        sessionEntry: params.sessionEntry,
        senderIsOwner: true,
        disableTools: false,
      });
      const {
        traceAuthorized: _t3,
        allowCollaborativeSteering: _c3,
        ...otherTopicCaller
      } = otherTopicOverlay;
      const otherTopicJoin = await prepareReplyMessageContinuation({
        target,
        delivery,
        assertCurrent() {},
        input: {
          kind: "continuation",
          caller: {
            ...otherTopicCaller,
            senderIsOwner: otherTopicOverlay.senderIsOwner,
            disableTools: otherTopicOverlay.disableTools,
          },
          config,
          executionSelection,
          selectedRoute: { provider: "claude-cli", model: "claude-sonnet-4-6" },
          fallbackAvailability: { kind: "none_configured", source: "inherited" },
        },
      });
      expect(otherTopicJoin).toMatchObject({
        kind: "deferred",
        reason: "tool_authority_mismatch",
      });

      // Auto-reply CLI dispatch state preserves messageThreadId so spawned subagents keep it in requesterOrigin.
      expect(
        buildReplyRunStateParams({
          sessionFile: params.sessionFile,
          workspaceDir: workspace.workspaceDir,
          conversationId: "-100123456",
          messageThreadId: 42,
        } as Parameters<typeof buildReplyRunStateParams>[0]).messageThreadId,
      ).toBe(42);
    } finally {
      delivery.release();
      operation.complete();
    }
  });

  it("preserves requesterOrigin messageThreadId for embedded requester-settle steering even without opts.threadId", async () => {
    const sessionKey = "agent:main:telegram:group:-100123456:topic:42";
    const sessionId = "settle-embedded-topic-session";
    const config: OpenClawConfig = {
      channels: {
        telegram: {
          groups: {
            "-100123456": {
              tools: { allow: ["read", "exec"] },
              topics: {
                "42": {},
                "99": {},
              },
            },
          },
        },
      },
    };
    const requesterOrigin = captureRequesterOrigin({
      sessionKey,
      messageProvider: "telegram",
      agentAccountId: "default",
      chatType: "group",
      conversationId: "-100123456",
      messageThreadId: 42,
      groupId: "-100123456",
      senderId: "777001",
    });
    const commandContext = buildCommandAttemptToolContext({
      cfg: config,
      messageChannel: "telegram",
      opts: {
        message: "child settled",
        requesterOrigin,
        senderIsOwner: true,
      },
      runContext: {
        messageChannel: "telegram",
        accountId: "default",
        groupId: "-100123456",
        chatId: "-100123456",
      },
      sessionEntry: {
        sessionId,
        updatedAt: 1,
        chatType: "group",
      },
      spawnedBy: undefined,
    });
    expect(commandContext.messageThreadId).toBe(42);
    const workspace = {
      agentId: "main",
      workspaceDir: "/workspace",
      cwd: "/workspace",
      agentDir: "/agent",
    };
    const sessionEntry: SessionEntry = { sessionId, updatedAt: 1, chatType: "group" };
    const observedJoin = joinObservation.captureReplyMessageJoinObservation({
      run: { ...workspace, config, sessionFile: "/workspace/session.jsonl" },
      sessionEntry,
    });
    const delivery = prepareSteeringDelivery({ agentId: "main", assertCurrent() {} });
    await withAdmittedEmbeddedRun(async ({ admittedRunContext }) => {
      const operation = createReplyOperation({
        sessionKey,
        sessionId,
        resetTriggered: false,
        turnKind: "direct",
      });
      try {
        await withPreparedEmbeddedRunToolAuthority(
          {
            admittedRunContext,
            replyOperation: operation,
            joinObservation: observedJoin,
          },
          {
            ...commandContext,
            sessionId,
            sessionKey,
            sessionFile: "/workspace/session.jsonl",
            agentId: workspace.agentId,
            workspaceDir: workspace.workspaceDir,
            cwd: workspace.cwd,
            config,
            provider: "anthropic",
            modelId: "claude-sonnet-4-6",
            runId: admittedRunContext.operationalRunInstance.runId,
            inputProvenance: {
              kind: "inter_session",
              sourceSessionKey: "agent:main:subagent:child-1",
              sourceChannel: "internal",
              sourceTool: "subagent_settle",
            },
          },
          undefined,
          async (prepared) => {
            operation.attachBackend({
              kind: "embedded",
              runId: prepared.runId,
              toolAuthorityFingerprint: prepared.toolAuthorityFingerprint,
              cancel() {},
              messageInjectionV2: {
                version: 2,
                isAvailable: () => true,
                queueMessage: async () => {},
                queueMessageAsync: async () => {},
              },
            });
            operation.setPhase("running");
            const target = captureReplyMessageInjectionTarget(operation);
            if (!target) {
              throw new Error("Expected embedded requester-settle operation to be injectable");
            }
            const ownerOverlay = resolveInboundReplyToolAuthorityOverlay({
              ctx: {
                SessionKey: sessionKey,
                Provider: "telegram",
                Surface: "telegram",
                OriginatingChannel: "telegram",
                AccountId: "default",
                ChatType: "group",
                ChatId: "-100123456",
                MessageThreadId: 42,
                SenderId: "777001",
              },
              sessionEntry,
              senderIsOwner: true,
              disableTools: false,
            });
            const {
              traceAuthorized: _t,
              allowCollaborativeSteering: _c,
              ...ownerCaller
            } = ownerOverlay;
            const joined = await prepareReplyMessageContinuation({
              target,
              delivery,
              assertCurrent() {},
              input: {
                kind: "continuation",
                caller: {
                  ...ownerCaller,
                  senderIsOwner: ownerOverlay.senderIsOwner,
                  disableTools: ownerOverlay.disableTools,
                },
                config,
                executionSelection: observedJoin.executionSelection,
                selectedRoute: { provider: "anthropic", model: "claude-sonnet-4-6" },
                fallbackAvailability: { kind: "none_configured", source: "inherited" },
              },
            });
            expect(joined.kind).toBe("prepared");
            if (joined.kind === "prepared") {
              joined.release();
            }
          },
        );
      } finally {
        delivery.release();
        operation.complete();
      }
    });
  });
});

describe("CLI steering join observation", () => {
  const config: OpenClawConfig = {};
  const workspace = {
    agentId: "main",
    workspaceDir: "/workspace",
    cwd: "/workspace",
    agentDir: "/agent",
  };
  const record = (sessionEntry: SessionEntry, source: "auto" | "user") => {
    const observe = vi.spyOn(joinObservation, "captureReplyMessageJoinObservation");
    using _ = captureCliRunToolAuthority(
      {
        sessionId: "agent:main:main",
        sessionFile: "/workspace/session.jsonl",
        workspaceDir: "/workspace",
        agentDir: "/agent",
        config,
        sessionEntry,
        authProfileId: "anthropic:manual",
        authProfileIdSource: source,
        provider: "claude-cli",
        prompt: "helper result",
        timeoutMs: 1_000,
        runId: "helper-result",
      },
      workspace,
    );
    return observe.mock.results[0]?.value.executionSelection;
  };
  const incoming = (
    sessionEntry: SessionEntry,
    run: { authProfileId?: string; authProfileIdSource: "auto" | "user"; cwd?: string },
  ) =>
    captureReplyExecutionSelection({
      run: {
        config,
        agentId: "main",
        agentDir: "/agent",
        sessionFile: "/workspace/session.jsonl",
        workspaceDir: "/workspace",
        cwd: undefined,
        authProfileId: "anthropic:manual",
        ...run,
      },
      sessionEntry,
    });

  it.each(["auto", "user"] as const)("matches the owner's message for a %s account", (source) => {
    const entry = {
      sessionId: "agent:main:main",
      updatedAt: 1,
      authProfileOverride: "anthropic:manual",
      authProfileOverrideSource: source,
    } satisfies SessionEntry;
    const active = record(entry, source);
    const same = incoming(entry, { authProfileIdSource: source });
    expect(isSameReplyExecutionSelection(active, same)).toBe(true);
  });

  it("still refuses a real change", () => {
    const entry = { sessionId: "agent:main:main", updatedAt: 1 } satisfies SessionEntry;
    const active = record(entry, "user");
    const pin = incoming(entry, { authProfileId: "anthropic:other", authProfileIdSource: "user" });
    expect(isSameReplyExecutionSelection(active, pin)).toBe(false);
    const cwd = incoming(entry, { authProfileIdSource: "user", cwd: "/elsewhere" });
    expect(isSameReplyExecutionSelection(active, cwd)).toBe(false);
    const model = incoming(
      {
        ...entry,
        providerOverride: "anthropic",
        modelOverride: "opus",
        modelOverrideSource: "user",
      },
      { authProfileIdSource: "user" },
    );
    expect(isSameReplyExecutionSelection(active, model)).toBe(false);
  });
});
