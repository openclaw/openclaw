import { randomUUID } from "node:crypto";
import {
  listAgentIds,
  resolveAgentConfig,
  tryResolveDefaultAgentId,
} from "openclaw/plugin-sdk/agent-scope-runtime";
import type { GatewayRequestHandlerOptions } from "openclaw/plugin-sdk/gateway-runtime";
import type { OpenClawConfig } from "openclaw/plugin-sdk/plugin-entry";
import type { PluginLogger, PluginRuntime } from "../api.js";
import { VisitorAccessError } from "./errors.js";
import type { ActiveVisitorInvitation, VisitorOnboarding } from "./grant-record.js";
import { resolveVisitorRole } from "./roles.js";
import type { VisitorAccessService } from "./visitors.js";

export const WELCOME_ENSURE_METHOD = "visitor-access.welcome.ensure";
const RETRY_AFTER_MS = 1_000;

export type WelcomeEnsureResult =
  | { status: "not_applicable" }
  | { status: "pending"; retryAfterMs: number }
  | { status: "ready"; sessionKey: string; agentId: string; created: boolean }
  | { status: "failed"; retryable: true; message: string };

type WelcomeGateway = Pick<PluginRuntime["gateway"], "request" | "appendAgentMessage">;
type WelcomeClient = GatewayRequestHandlerOptions["client"];
type GuestProfile = NonNullable<NonNullable<WelcomeClient>["authenticatedUserProfile"]>;

export class VisitorWelcome {
  private readonly inFlight = new Set<string>();

  constructor(
    private readonly service: VisitorAccessService,
    private readonly gateway: WelcomeGateway,
    private readonly config: () => OpenClawConfig,
    private readonly logger: Pick<PluginLogger, "warn">,
  ) {}

  async ensure(client: WelcomeClient): Promise<WelcomeEnsureResult> {
    const grant = client?.internal?.operatorAccessAuthority?.gatewayAccessGrant;
    const guest = client?.authenticatedUserProfile;
    if (grant?.pluginId !== "visitor-access" || !guest) {
      return { status: "not_applicable" };
    }
    let invitation: ActiveVisitorInvitation | undefined;
    try {
      invitation = this.service.findActiveInvitation(grant.grantId);
      const recorded = invitation?.onboarding;
      if (recorded?.state === "ready" && recorded.welcomeSessionKey) {
        return await this.readyWelcome(recorded.welcomeSessionKey);
      }
    } catch (error) {
      return failed(error);
    }
    if (!invitation) {
      return { status: "not_applicable" };
    }
    if (this.inFlight.has(invitation.grantId)) {
      return { status: "pending", retryAfterMs: RETRY_AFTER_MS };
    }
    this.inFlight.add(invitation.grantId);
    try {
      return await this.setUp(invitation, guest, client.preparedSessionProfile?.githubLogin);
    } finally {
      this.inFlight.delete(invitation.grantId);
    }
  }

  private async readyWelcome(sessionKey: string): Promise<WelcomeEnsureResult> {
    const agentId = agentFromKey(sessionKey);
    const { session } = await this.gateway.request<{ session: unknown }>(
      "sessions.describe",
      { key: sessionKey, agentId },
      { scopes: ["operator.sessions.read"] },
    );
    return session
      ? { status: "ready", sessionKey, agentId, created: false }
      : { status: "not_applicable" };
  }

