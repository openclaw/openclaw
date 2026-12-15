import {
  readSessionMethodAccess,
  type SessionMethodAccessRequest,
} from "../lib/session-method-access.ts";
import type { SidebarSessionMutationScope } from "./app-sidebar-session-types.ts";
import type { SessionActionHost } from "./session-organizer-types.ts";

export function requireSessionMutationAccess(
  deps: SessionActionHost,
  scope: SidebarSessionMutationScope,
  request: SessionMethodAccessRequest,
): boolean {
  const access = readSessionMethodAccess(scope.gateway.snapshot, request);
  if (access.allowed) {
    return true;
  }
  deps.sessionData.publishSessionMutationError(scope, access.reason);
  return false;
}
