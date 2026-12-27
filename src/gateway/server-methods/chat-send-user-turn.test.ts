import fs from "node:fs/promises";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  GATEWAY_CLIENT_IDS,
  GATEWAY_CLIENT_MODES,
} from "../../../packages/gateway-protocol/src/client-info.js";
import { createSolidPngBuffer } from "../../../test/helpers/image-fixtures.js";
import { hydratePromptMediaMessages } from "../../agents/embedded-agent-runner/run/images.js";
import { normalizeCommandBody } from "../../auto-reply/commands-registry.js";
import { finalizeInboundContext } from "../../auto-reply/reply/inbound-context.js";
import { buildInboundUserContext } from "../../auto-reply/reply/inbound-meta.js";
import { resolveSessionResetCommand } from "../../auto-reply/reply/session-reset-command.js";
import { getRequesterProfile } from "../../auto-reply/requester-profile.js";
import type { MsgContext } from "../../auto-reply/templating.js";
import { resolveStateDir } from "../../config/paths.js";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import { resolveSessionStorePathCore } from "../../config/sessions/paths.js";
import {
  listSessionParticipantsReadOnly,
  upsertSessionEntryCore,
} from "../../config/sessions/session-accessor.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { recordAcceptedSessionParticipantInput } from "../../sessions/session-participant-input-recording.js";
import {
  isSessionPersonalBootstrapTurn,
  prepareChannelParticipantObservation,
  readSessionInputProfileId,
} from "../../sessions/session-participant-input.js";
import { waitForSessionParticipantRecording } from "../../sessions/session-participant-recording.js";
import { buildPersistedUserTurnMessage } from "../../sessions/user-turn-transcript.js";
import { setUserPreferences } from "../../state/user-preferences.test-support.js";
import { prepareUserProfileCatalog } from "../../state/user-profile-list.js";
import { ensureCanonicalEnterpriseGitHubProfile } from "../../state/user-profile-writes.js";
import { syncGitHubIdentity } from "../../state/user-profile-writes.worker.js";
import { ensureGatewayOwnerProfile, ensureProfileForEmail } from "../../state/user-profiles.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import * as chatAttachments from "../chat-attachments.js";
import { queuedChatInputAdmission } from "../queued-chat-input-admission.js";
import { handleGatewayRequest } from "../server-methods.js";
import { createContext } from "../server-plugin-in-process-dispatch.test-support.js";
import { createSyntheticPluginRuntimeClient } from "../server-plugin-runtime-client.js";
import { createGatewayRequestContext } from "../server-request-context.js";
import { makeContextParams } from "../server-request-context.test-support.js";
import { prepareSessionPrincipalRunAuthority } from "../session-sharing-authorization-async.js";
import { prepareTurn } from "./chat-send-user-turn-family.test-support.js";
import { applyChatSendManagedMedia } from "./chat-send-user-turn.js";
import { createClientInfo, createAttachments } from "./chat-send-user-turn.test-support.js";

function uiClientInfo(mode: typeof GATEWAY_CLIENT_MODES.UI | typeof GATEWAY_CLIENT_MODES.WEBCHAT) {
  return createClientInfo({ id: GATEWAY_CLIENT_IDS.CONTROL_UI, mode });
}

function imageRef(
  id: string,
  mediaPath: string,
  overrides: Partial<ReturnType<typeof createAttachments>["offloadedRefs"][number]> = {},
): ReturnType<typeof createAttachments>["offloadedRefs"][number] {
  return {
    id,
    path: mediaPath,
    mediaRef: `media://inbound/${id}`,
    kind: "image",
    mimeType: "image/png",
    label: "image.png",
    sizeBytes: 10,
    sourceIndex: 0,
    ...overrides,
  };
}

function clientProfile(profileId: string, displayName: string | null, updatedAt = 1) {
  return { profileId, displayName, hasAvatar: false, updatedAt };
}

function requesterProfile(text: string) {
  const json = text.match(/```json\n([\s\S]*?)\n```/u)?.[1];
  return json
    ? (JSON.parse(json) as { requester_profile?: { id: string; display_name: string } })
        .requester_profile
    : undefined;
}