  private async setUp(
    invitation: ActiveVisitorInvitation,
    guest: GuestProfile,
    githubLogin: string | null | undefined,
  ): Promise<WelcomeEnsureResult> {
    const { grantId, onboarding: recorded } = invitation;
    const advance = (
      from: VisitorOnboarding | undefined,
      next: Omit<VisitorOnboarding, "updatedAt">,
    ) =>
      this.service.compareAndSetOnboarding({
        grantId,
        expected: from ? { state: from.state, updatedAt: from.updatedAt } : null,
        next,
      });
    let reservation: VisitorOnboarding | undefined;
    try {
      const config = this.config();
      const reservedKey = recorded?.welcomeSessionKey;
      const agentId = reservedKey ? agentFromKey(reservedKey) : chooseGuestAgent(config);
      const sessionKey = reservedKey ?? `agent:${agentId}:dashboard:${randomUUID()}`;
      const reserved = await advance(recorded, { state: "pending", welcomeSessionKey: sessionKey });
      if (!reserved.applied) {
        return reserved.reason === "inactive"
          ? { status: "not_applicable" }
          : { status: "pending", retryAfterMs: RETRY_AFTER_MS };
      }
      reservation = reserved.onboarding;
      const name = guest.displayName?.replace(/\s+/gu, " ").trim() || undefined;
      const titleName = name || githubLogin?.trim();
      await this.gateway.request("sessions.create", {
        key: sessionKey,
        agentId,
        displayName: titleName ? `Welcome ${titleName}` : "Welcome",
      });
      const inviter =
        invitation.invitedBy?.profileId === guest.profileId ? undefined : invitation.invitedBy;
      const label = inviter?.label?.replace(/\s+/gu, " ").trim() || undefined;
      const greeting = [
        `Hi, I'm ${agentName(config, agentId)}.`,
        name ? `Welcome to OpenClaw, ${name}.` : "Welcome to OpenClaw.",
      ].join(" ");
      const access =
        invitation.expiresAt === null
          ? "Your guest access does not expire."
          : `Your guest access runs through ${utcMinute(invitation.expiresAt)}.`;
      const mentionText = `@${label ?? "inviter"}`;
      const invited = inviter
        ? `${mentionText} invited you. ${access}`
        : `You were invited as a guest. ${access}`;
      const note = invitation.note?.trim();
      const capabilities = guestCapabilities(config, agentId).map((line) => `- ${line}`);
      const text = [
        greeting,
        "",
        invited,
        ...(note ? ["", `Note from ${label ?? "your inviter"}:`, note] : []),
        "",
        "This is your own session with me. We can talk through an idea or dig into something together. You can:",
        ...capabilities,
        "",
        "What brought you here?",
      ].join("\n");
      const start = greeting.length + 2;
      const message = {
        text,
        mentions: inviter
          ? [{ profileId: inviter.profileId, start, end: start + mentionText.length }]
          : [],
      };
      await this.gateway.appendAgentMessage({
        sessionKey,
        agentId,
        text: message.text,
        ...(message.mentions.length ? { mentions: message.mentions } : {}),
        idempotencyKey: `visitor-welcome:${grantId}`,
      });
      const done = await advance(reservation, { state: "ready", welcomeSessionKey: sessionKey });
      if (done.applied) {
        return { status: "ready", sessionKey, agentId, created: true };
      }
      return done.reason === "inactive"
        ? { status: "not_applicable" }
        : { status: "pending", retryAfterMs: RETRY_AFTER_MS };
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      const warning = error instanceof GuestRoleError ? error.diagnostic : detail;
      this.logger.warn(`visitor-access: welcome setup failed: ${warning}`);
      if (reservation) {
        const recordedFailure = await advance(reservation, {
          state: "failed",
          welcomeSessionKey: reservation.welcomeSessionKey,
          error: detail,
        }).catch(() => undefined);
        if (recordedFailure && !recordedFailure.applied && recordedFailure.reason === "inactive") {
          return { status: "not_applicable" };
        }
      }
      return failed(error);
    }
  }
}

function failed(error: unknown): WelcomeEnsureResult {
  const message =
    error instanceof VisitorAccessError
      ? error.message
      : "Your welcome session could not be set up yet. Reload to try again.";
  return { status: "failed", retryable: true, message };
}

function agentFromKey(sessionKey: string): string {
  const agentId = /^agent:([^:]+):/u.exec(sessionKey)?.[1];
  if (!agentId) {
    throw new VisitorAccessError("The reserved welcome session key is invalid.");
  }
  return agentId;
}

class GuestRoleError extends VisitorAccessError {
  constructor(readonly diagnostic: string) {
    super(
      "Guest access is not configured correctly. Ask your Gateway administrator to check the guest role.",
    );
  }
}

function guestRole(config: OpenClawConfig) {
  try {
    const name = resolveVisitorRole(config);
    const role = config.gateway?.roles?.definitions[name];
    if (role) {
      return role;
    }
  } catch (error) {
    if (error instanceof VisitorAccessError) {
      throw new GuestRoleError(error.message);
    }
    throw error;
  }
  throw new GuestRoleError("The guest role is not configured.");
}

function chooseGuestAgent(config: OpenClawConfig): string {
  const { agents } = guestRole(config);
  const permitted = agents === "*" ? listAgentIds(config) : agents;
  const preferred = tryResolveDefaultAgentId(config);
  const agentId = preferred && permitted.includes(preferred) ? preferred : permitted[0];
  if (!agentId) {
    throw new VisitorAccessError("No agent is available to guests. Ask a maintainer to add one.");
  }
  return agentId;
}

function agentName(config: OpenClawConfig, agentId: string): string {
  const agent = resolveAgentConfig(config, agentId);
  return agent?.identity?.name?.trim() || agent?.name?.trim() || agentId;
}

function utcMinute(epochMs: number): string {
  return `${new Date(epochMs).toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

function guestCapabilities(config: OpenClawConfig, agentId: string): string[] {
  const role = guestRole(config);
  const agents =
    role.agents === "*"
      ? undefined
      : role.agents.map((id) => (id === agentId ? "me" : agentName(config, id)));
  const lines = [
    agents
      ? `start your own sessions with ${agents.join(" or ")}`
      : "start your own sessions with any agent on this Gateway",
  ];
  if (role.sandbox === "required") {
    lines.push("ask me to work in a private sandbox (an isolated workspace)");
  }
  if (role.sessions.others === "view") {
    lines.push("read other people's sessions");
  } else if (role.sessions.others === "write") {
    lines.push("read and reply in other people's sessions");
  }
  return lines;
}
