import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import type { GatewaySessionRow } from "../../api/types.ts";
import { isGatewayMethodAdvertised } from "../gateway-methods.ts";
import type {
  createGitHubPublicationOwner,
  GitHubPublicationBinding,
  GitHubPublicationInvocation,
  KeptPublication,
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
  // What outlives a session's panes for the same viewer and row: an unacknowledged publish, so
  // returning resends the same key, the latest My GitHub outcome, which no read returns, and the
  // receipts the viewer hid or that a recovered publish superseded.
  // The publish is released by its acknowledgement, its found receipt or a rejected first send;
  // the outcome by dismissal. Another viewer or a changed branch or workspace inherits neither.
  type Retained = {
    viewer: string;
    rowAuthority: string;
    invocation: GitHubPublicationInvocation | null;
    personal: KeptPublication | null;
    dismissed: readonly string[];
  };
  const records = new Map<string, Retained>();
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
        const own = () => {
          const record = records.get(key);
          return record?.viewer === viewer && record.rowAuthority === rowAuthority ? record : null;
        };
        // A closed pane's late settle reaches the pane reopened meanwhile, which reads again.
        const notifyReopened = () => {
          const live = entries.get(key);
          if (live && live !== created && live.rowAuthority === rowAuthority) {
            live.refresh();
          }
        };
        const write = (next: Partial<Retained>) => {
          const record = {
            ...(own() ?? {
              viewer,
              rowAuthority,
              invocation: null,
              personal: null,
              dismissed: [],
            }),
            ...next,
          };
          if (record.invocation || record.personal || record.dismissed.length) {
            records.set(key, record);
          } else {
            records.delete(key);
          }
        };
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
            held: () => own()?.invocation ?? null,
            // A new publish replaces whatever another viewer or row left here.
            hold: (invocation) => write({ invocation }),
            // A retired owner's late settle must not release the session's newer publish.
            release: (invocationKey) => {
              if (own()?.invocation?.key === invocationKey) {
                write({ invocation: null });
                notifyReopened();
              }
            },
            kept: () => own()?.personal ?? null,
            dismissed: () => own()?.dismissed ?? [],
            dismiss: (requestId) => write({ dismissed: [...(own()?.dismissed ?? []), requestId] }),
            keep: (personal) => {
              if (own() || !records.has(key)) {
                write({ personal });
                notifyReopened();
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
      records.clear();
    },
  };
}
