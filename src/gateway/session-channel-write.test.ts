import { expect, it } from "vitest";
import type { SessionEntry } from "../config/sessions/types.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { authorizeOperatorScopesForMethod, requiresSessionParticipation } from "./method-scopes.js";
import type { GatewayRequestContext } from "./server-methods/types.js";
import { createSessionParticipationAuthorization } from "./session-participation-authorization.js";
import {
  authorizeIncognitoSessionTarget,
  authorizeSessionAgentRun,
  authorizeSessionMutationTargetPolicy,
  hiddenSessionNotFound,
} from "./session-sharing-policy.js";
import { prepareProjectedSessionSharing } from "./session-sharing-read.js";
import { roleClient, rolePolicyConfig, sharingPolicyTarget } from "./session-sharing.test-utils.js";

const sessionKey = "agent:main:telegram:group:-100123450001:topic:7641";
const creatorId = "telegram-group-creator";

function groupTarget(access?: SessionEntry["access"]): ReturnType<typeof sharingPolicyTarget> {
  const target = sharingPolicyTarget({ type: "human", id: creatorId });
  target.canonicalKey = sessionKey;
  target.storeKey = sessionKey;
  target.storeKeys = [sessionKey];
  target.entry = {
    sessionId: "telegram-group-session",
    updatedAt: 1,
    createdVia: "channel",
    ...(access ? { access } : {}),
    delivery: {
      kind: "external",
      route: {
        channel: "telegram",
        accountId: "default",
        target: { to: "telegram:-100123450001:topic:7641" },
        thread: { id: "7641" },
      },
      context: {},
      origin: {
        provider: "telegram",
        chatType: "group",
        nativeChannelId: "-100123450001:topic:7641",
      },
    },
  };
  return target;
}

function authorize(params: {
  method: "chat.send" | "sessions.send";
  channelMember: boolean;
  legacy?: boolean;
  scopes?: string[];
  access?: SessionEntry["access"];
  visibility?: SessionEntry["visibility"];
  incognito?: boolean;
  requireOwner?: boolean;
  role?: "none" | "write";
  creator?: boolean;
}) {
  const cfg = rolePolicyConfig();
  const client = roleClient(
    params.role ?? "none",
    `channel-writer-${params.method}-${params.channelMember}-${params.role ?? "none"}-${Boolean(params.creator)}`,
  );
  client.internal = { ...client.internal, authenticatedOperator: true };
  client.connect.scopes = params.scopes ?? ["operator.read", "operator.write"];
  const target = groupTarget(params.access);
  if (params.legacy && target.entry.delivery?.kind === "external") {
    const targetId = "-100123450001:topic:7641";
    target.entry.delivery.origin = {
      provider: "telegram",
      chatType: "group",
      accountId: "default",
      from: `telegram:group:${targetId}`,
      to: `telegram:${targetId}`,
      threadId: "7641",
    };
  }
  if (params.creator) {
    target.entry.createdActor = {
      type: "human",
      source: "profile",
      id: client.authenticatedUserProfile!.profileId,
    };
  }
  target.entry.visibility = params.visibility ?? "shared";
  if (params.incognito) {
    target.entry.incognito = true;
  }
  const policy = prepareProjectedSessionSharing({
    cfg,
    client,
    isMember: () => false,
    channelRead: () => params.channelMember,
  });
  const denied =
    authorizeIncognitoSessionTarget({ client, sessionKey, target }) ??
    authorizeSessionAgentRun({ cfg, client, target }, { policy: policy.policy });
  if (denied) {
    return denied;
  }
  if (!policy.canReadDirectTarget(target)) {
    return hiddenSessionNotFound(sessionKey);
  }
  const requestParams = params.method === "chat.send" ? { sessionKey } : { key: sessionKey };
  const participation = createSessionParticipationAuthorization({
    client,
    method: params.method,
    requestParams,
    context: { getRuntimeConfig: () => cfg } as GatewayRequestContext,
  });
  const ownOnly = params.requireOwner
    ? authorizeSessionMutationTargetPolicy({
        cfg,
        client,
        target,
        method: params.method,
        requireOwner: true,
        policy,
      })
    : null;
  if (ownOnly) {
    return ownOnly;
  }
  const admitted = participation.authorize({
    targetRef: { sessionKey },
    target,
    policy,
    error: null,
  });
  if (admitted) {
    if (!admitted.error && params.method === "chat.send") {
      expect(participation.ceiling).toMatchObject({ kind: "send", sessionKey });
    }
    return admitted.error;
  }
  return authorizeSessionMutationTargetPolicy({
    cfg,
    client,
    target,
    method: params.method,
    requireOwner: params.requireOwner ?? false,
    policy,
  });
}

it.each(["chat.send", "sessions.send"] as const)(
  "%s preserves the bounded participation policy under sessions.others=none",
  (method) =>
    withOpenClawTestState({ scenario: "minimal", prepareProfileCatalog: true }, async () => {
      const result = authorize({ method, channelMember: true, visibility: "shared" });
      if (method === "chat.send") {
        expect(result).toBeNull();
      } else {
        expect(result).not.toBeNull();
      }
      expect(authorize({ method, channelMember: true, visibility: "read-only" })).not.toBeNull();
      expect(authorize({ method, channelMember: true, visibility: "suggest" })).not.toBeNull();
      expect(authorize({ method, channelMember: true, legacy: true })).not.toBeNull();
      expect(authorize({ method, channelMember: false })).not.toBeNull();
      expect(
        authorize({
          method,
          channelMember: true,
          access: { mode: "creator" },
        }),
      ).not.toBeNull();
      expect(authorize({ method, channelMember: true, visibility: "draft" })).not.toBeNull();
      expect(authorize({ method, channelMember: true, incognito: true })).not.toBeNull();
      expect(authorize({ method, channelMember: true, requireOwner: true })).not.toBeNull();
      expect(authorize({ method, channelMember: true, scopes: ["operator.read"] })).not.toBeNull();
    }),
);

it("keeps sessions.send behind its own scope and target authorization", () =>
  withOpenClawTestState({ scenario: "minimal", prepareProfileCatalog: true }, async () => {
    expect(
      requiresSessionParticipation("chat.send", ["operator.read", "operator.write"], {
        sessionKey,
      }),
    ).toBe(true);
    expect(
      requiresSessionParticipation("sessions.send", ["operator.read", "operator.write"], {
        key: sessionKey,
      }),
    ).toBe(false);
    expect(
      authorizeOperatorScopesForMethod("sessions.send", ["operator.read"], { key: sessionKey })
        .allowed,
    ).toBe(false);
    expect(
      authorizeOperatorScopesForMethod("sessions.send", ["operator.write"], { key: sessionKey })
        .allowed,
    ).toBe(true);
    expect(
      authorizeOperatorScopesForMethod("sessions.send", ["operator.sessions.write"], {
        key: sessionKey,
      }),
    ).toEqual({ allowed: true, sessionScope: "operator.sessions.write" });
    expect(authorize({ method: "sessions.send", channelMember: true })).not.toBeNull();
    expect(authorize({ method: "sessions.send", role: "write", channelMember: false })).toBeNull();
    expect(authorize({ method: "sessions.send", creator: true, channelMember: false })).toBeNull();
    expect(
      authorize({
        method: "sessions.send",
        creator: true,
        channelMember: false,
        scopes: ["operator.sessions.write"],
      }),
    ).toBeNull();
    expect(
      authorize({
        method: "sessions.send",
        role: "write",
        channelMember: false,
        access: { mode: "creator" },
      }),
    ).not.toBeNull();
  }));
