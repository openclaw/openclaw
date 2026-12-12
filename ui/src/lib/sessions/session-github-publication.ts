import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import type { GatewaySessionRow } from "../../api/types.ts";
import { isGatewayMethodAdvertised } from "../gateway-methods.ts";
import type {
  createGitHubPublicationOwner,
  GitHubPublicationBinding,
  GitHubPublicationInvocation,
} from "./github-publication-owner.ts";
import { readSessionChangedEvent } from "./reconcile.ts";
import { isUiGlobalSessionKey, resolveUiConversationIdentity } from "./session-key.ts";
import type { SessionConnectionOwner, SessionGateway } from "./session-types.ts";

type Host = {
  connection: SessionConnectionOwner;
  snapshot: () => SessionGateway["snapshot"];
  deletionState: (row: GatewaySessionRow) => string | null | undefined;
};

function authority(row: GatewaySessionRow): string {
  return JSON.stringify([
    row.sessionId,
    row.sharingRole,
    row.visibility,
    row.archived === true,
    row.repositoryWorkspaceId ?? null,
    row.repository?.branch ?? null,
    row.worktree?.id ?? null,
    row.worktree?.branch ?? null,
  ]);
}

function identity(snapshot: SessionGateway["snapshot"]): string {
  return JSON.stringify([
    snapshot.selfUser?.identity ?? null,
    snapshot.hello?.auth?.role,
    snapshot.hello?.auth?.scopes,
    isGatewayMethodAdvertised(snapshot, "sessions.github.publish"),
  ]);
}

/** One entry per session, shared by its open panes; the Gateway owns every outcome. */
export function createSessionGitHubPublication(host: Host) {
  type Entry = ReturnType<typeof createGitHubPublicationOwner> & {
    rowAuthority: string;
    current: () => boolean;
  };
  const entries = new Map<string, Entry>();
  // An unacknowledged publish outlives its panes and connection, so returning to the session
  // resends the same key. It is released by its acknowledgement, a found receipt or a
  // definitive rejection; one per session, replaced by the session's next publish.
  const held = new Map<
    string,
    { viewer: string; rowAuthority: string; invocation: GitHubPublicationInvocation }
  >();
  const keyFor = (sessionKey: string, agentId?: string | null) => {
    const route = resolveUiConversationIdentity(host.snapshot(), sessionKey, agentId);
    return `${route.agentId ?? ""}\0${route.sessionKey}`;
  };
  const retire = (key: string, entry: Entry | undefined) => {
    if (entry && entries.get(key) === entry) {
      entries.delete(key);
    }
  };

  return {
    /** The chat pane supplies the owner so its code stays out of the shared boot chunk. */
    attach(
      row: GatewaySessionRow,
      createOwner: typeof createGitHubPublicationOwner,
    ): GitHubPublicationBinding | null {
      const connection = host.connection.capture();
      if (!connection) {
        return null;
      }
      const key = keyFor(row.key, row.agentId);
      let entry = entries.get(key);
      if (entry && (!entry.current() || entry.rowAuthority !== authority(row))) {
        retire(key, entry);
        entry = undefined;
      }
      if (!entry) {
        const viewer = identity(host.snapshot());
        const rowAuthority = authority(row);
        const current = () =>
          entries.get(key) === created &&
          host.connection.isCurrent(connection) &&
          identity(host.snapshot()) === viewer;
        const created: Entry = {
          rowAuthority,
          current,
          ...createOwner({
            connection,
            target: resolveUiConversationIdentity(host.snapshot(), row.key, row.agentId),
            current,
            matches: (next) =>
              current() &&
              !host.deletionState(next) &&
              keyFor(next.key, next.agentId) === key &&
              authority(next) === rowAuthority,
            retire: () => retire(key, created),
            // Another viewer or a changed branch or workspace never inherits the invocation.
            held: () => {
              const value = held.get(key);
              return value?.viewer === viewer && value.rowAuthority === rowAuthority
                ? value.invocation
                : null;
            },
            hold: (invocation) => held.set(key, { viewer, rowAuthority, invocation }),
            // A retired owner's late settle must not release the session's newer publish.
            release: (invocationKey) => {
              if (held.get(key)?.invocation.key === invocationKey) {
                held.delete(key);
              }
            },
          }),
        };
        entry = created;
        entries.set(key, entry);
      }
      return entry.bind();
    },
    observeEvent(payload: unknown) {
      const event = entries.size ? readSessionChangedEvent(payload) : null;
      if (
        !event ||
        (isUiGlobalSessionKey(event.key) && !event.agentId) ||
        asNullableRecord(payload)?.reason !== "github-publication"
      ) {
        return;
      }
      entries.get(keyFor(event.key, event.agentId))?.refresh();
    },
    invalidate() {
      entries.forEach((entry) => entry.refresh());
    },
    clear() {
      entries.clear();
      held.clear();
    },
  };
}
