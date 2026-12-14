import {
  resolveCurrentSelfUser,
  type AuthenticatedUser,
  type PresencePayload,
} from "../../app/user-profile.ts";
import { projectPresencePayload } from "../../lib/presence-users.ts";

type ChatPresenceScope = {
  sessionKey: string;
  selfUser?: AuthenticatedUser | null;
  selfInstanceId?: string;
};

function personPresentation(user: AuthenticatedUser | null) {
  return user
    ? [user.id, user.identity?.type, user.identity?.id, user.name, user.email, user.avatarUrl]
    : null;
}

function chatPresencePresentation(payload: PresencePayload | undefined, scope: ChatPresenceScope) {
  const { users } = projectPresencePayload(payload);
  const self = resolveCurrentSelfUser({
    snapshotUser: scope.selfUser,
    presenceEntries: payload?.presence,
    presenceInstanceId: scope.selfInstanceId,
  });
  return JSON.stringify([
    users.length >= 2,
    personPresentation(self),
    users.filter((user) => user.watchedSessions.includes(scope.sessionKey)).map(personPresentation),
  ]);
}

export function createChatPanePresence(scope: () => ChatPresenceScope) {
  let payload: PresencePayload | undefined;
  let render: (() => void) | undefined;
  return {
    get snapshot() {
      return payload;
    },
    update(next: PresencePayload | undefined) {
      const previous = payload;
      payload = next;
      const currentScope = scope();
      if (
        previous !== next &&
        chatPresencePresentation(previous, currentScope) !==
          chatPresencePresentation(next, currentScope)
      ) {
        render?.();
      }
    },
    subscribe(listener: () => void) {
      render = listener;
      return () => {
        render = undefined;
      };
    },
  };
}