describe("prepareChatSendUserTurn", () => {
  it.each(["/new", "/stop", "/btw hello", "/model other/model", "/queue collect"])(
    "keeps participating %s input literal and removes the requesting approval device",
    (text) => {
      const prepared = prepareTurn({
        inputText: text,
        request: {
          inboundMessage: text,
          participating: true,
        },
        attachments: { parsedMessage: text },
        client: {
          connect: {
            minProtocol: 1,
            maxProtocol: 1,
            client: createClientInfo(),
            device: {
              id: "guest-device",
              publicKey: "key",
              signature: "sig",
              signedAt: 1,
              nonce: "n",
            },
            scopes: ["operator.write"],
          },
        },
      });
      const ctx = finalizeInboundContext(prepared.ctx);
      expect(ctx.agentText).toBe(text);
      expect(ctx.CommandInterpretationSuppressed).toBe(true);
      expect(ctx.CommandAuthorized).toBe(false);
      expect(ctx.CommandTurn).toMatchObject({ kind: "normal", authorized: false });
      expect(ctx).not.toHaveProperty("ApprovalReviewerDeviceId");
      expect(prepared.isInternalTextSlashCommandTurn).toBe(false);
    },
  );
  it.each([
    { id: GATEWAY_CLIENT_IDS.CONTROL_UI, mode: GATEWAY_CLIENT_MODES.UI },
    { id: GATEWAY_CLIENT_IDS.WEBCHAT_UI, mode: GATEWAY_CLIENT_MODES.WEBCHAT },
    { id: GATEWAY_CLIENT_IDS.MACOS_APP, mode: GATEWAY_CLIENT_MODES.UI },
    { id: GATEWAY_CLIENT_IDS.IOS_APP, mode: GATEWAY_CLIENT_MODES.UI },
    { id: GATEWAY_CLIENT_IDS.ANDROID_APP, mode: GATEWAY_CLIENT_MODES.UI },
  ])("preserves slash prose and leading commands from $id", ({ id, mode }) => {
    const prose = "Send /model to choose another model.\n/status is another example.";
    const command = " \t/model openai/gpt-4o-mini";
    for (const { text, kind, source, authorized } of [
      { text: prose, kind: "normal", source: "message", authorized: false },
      { text: command, kind: "text-slash", source: "text", authorized: true },
    ]) {
      const prepared = prepareTurn({
        inputText: text,
        request: { inboundMessage: text, clientInfo: createClientInfo({ id, mode }) },
        attachments: { parsedMessage: text },
      });
      const ctx = finalizeInboundContext(prepared.ctx);
      expect(ctx.commandText).toBe(text);
      expect(ctx.agentText).toBe(text);
      expect(ctx.CommandTurn).toMatchObject({
        kind,
        source,
        authorized,
        body: authorized ? "/model openai/gpt-4o-mini" : prose,
      });
      expect(prepared.isInternalTextSlashCommandTurn).toBe(authorized);
    }
  });

  it.each([false, true])(
    "captures client language without inheriting a synthetic client's locale: synthetic=%s",
    async (synthetic) => {
      const prepared = prepareTurn({
        session: { cfg: { messages: { locale: "en" } } },
        client: {
          internal: synthetic ? { syntheticClient: true } : undefined,
          connect: { minProtocol: 1, maxProtocol: 1, client: createClientInfo(), locale: "de-DE" },
        },
      });
      const input = await prepared.readInput();
      expect(input.messageLocale).toBe(synthetic ? "en" : "de");
      expect(prepared.ctx.MessageLocale).toBe(input.messageLocale);
    },
  );
  it.each([
    { profileId: "profile-ada", synthetic: false, verified: true },
    { profileId: "profile-ada", synthetic: true, verified: true },
    { profileId: "profile-ada", synthetic: false, verified: false },
  ])("projects only the verified requester: %j", ({ profileId, synthetic, verified }) => {
    const prepared = prepareTurn({
      inputText: "/status",
      request: {
        inboundMessage: "/status",
        clientInfo: uiClientInfo(GATEWAY_CLIENT_MODES.UI),
      },
      attachments: { parsedMessage: "/status" },
      client: {
        authenticatedUserId: verified ? "ada@example.test" : undefined,
        authenticatedUserProfile: clientProfile(profileId, "Ada"),
        internal: synthetic ? { syntheticClient: true } : undefined,
        connect: {
          minProtocol: 1,
          maxProtocol: 1,
          client: createClientInfo({ id: GATEWAY_CLIENT_IDS.CONTROL_UI }),
          scopes: ["operator.write"],
        },
      },
    });
    const ctx = finalizeInboundContext({ ...prepared.ctx });
    const prompt = buildInboundUserContext(ctx).text;
    if (verified && !synthetic) {
      expect(requesterProfile(prompt)).toEqual({ id: profileId, display_name: "Ada" });
    } else {
      expect(prompt).not.toContain("requester_profile");
    }
    expect(prepared.ctx).not.toHaveProperty("SenderId");
  });

  it.each([
    { name: "typed in the Control UI", request: {}, typed: true },
    {
      name: "typed in the Android app",
      request: {
        clientInfo: createClientInfo({
          id: GATEWAY_CLIENT_IDS.ANDROID_APP,
          mode: GATEWAY_CLIENT_MODES.UI,
        }),
      },
      typed: true,
    },
    { name: "spoken in Talk", request: { p: { useTalkSettings: true } }, typed: false },
    { name: "sent by a widget", request: { p: { widgetPrompt: true } }, typed: false },
    {
      name: "from a live Talk consult",
      request: {
        systemInputProvenance: { kind: "internal_system", sourceTool: "openclaw_agent_consult" },
      },
      typed: false,
    },
    { name: "sent by the CLI", request: { clientInfo: createClientInfo() }, typed: false },
  ] as const)(
    "marks a message $name as typed in a chat window only when it was",
    ({ request, typed }) => {
      const prepared = prepareTurn({
        request: {
          clientInfo: createClientInfo({
            id: GATEWAY_CLIENT_IDS.CONTROL_UI,
            mode: GATEWAY_CLIENT_MODES.UI,
          }),
          ...request,
        },
      });
      expect(prepared.ctx.TypedInChatWindow).toBe(typed ? true : undefined);
    },
  );

  it("doesn't mark a recording sent from the composer as typed", () => {
    const prepared = prepareTurn({
      request: {
        clientInfo: createClientInfo({
          id: GATEWAY_CLIENT_IDS.CONTROL_UI,
          mode: GATEWAY_CLIENT_MODES.UI,
        }),
      },
      attachments: { recordingRevision: "recording-1" },
    });
    expect(prepared.ctx.TypedInChatWindow).toBeUndefined();
  });

  it("includes only the live guest requester’s verified GitHub identity in turn context", () =>
    withOpenClawTestState({ scenario: "minimal" }, async () => {
      const email = "guest-private@example.test";
      const profile = ensureProfileForEmail(email);
      syncGitHubIdentity({
        identity: { accountId: 202, login: "other-person" },
        authenticationAlias: { kind: "email", email: "other-private@example.test" },
      });
      using _ = { [Symbol.dispose]: (await prepareUserProfileCatalog()).release };
      const client = {
        authenticatedUserId: email,
        authenticatedUserProfile: clientProfile(profile.id, "Guest"),
        connect: {
          minProtocol: 1,
          maxProtocol: 1,
          client: uiClientInfo(GATEWAY_CLIENT_MODES.UI),
          scopes: ["operator.sessions.write"],
        },
        invalidated: false,
      };
      const { ctx } = prepareTurn({ client, request: { clientInfo: client.connect.client } });
      const render = () => buildInboundUserContext(finalizeInboundContext({ ...ctx })).text;
      expect(requesterProfile(render())).not.toHaveProperty("github");
      syncGitHubIdentity({
        identity: { accountId: 101, login: "verified-guest" },
        authenticationAlias: { kind: "email", email },
      });
      expect(requesterProfile(render())).toEqual({
        id: profile.id,
        display_name: "Guest",
        github: { login: "verified-guest", profile_url: "https://github.com/verified-guest" },
      });
      expect(render()).not.toMatch(/private@example|other-person|avatar|accountId|scopes/);
      const respond = vi.fn();
      await handleGatewayRequest({
        req: { type: "req", id: "directory", method: "users.list", params: {} },
        client,
        context: createContext(),
        respond,
        isWebchatConnect: () => true,
      });
      expect(respond).toHaveBeenCalledWith(
        false,
        undefined,
        expect.objectContaining({ code: "FORBIDDEN" }),
      );
      syncGitHubIdentity({
        identity: { accountId: 101, login: "renamed-guest" },
        authenticationAlias: { kind: "email", email },
      });
      expect(requesterProfile(render())).toMatchObject({
        github: { login: "renamed-guest", profile_url: "https://github.com/renamed-guest" },
      });
      client.invalidated = true;
      expect(render()).not.toContain("requester_profile");
      const serializedContext = JSON.stringify(ctx);
      expect(
        buildInboundUserContext(
          finalizeInboundContext({
            ...JSON.parse(serializedContext),
            SenderId: profile.id,
            SenderUsername: "verified-guest",
          }),
        ).text,
      ).not.toContain("requester_profile");
    }));

  it("preserves the verified Enterprise host without exposing its commit address", () =>
    withOpenClawTestState({ scenario: "minimal" }, async () => {
      const principal = "github:code.example.test:101";
      const profile = await ensureCanonicalEnterpriseGitHubProfile(
        principal,
        "Guest",
        {},
        {
          login: "enterprise-guest",
          email: "private-commit@example.test",
        },
      );
      using _ = { [Symbol.dispose]: (await prepareUserProfileCatalog()).release };
      const clientInfo = uiClientInfo(GATEWAY_CLIENT_MODES.UI);
      const { ctx } = prepareTurn({
        request: { clientInfo },
        client: {
          authenticatedUserId: principal,
          authenticatedUserProfile: clientProfile(profile.id, "Guest"),
          connect: {
            minProtocol: 1,
            maxProtocol: 1,
            client: clientInfo,
            scopes: ["operator.sessions.write"],
          },
        },
      });
      const rendered = buildInboundUserContext(finalizeInboundContext(ctx)).text;
      expect(requesterProfile(rendered)).toEqual({
        id: profile.id,
        display_name: "Guest",
        github: {
          login: "enterprise-guest",
          profile_url: "https://code.example.test/enterprise-guest",
          host: "code.example.test",
        },
      });
      expect(rendered).not.toContain("private-commit");
    }));

  it("binds queued input to its principal and preserves language after a preference change", () =>
    withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      const cfg = { messages: { locale: "en" as const } };
      setRuntimeConfigSnapshot(cfg);
      const profile = ensureGatewayOwnerProfile("Queued Ada");
      const savedMessage = buildPersistedUserTurnMessage({
        text: "hello",
        timestamp: 1,
        messageLocale: "de",
      });
      expect(
        setUserPreferences(profile.id, { "messages.locale": "en" }, { env: state.env }),
      ).toMatchObject({ ok: true });
      const target = {
        agentId: "main",
        sessionKey: "agent:main:queued-requester",
        sessionId: "queued-requester-session",
        storePath: resolveSessionStorePathCore(undefined, { agentId: "main" }),
      };
      await upsertSessionEntryCore(target, {
        sessionId: target.sessionId,
        updatedAt: 1,
        createdActor: { type: "human", source: "profile", id: profile.id },
      });
      const context = createGatewayRequestContext(makeContextParams());
      context.getRuntimeConfig = () => cfg;
      const admitted = await prepareSessionPrincipalRunAuthority({
        ...target,
        profileId: profile.id,
        context,
      });
      try {
        const client = createSyntheticPluginRuntimeClient({
          operatorRoleActor: { kind: "operator", profileId: profile.id },
          operatorRunAuthority: admitted.authority,
          scopes: [...admitted.authority.scopes],
        });
        const prepared = queuedChatInputAdmission.run(
          {
            target: {
              ...target,
              inputId: "queued-requester-input",
              runId: "run-1",
              message: savedMessage,
              requestHash: "request:queued-requester",
            },
            requestFingerprint: "queued-requester",
            requesterProfile: {
              id: profile.id,
              displayName: profile.displayName,
              isCurrent: () => true,
            },
          },
          () => {
            const wrongRun = prepareTurn({ client, session: { ...target, clientRunId: "other" } });
            expect(getRequesterProfile(wrongRun.ctx)).toBeUndefined();
            expect(readSessionInputProfileId(wrongRun.ctx)).toBeUndefined();
            return prepareTurn({ client, session: target });
          },
        );
        const replayedInput = await prepared.readInput();
        expect(replayedInput.messageLocale).toBe("de");
        expect(prepared.ctx.MessageLocale).toBe("de");
        const ctx = finalizeInboundContext({ ...prepared.ctx });
        expect(requesterProfile(buildInboundUserContext(ctx).text)).toEqual({
          id: profile.id,
          display_name: "Queued Ada",
        });
        expect(readSessionInputProfileId(ctx)).toBe(profile.id);
      } finally {
        admitted.release();
      }
    }));

  it.each(["profile", "synthetic", "profileless", "profileless-ui", "system"] as const)(
    "records only accepted authenticated external input after retargeting: %s",
    async (kind) => {
      await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
        setRuntimeConfigSnapshot({});
        const profile = ensureProfileForEmail("accepted@example.test", { env: state.env });
        const creator = ensureProfileForEmail("session-creator@example.test", { env: state.env });
        const clientInfo = createClientInfo(
          kind === "profileless-ui"
            ? { id: GATEWAY_CLIENT_IDS.CONTROL_UI, mode: GATEWAY_CLIENT_MODES.WEBCHAT }
            : {},
        );
        const prepared = prepareTurn({
          request: {
            clientInfo,
            systemInputProvenance:
              kind === "system" ? { kind: "internal_system", sourceTool: "fixture" } : undefined,
          },
          session: { agentId: "main", clientRunId: "accepted", sessionKey: "agent:main:original" },
          client: {
            ...(!kind.startsWith("profileless")
              ? {
                  authenticatedUserProfile: clientProfile(
                    profile.id,
                    profile.displayName,
                    profile.updatedAt,
                  ),
                }
              : {}),
            internal: kind === "synthetic" ? { syntheticClient: true } : undefined,
            connect: {
              minProtocol: 1,
              maxProtocol: 1,
              client: clientInfo,
              scopes: ["operator.write"],
            },
          },
          logGateway: createSubsystemLogger("test/participant"),
        });
        const scope = { agentId: "main", env: state.env, sessionKey: "agent:main:retargeted" };
        await upsertSessionEntryCore(scope, {
          sessionId: "retargeted",
          updatedAt: 2,
          createdActor: { type: "human", source: "profile", id: creator.id },
        });
        const target = {
          agentId: "main",
          sessionKey: scope.sessionKey,
          storePath: state.statePath("agents", "main", "agent", "openclaw-agent.sqlite"),
        };
        prepared.ctx.SenderId = profile.id;
        prepared.ctx.SenderName = profile.id;
        expect(isSessionPersonalBootstrapTurn({ ...prepared.ctx })).toBe(
          kind === "profile" || kind === "profileless" || kind === "system",
        );
        prepareChannelParticipantObservation(prepared.ctx);
        recordAcceptedSessionParticipantInput({ ...prepared.ctx }, target);
        recordAcceptedSessionParticipantInput(prepared.ctx, target);
        await waitForSessionParticipantRecording(target);
        const identity =
          kind === "profile"
            ? { type: "profile", id: profile.id }
            : {
                type: "observation",
                pluginId: null,
                accountId: null,
                senderKind: "unknown",
                id: clientInfo.id,
              };
        expect(listSessionParticipantsReadOnly(scope).get(scope.sessionKey)).toEqual(
          kind === "profile" || kind === "profileless"
            ? [{ identity, contributionCount: 1, firstPromptedAt: 1, lastPromptedAt: 1 }]
            : undefined,
        );
        expect(
          listSessionParticipantsReadOnly({ ...scope, sessionKey: "agent:main:original" }).size,
        ).toBe(0);
      });
    },
  );

  it.each([false, true])(
    "preserves sandbox policy for attributed chat (system actor: %s)",
    async (systemActor) => {
      await withOpenClawTestState({ scenario: "minimal" }, async () => {
        setRuntimeConfigSnapshot({});
        const profile = systemActor
          ? ensureGatewayOwnerProfile("Gateway Owner")
          : ensureProfileForEmail("chat-sandbox-creator@example.com");
        using _ = { [Symbol.dispose]: (await prepareUserProfileCatalog()).release };
        const prepared = prepareTurn({
          session: {
            sessionKey: "agent:main:dashboard:guest-chat",
            cfg: {
              gateway: {
                roles: {
                  default: "guest",
                  definitions: {
                    guest: {
                      sessions: { others: "view" },
                      agents: "*",
                      scopes: ["operator.write"],
                      sandbox: "required",
                    },
                  },
                },
              },
            },
          },
          client: {
            ...(systemActor ? { internal: { operatorRoleActor: { kind: "system" } } } : {}),
            authenticatedUserProfile: clientProfile(
              profile.id,
              profile.displayName,
              profile.updatedAt,
            ),
            connect: { scopes: ["operator.write"] },
          } as never,
        });

        await prepared.prepareSessionCreation();
        expect(prepared.ctx.SessionCreation).toEqual({
          via: "operator",
          actor: { type: "human", source: "profile", id: profile.id },
          ...(systemActor ? {} : { sandbox: "required" }),
          skillLibrarySelections: [],
        });
      });
    },
  );

  it.each([
    { name: "status", inboundMessage: "/status", suppressed: false },
    {
      name: "multiline skill",
      inboundMessage: "/skill weather\n  first\n  second",
      suppressed: false,
    },
    { name: "reset", inboundMessage: "/reset\ninspect this", suppressed: false },
    { name: "suppressed status", inboundMessage: "/status", suppressed: true },
  ])(
    "separates $name command input from attachment text while preserving turn facts",
    async ({ inboundMessage, suppressed }) => {
      const parsedMessage = `${inboundMessage}\n[media attached: media://inbound/voice.mp3]`;
      const prepared = prepareTurn({
        inputText: inboundMessage,
        request: {
          inboundMessage,
          suppressCommandInterpretation: suppressed,
          systemInputProvenance: { kind: "internal_system", sourceTool: "test" },
          systemProvenanceReceipt: "[System receipt]",
        },
        attachments: { parsedMessage },
      });

      expect(prepared.ctx).toMatchObject({
        Body: `[System receipt]\n\n${parsedMessage}`,
        BodyForAgent: `[System receipt]\n\n${parsedMessage}`,
        BodyForCommands: inboundMessage,
        CommandBody: inboundMessage,
        RawBody: parsedMessage,
        CommandAuthorized: !suppressed,
        CommandTurn: {
          kind: suppressed ? "normal" : "text-slash",
          source: suppressed ? "message" : "text",
          authorized: !suppressed,
          body: inboundMessage,
        },
        InputProvenance: { kind: "internal_system", sourceTool: "test" },
      });
      expect(prepared.isInternalTextSlashCommandTurn).toBe(!suppressed);
      expect(prepared.ctx.CommandSource).toBe(suppressed ? undefined : "text");
      expect(prepared.ctx.CommandInterpretationSuppressed).toBe(suppressed ? true : undefined);
      const ctx = finalizeInboundContext(prepared.ctx);
      if (inboundMessage.startsWith("/skill")) {
        expect(normalizeCommandBody(ctx.commandText)).toBe("/skill weather\nfirst\n  second");
      }
      if (inboundMessage.startsWith("/reset")) {
        expect(
          resolveSessionResetCommand({
            commandText: ctx.commandText,
            rawText: ctx.rawText,
            resetTriggers: ["/reset"],
            ctx,
            cfg: {},
            agentId: "main",
            isGroup: false,
            resetAuthorized: true,
          }).payload,
        ).toBe("inspect this\n[media attached: media://inbound/voice.mp3]");
      }
      expect(prepared.queuedFollowupOwnerKey).toBeUndefined();
      expect(prepared.replyOptionImages).toBeUndefined();
      await expect(prepared.pluginBoundMediaPromise).resolves.toEqual([]);
      await expect(prepared.readInput()).resolves.toEqual({
        ...prepared.baseInput,
        messageLocale: "en",
      });
    },
  );

  it("carries pre-staged media and device ownership without UI sender decoration", async () => {
    const prepared = prepareTurn({
      request: {
        clientInfo: uiClientInfo(GATEWAY_CLIENT_MODES.UI),
        suppressCommandInterpretation: true,
      },
      attachments: {
        mediaPathOffloads: [
          {
            path: "uploads/report.pdf",
            contentType: "application/pdf",
            workspaceDir: "/workspace",
          },
        ],
      },
      client: {
        connId: "conn-1",
        authenticatedUserProfile: clientProfile("profile-ada", "Ada"),
        connect: {
          client: createClientInfo({ id: GATEWAY_CLIENT_IDS.CONTROL_UI }),
          device: { id: "device-1" },
          scopes: ["operator.admin"],
          caps: ["tool-events"],
        },
      } as never,
    });

    expect(prepared.ctx).toMatchObject({
      CommandAuthorized: false,
      CommandInterpretationSuppressed: true,
      CommandTurn: {
        kind: "normal",
        source: "message",
        authorized: false,
        body: "hello",
      },
      ApprovalReviewerDeviceId: "device-1",
      media: [
        {
          path: "uploads/report.pdf",
          contentType: "application/pdf",
          workspaceDir: "/workspace",
        },
      ],
      GatewayClientScopes: ["operator.admin"],
      GatewayClientCaps: ["tool-events"],
      GatewayUiCommandTarget: { connId: "conn-1", profileId: "profile-ada" },
      SessionCreation: {
        via: "operator",
        actor: { type: "human", id: "profile-ada" },
      },
    });
    expect(prepared.ctx).not.toHaveProperty("SenderId");
    expect(prepared.queuedFollowupOwnerKey).toBe("device:device-1");
    await expect(prepared.readInput()).resolves.toEqual({
      ...prepared.baseInput,
      messageLocale: "en",
    });
  });

  it("preserves source receipts and image hints when approval changes the user text", async () => {
    const mediaRef = "media://inbound/image-1.png";
    const receipt = "[Source Receipt]\nbridge=fixture\n[/Source Receipt]";
    const prepared = prepareTurn({
      inputText: "inspect",
      request: {
        inboundMessage: "inspect",
        systemProvenanceReceipt: receipt,
      },
      attachments: {
        imageOrder: ["offloaded"],
        offloadedRefs: [imageRef("image-1.png", "/media/inbound/image-1.png")],
        parsedMessage: `inspect\n[media attached: ${mediaRef}]`,
      },
    });

    expect(prepared.ctx.Body).toBe(`${receipt}\n\ninspect\n[media attached: ${mediaRef}]`);
    prepared.applyApprovedText("Approved inspect");
    expect(prepared.ctx).toMatchObject({
      Body: `${receipt}\n\nApproved inspect\n[media attached: ${mediaRef}]`,
      BodyForAgent: `${receipt}\n\nApproved inspect\n[media attached: ${mediaRef}]`,
      RawBody: `Approved inspect\n[media attached: ${mediaRef}]`,
      BodyForCommands: "Approved inspect",
      CommandBody: "Approved inspect",
    });
    expect(prepared.replyOptionMedia).toEqual([
      {
        path: "/media/inbound/image-1.png",
        url: mediaRef,
        contentType: "image/png",
      },
    ]);
    await expect(prepared.readInput()).resolves.toMatchObject({
      mediaImageLayout: { slots: [{ kind: "offloaded", factIndex: 0 }] },
    });
  });

  it("persists video then image as claim-only facts with the image at fact index one", async () => {
    const prepared = prepareTurn({
      attachments: {
        imageOrder: ["offloaded"],
        offloadedRefs: [
          {
            mediaRef: "https://signed.example/video",
            id: "video.mp4",
            path: "/private/media/video.mp4",
            sourceIndex: 0,
            kind: "video",
            mimeType: "video/mp4",
            label: "video.mp4",
            sizeBytes: 20,
          },
          imageRef("image.png", "/private/media/image.png", {
            mediaRef: "file:///private/image.png",
            sourceIndex: 1,
          }),
        ],
      },
    });

    const input = await prepared.readInput();
    expect(input.media?.map((fact) => fact.kind)).toEqual(["video", "image"]);
    expect(input.mediaImageLayout).toEqual({
      slots: [{ kind: "offloaded", factIndex: 1 }],
    });
    const serialized = JSON.stringify(buildPersistedUserTurnMessage(input));
    expect(serialized).toContain("media://inbound/video.mp4");
    expect(serialized).toContain("media://inbound/image.png");
    for (const privateValue of [
      "/private/media",
      "signed.example",
      "file://",
      "workspaceDir",
      '"data"',
      "base64",
    ]) {
      expect(serialized).not.toContain(privateValue);
    }
  });

  it.each(["inline", "offloaded", "prestaged"] as const)(
    "stages ordinary WebChat %s images exactly once",
    async (kind) => {
      const inline = kind === "inline";
      const prestaged = kind === "prestaged";
      const id = inline ? "photo.png" : prestaged ? "1.png" : "photo---abc.png";
      const persistedPath = prestaged ? "/tmp/1.png" : `/state/media/inbound/${id}`;
      const mediaRef = `media://inbound/${id}`;
      const fileName = inline ? "photo café 雪 🦞.png" : prestaged ? "attachment-1" : "photo.png";
      const sizeBytes = kind === "offloaded" ? 2_100_000 : 10;
      const staged = {
        path: persistedPath,
        contentType: "image/png",
        fileName,
        workspaceDir: "/tmp",
      };
      const persist = prestaged
        ? undefined
        : vi.spyOn(chatAttachments, "persistInboundImagesForTranscript").mockResolvedValueOnce({
            entries: [
              {
                id,
                path: persistedPath,
                sourceIndex: 0,
                imageKind: inline ? "inline" : "offloaded",
                fact: {
                  url: mediaRef,
                  contentType: "image/png",
                  fileName,
                  kind: "image",
                  sizeBytes,
                },
              },
            ],
            omission: "none",
          });
      try {
        const prepared = prepareTurn({
          request: {
            inboundMessage: "inspect",
            clientInfo: uiClientInfo(GATEWAY_CLIENT_MODES.WEBCHAT),
          },
          attachments: {
            imageOrder: [inline ? "inline" : "offloaded"],
            ...(inline
              ? {
                  parsedImages: [{ type: "image", data: "aGVsbG8=", mimeType: "image/png" }],
                }
              : { offloadedRefs: [imageRef(id, persistedPath, { label: fileName, sizeBytes })] }),
            ...(prestaged ? { mediaPathOffloads: [staged] } : {}),
            ...(kind === "offloaded"
              ? { parsedMessage: `inspect\n[media attached: ${mediaRef}]` }
              : {}),
          },
        });
        const managedMedia = await prepared.pluginBoundMediaPromise;
        if (prestaged) {
          expect(managedMedia).toEqual([]);
          expect(prepared.ctx.media).toEqual([
            {
              path: "/tmp/1.png",
              contentType: "image/png",
              fileName: "attachment-1",
              workspaceDir: "/tmp",
            },
          ]);
          return;
        }
        const expectedMedia = [
          {
            path: persistedPath,
            contentType: "image/png",
            fileName,
            hydrationSuppressed: true,
          },
        ];
        expect(managedMedia).toEqual(expectedMedia);
        if (!inline) {
          expect(prepared.replyOptionImages).toBeUndefined();
          expect(prepared.replyOptionMedia).toEqual([
            { path: persistedPath, url: mediaRef, contentType: "image/png" },
          ]);
        }
        const priorMedia = inline
          ? [{ path: "uploads/report.pdf", workspaceDir: "/workspace" }]
          : [];
        const ctx: MsgContext = inline ? { media: priorMedia } : {};
        applyChatSendManagedMedia(ctx, managedMedia, prepared.managedMediaApplyMode);
        if (inline) {
          applyChatSendManagedMedia(ctx, managedMedia, prepared.managedMediaApplyMode);
        }
        expect(ctx.media).toEqual([
          ...(inline ? [{ path: "uploads/report.pdf", workspaceDir: "/workspace" }] : []),
          ...expectedMedia,
        ]);
      } finally {
        persist?.mockRestore();
      }
    },
  );

  it("hydrates a staged image claim-check alias as structured ownership", async () => {
    const id = `gateway-image-${Date.now()}-${Math.random().toString(36).slice(2)}.png`;
    const imagePath = path.join(resolveStateDir(), "media", "inbound", id);
    const mediaRef = `media://inbound/${id}`;
    const unownedRef = "media://inbound/unowned.png";
    const text = `inspect\n[media attached: ${mediaRef}]\n[media attached: ${unownedRef}]`;
    await fs.mkdir(path.dirname(imagePath), { recursive: true });
    await fs.writeFile(imagePath, createSolidPngBuffer(2, 2, { r: 10, g: 20, b: 30 }));

    try {
      const prepared = prepareTurn({
        request: { inboundMessage: "inspect" },
        attachments: {
          imageOrder: ["offloaded"],
          offloadedRefs: [imageRef(id, imagePath)],
          parsedMessage: text,
        },
      });

      const input = await prepared.readInput();
      const expectedMedia = [
        {
          url: mediaRef,
          contentType: "image/png",
          kind: "image",
          fileName: "image.png",
          sizeBytes: 10,
        },
      ];
      expect(input.media).toEqual(expectedMedia);
      expect(input.media?.[0]).not.toHaveProperty("hydrationSuppressed");
      const persisted = buildPersistedUserTurnMessage({ ...input, text });
      expect(persisted).toHaveProperty("__openclaw.media", expectedMedia);

      const hydrated = await hydratePromptMediaMessages([persisted], {
        workspaceDir: path.dirname(imagePath),
        model: { input: ["text", "image"] },
        workspaceOnly: true,
      });
      expect(hydrated[0]).toHaveProperty("content", [
        { type: "text", text },
        expect.objectContaining({ type: "image", mimeType: "image/png" }),
      ]);
    } finally {
      await fs.rm(imagePath, { force: true });
    }
  });
});
