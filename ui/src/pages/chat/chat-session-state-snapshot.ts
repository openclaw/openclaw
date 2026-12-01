import { asNonNegativeFiniteNumber } from "@openclaw/normalization-core/number-coercion";
import type { GatewaySessionRow } from "../../api/types.ts";
import type { ApplicationGatewaySnapshot } from "../../app/gateway.ts";
import { readSessionMethodAccess } from "../../lib/session-method-access.ts";
import { isSessionRunStateActive } from "../../lib/session-run-state.ts";
import { resolveSessionContextLimit } from "../../lib/sessions/context-budget.ts";
import { resolveUiSessionNavigationParentKey } from "../../lib/sessions/session-key.ts";
import * as json from "../../lib/snapshot-json.ts";

export const chatSessionStateSnapshotSchema = json.object({
  runActive: json.optional(json.boolean),
  talkButtonVisible: json.optionalBoolean,
  contextUsage: json.optional(
    json.object({
      used: json.refine(json.number, (value) => value >= 0),
      limit: json.refine(json.number, (value) => value > 0),
      approximate: json.boolean,
      fromLastPrompt: json.boolean,
    }),
  ),
  chrome: json.optional(
    json.object({
      workspace: json.object({ root: json.nullable(json.text), label: json.nullable(json.text) }),
      color: json.optional(json.text),
      hasVersions: json.boolean,
    }),
  ),
  archived: json.optional(json.boolean),
  unarchiveAllowed: json.boolean,
  visibility: json.optional(json.enumeration(["read-only", "shared", "suggest", "draft"])),
  invitedAccess: json.optional(json.enumeration(["read", "suggest", "send"])),
  sharingRole: json.optional(json.enumeration(["owner", "admin", "member", "viewer"])),
  parentSession: json.optional(json.nullable(json.object({ key: json.text, title: json.text }))),
});

export type ChatSessionStateSnapshot = json.SnapshotValue<typeof chatSessionStateSnapshotSchema>;

export function projectChatSessionStateSnapshot(
  state: Pick<ApplicationGatewaySnapshot, "client" | "hello" | "sessionKey"> & {
    connected: boolean;
  },
  session: GatewaySessionRow,
  previous: ChatSessionStateSnapshot | undefined,
): ChatSessionStateSnapshot {
  const used = asNonNegativeFiniteNumber(session.totalTokens);
  const { tokens: limit, fromLastPrompt } = resolveSessionContextLimit(session);
  return {
    runActive: isSessionRunStateActive(session) || session.hasActiveSubagentRun === true,
    talkButtonVisible: previous?.talkButtonVisible,
    // Omitted enrichment retains display; an unavailable measurement clears it.
    contextUsage:
      used === undefined && session.totalTokensFresh === false
        ? undefined
        : used === undefined || !limit
          ? previous?.contextUsage
          : { used, limit, approximate: session.totalTokensFresh === false, fromLastPrompt },
    chrome: previous?.chrome,
    archived: session.archived,
    // Display only; the composer still requires current live mutation authority.
    unarchiveAllowed: readSessionMethodAccess(
      {
        client: state.client,
        hello: state.hello,
        phase: state.connected ? "connected" : "offline",
      },
      {
        method: "sessions.patch",
        params: { key: state.sessionKey, archived: false },
        sessionScope: true,
        session,
        allowDeferred: true,
      },
    ).allowed,
    visibility: session.visibility,
    sharingRole: session.sharingRole,
    invitedAccess: session.invitedAccess,
    parentSession:
      resolveUiSessionNavigationParentKey(session) === previous?.parentSession?.key
        ? previous?.parentSession
        : null,
  };
}
