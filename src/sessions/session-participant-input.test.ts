import { expect, it } from "vitest";
import {
  isPersonInput,
  isSessionPersonalBootstrapTurn,
  prepareSessionParticipantInput,
  type SessionParticipantInputContext,
} from "./session-participant-input.js";

it("uses the session selection for qualified humans and internal continuations only", () => {
  const human: SessionParticipantInputContext = {};
  prepareSessionParticipantInput(human, { type: "profile", id: "participant" });
  for (const ctx of [
    human,
    { InputProvenance: { kind: "inter_session", sourceTool: "subagent_settle" } },
    { InputProvenance: { kind: "internal_system", sourceTool: "goal_continue" } },
    { InternalTurnSource: "cron", SessionKey: "agent:main:conversation" },
  ] satisfies SessionParticipantInputContext[]) {
    expect(isSessionPersonalBootstrapTurn(ctx)).toBe(true);
  }
  expect(
    isSessionPersonalBootstrapTurn({
      ChatType: "group",
      SenderId: "unqualified-participant",
      InputProvenance: { kind: "external_user" },
    }),
  ).toBe(false);
  expect(
    isSessionPersonalBootstrapTurn({
      SessionKey: "agent:main:cron:isolated:run:synthetic",
      InputProvenance: { kind: "inter_session", sourceTool: "sessions_send" },
    }),
  ).toBe(false);
});

it("counts only a known sender's own message as a person's", () => {
  const profile = (ctx: SessionParticipantInputContext) => {
    prepareSessionParticipantInput(ctx, { type: "profile", id: "participant" });
    return ctx;
  };
  const channel = { Provider: "telegram", SenderId: "42", ChatType: "group" };
  for (const ctx of [
    profile({}),
    profile({ InputProvenance: { kind: "external_user" } }),
    channel,
  ] satisfies SessionParticipantInputContext[]) {
    expect(isPersonInput(ctx)).toBe(true);
  }
  for (const ctx of [
    {},
    { Provider: "webchat", SenderId: "unverified" },
    { ...channel, SenderId: undefined },
    { ...channel, SenderIsBot: true },
    { ...channel, InboundEventKind: "room_event" },
    profile({ InputProvenance: { kind: "external_user", sourceTool: "sessions_send" } }),
    profile({ InputProvenance: { kind: "inter_session", sourceTool: "subagent_settle" } }),
    profile({ InputProvenance: { kind: "internal_system", sourceTool: "exec" } }),
    profile({ InternalTurnSource: "cron" }),
  ] satisfies SessionParticipantInputContext[]) {
    expect(isPersonInput(ctx)).toBe(false);
  }
});
