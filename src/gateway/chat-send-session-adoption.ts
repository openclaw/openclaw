import type { captureSessionEntryView } from "../config/sessions/session-entry-view.js";
import type { SessionEntry } from "../config/sessions/types.js";

type AdoptedSessionEntryAssertion = (
  entry: Pick<SessionEntry, "permissionMode" | "toolOverrides">,
) => void;

export type CreatedChatTargetAdoption = (assertAdoptedEntry: AdoptedSessionEntryAssertion) => void;

export type ChatSendSessionAdoption = ((target: {
  sessionKey: string;
  agentId: string;
  creation?: ReturnType<typeof captureSessionEntryView>;
  assertAdoptedEntry: AdoptedSessionEntryAssertion;
}) => Promise<void>) & {
  beforeAdmission?: () => Promise<void> | undefined;
};

const chatSendSessionAdoption = Symbol("openclaw.gateway.chatSendSessionAdoption");

type AdoptionCarrier = object & { [chatSendSessionAdoption]?: ChatSendSessionAdoption };

export function bindChatSendSessionAdoption<T extends object>(
  authorization: T,
  adopt: ChatSendSessionAdoption,
): T {
  return Object.assign(authorization, { [chatSendSessionAdoption]: adopt });
}

export function readChatSendSessionAdoption(
  authorization: AdoptionCarrier | undefined,
): ChatSendSessionAdoption | undefined {
  return authorization?.[chatSendSessionAdoption];
}
