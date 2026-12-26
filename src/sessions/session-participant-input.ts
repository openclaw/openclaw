import type { MsgContext } from "../auto-reply/templating.js";
import { sessionPersonalProfileId } from "../config/sessions/session-entry-provenance.js";
import type { SessionParticipantIdentity } from "../config/sessions/session-participant-identity.js";
import { isCronSessionKey } from "./session-key-utils.js";

export const sessionParticipantInput = Symbol.for("openclaw.sessionParticipantInput");
export type SessionParticipantInputContext = MsgContext & {
  [sessionParticipantInput]?: Array<{
    identity: SessionParticipantIdentity;
    promptedAt: number;
    recorded: boolean;
  }>;
};

export function prepareSessionParticipantInput(
  ctx: SessionParticipantInputContext,
  identity: SessionParticipantIdentity,
  promptedAt = Date.now(),
): void {
  (ctx[sessionParticipantInput] ??= []).push({ identity, promptedAt, recorded: false });
}

export function readSessionInputProfileId(ctx: SessionParticipantInputContext): string | undefined {
  const identity = ctx[sessionParticipantInput]?.find(
    (input) => input.identity.type === "profile",
  )?.identity;
  return identity?.type === "profile" ? identity.id : undefined;
}

export function isSessionPersonalBootstrapTurn(ctx: SessionParticipantInputContext): boolean {
  if (
    ctx.InternalTurnSource !== undefined ||
    ctx.InputProvenance?.kind === "inter_session" ||
    ctx.InputProvenance?.kind === "internal_system"
  ) {
    return !isCronSessionKey(ctx.SessionKey);
  }
  return (
    (!ctx.InputProvenance || ctx.InputProvenance.kind === "external_user") &&
    Boolean(ctx[sessionParticipantInput]?.length)
  );
}

export function resolveTurnPersonalProfiles(
  sessionKey: string | undefined,
  entry:
    | (Parameters<typeof sessionPersonalProfileId>[0] & {
        spawnedBy?: string;
        createdIndependently?: true;
      })
    | undefined,
  senderQualifies: boolean,
): { bootstrapUserProfileId?: string; sessionUserProfileId?: string } {
  const selected = isCronSessionKey(sessionKey) ? undefined : sessionPersonalProfileId(entry);
  return {
    bootstrapUserProfileId: senderQualifies ? sessionPersonalProfileId(entry) : undefined,
    sessionUserProfileId:
      senderQualifies || entry?.spawnedBy || entry?.createdIndependently ? selected : undefined,
  };
}

/** True only for a known sender who wrote this message themselves. Anything unclear is not a person. */
export function isPersonInput(ctx: SessionParticipantInputContext): boolean {
  const provenance = ctx.InputProvenance;
  if (
    ctx.InternalTurnSource !== undefined ||
    ctx.InboundEventKind === "room_event" ||
    // An owner request relayed by sessions_send is stored as external_user with a source tool.
    (provenance && (provenance.kind !== "external_user" || provenance.sourceTool))
  ) {
    return false;
  }
  const channel = ctx.Provider ?? ctx.Surface;
  return (
    readSessionInputProfileId(ctx) !== undefined ||
    Boolean(channel && channel !== "webchat" && ctx.SenderId && ctx.SenderIsBot !== true)
  );
}

export function prepareChannelParticipantObservation(ctx: SessionParticipantInputContext): void {
  const channel = ctx.Provider ?? ctx.Surface;
  if (
    ctx[sessionParticipantInput] ||
    !ctx.SenderId ||
    channel === "webchat" ||
    ctx.InternalTurnSource !== undefined ||
    (ctx.InputProvenance && ctx.InputProvenance.kind !== "external_user")
  ) {
    return;
  }
  prepareSessionParticipantInput(ctx, {
    type: "observation",
    pluginId: channel ?? null,
    accountId: ctx.AccountId ?? null,
    senderKind: ctx.SenderIsBot === true ? "bot" : ctx.SenderIsBot === false ? "human" : "unknown",
    id: ctx.SenderId,
  });
}
