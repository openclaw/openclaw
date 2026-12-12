import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import type {
  GitHubPublicationSelection,
  SessionGitHubOptionsResult,
  SessionGitHubPublicationResult,
  SessionGitHubStatusResult,
} from "../../../../packages/gateway-protocol/src/schema/session-github-publication.js";
import type { GatewaySessionRow } from "../../api/types.ts";
import { formatUiError } from "../format-error.ts";
import { isGatewayMethodAdvertised } from "../gateway-methods.ts";
import { generateUUID } from "../uuid.ts";
import { readSessionChangedEvent } from "./reconcile.ts";
import { isUiGlobalSessionKey, resolveUiConversationIdentity } from "./session-key.ts";
import type { SessionConnectionOwner, SessionGateway } from "./session-types.ts";

export type GitHubPublicationSource = "shared" | "personal";

/** Pane facts that decide which publishers this viewer may use right now. */
export type GitHubPublicationScope = {
  canPublishShared: boolean;
  canPublishPersonal: boolean;
  personalReady: boolean;
};

/** The Gateway's publication state for one session, plus the viewer's publisher choice. */
export type GitHubPublicationView = GitHubPublicationScope & {
  busy: "loading" | "publishing" | null;
  options: SessionGitHubOptionsResult | null;
  source: GitHubPublicationSource | null;
  result: SessionGitHubPublicationResult | null;
  confirmation: SessionGitHubStatusResult["confirmation"];
  error: string | null;
  select: (source: GitHubPublicationSource) => void;
  publish: () => void;
  confirm: () => void;
  refresh: () => void;
  /** Forget a finished receipt the viewer hid; the Gateway keeps it. */
  dismiss: () => void;
};

export type GitHubPublicationBinding = {
  subscribe: (listener: () => void) => () => void;
  sync: (scope: GitHubPublicationScope | null) => void;
  view: () => GitHubPublicationView | undefined;
  matches: (row: GatewaySessionRow) => boolean;
  detach: () => void;
};

export function publicationPending(result: SessionGitHubPublicationResult | null | undefined) {
  return (
    result?.status === "requested" ||
    result?.status === "publishing" ||
    result?.status === "needs_confirmation"
  );
}

export function publicationChoices(
  view: Pick<GitHubPublicationView, "canPublishShared" | "canPublishPersonal" | "options">,
) {
  const personal = view.options?.personal;
  return {
    shared: view.canPublishShared ? (view.options?.shared ?? null) : null,
    personal:
      view.canPublishPersonal &&
      personal?.state === "connected" &&
      personal.account &&
      personal.generation
        ? { account: personal.account, generation: personal.generation }
        : null,
  };
}

type State = {
  busy: "loading" | "publishing" | null;
  options: SessionGitHubOptionsResult | null;
  choice: GitHubPublicationSource | null;
  result: SessionGitHubPublicationResult | null;
  confirmation: SessionGitHubStatusResult["confirmation"];
  error: string | null;
};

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
  type Entry = ReturnType<typeof createEntry>;
  const entries = new Map<string, Entry>();
  const keyFor = (sessionKey: string, agentId?: string | null) => {
    const route = resolveUiConversationIdentity(host.snapshot(), sessionKey, agentId);
    return `${route.agentId ?? ""}\0${route.sessionKey}`;
  };

  function createEntry(key: string, row: GatewaySessionRow) {
    const connection = host.connection.capture()!;
    const target = resolveUiConversationIdentity(host.snapshot(), row.key, row.agentId);
    const owner = identity(host.snapshot());
    const rowAuthority = authority(row);
    const listeners = new Set<() => void>();
    const scopes = new Map<object, GitHubPublicationScope | null>();
    let generation = 0;
    // A publish whose acknowledgement never arrived retries under the same key.
    let unacknowledged: string | null = null;
    // A hidden receipt stays hidden when the Gateway reports it again.
    let dismissed: string | null = null;
    let state: State = {
      busy: null,
      options: null,
      choice: null,
      result: null,
      confirmation: null,
      error: null,
    };
    const current = () =>
      entries.get(key) === entry &&
      host.connection.isCurrent(connection) &&
      identity(host.snapshot()) === owner;
    const update = (next: Partial<State>) => {
      state = { ...state, ...next };
      listeners.forEach((listener) => listener());
    };
    const scope = () => [...scopes.values()].find((value) => value !== null) ?? null;

    async function run(kind: "loading" | "publishing", work: () => Promise<Partial<State>>) {
      if (state.busy || !current()) {
        return;
      }
      const started = ++generation;
      update({ busy: kind, error: null });
      let next: Partial<State>;
      try {
        next = await work();
      } catch (error) {
        next = { error: formatUiError(error) };
      }
      if (started === generation && current()) {
        update({ ...next, busy: null });
      }
    }

    const readStatus = async (requestId: string) =>
      await connection.client.request<SessionGitHubStatusResult>("sessions.github.status", {
        ...target,
        requestId,
      });

    function refresh() {
      void run(publicationPending(state.result) ? "publishing" : "loading", async () => {
        if (publicationPending(state.result)) {
          return await readStatus(state.result!.requestId);
        }
        const options = await connection.client.request<SessionGitHubOptionsResult>(
          "sessions.github.options",
          target,
        );
        const latest =
          options.latestShared?.result.requestId === dismissed ? null : options.latestShared;
        const recovered = options.pendingPersonal ?? latest;
        // Only this browser saw a finished My GitHub publication; shared receipts come back.
        const kept = state.result?.publisher?.source === "personal" ? state.result : null;
        return {
          options,
          result: recovered?.result ?? kept,
          confirmation: recovered?.confirmation ?? null,
        };
      });
    }

    function selection(): GitHubPublicationSelection | null {
      const view = entry.view();
      if (!view) {
        return null;
      }
      const { shared, personal } = publicationChoices(view);
      if (view.source === "personal" && personal && view.personalReady) {
        return { source: "personal", ...personal };
      }
      return view.source === "shared" && shared ? { source: "shared", expected: shared } : null;
    }

    function publish() {
      const chosen = selection();
      if (!chosen) {
        return;
      }
      void run("publishing", async () => {
        unacknowledged ??= generateUUID();
        const result = await connection.client.request<SessionGitHubPublicationResult>(
          "sessions.github.publish",
          { ...target, idempotencyKey: unacknowledged, selection: chosen },
        );
        unacknowledged = null;
        return result.status === "needs_confirmation"
          ? await readStatus(result.requestId)
          : { result, confirmation: null };
      });
    }

    function confirm() {
      const { confirmation, result } = state;
      if (!confirmation || !result || !scope()?.personalReady) {
        return;
      }
      void run("publishing", async () => {
        const next = await connection.client.request<SessionGitHubPublicationResult>(
          "sessions.github.confirm",
          {
            ...target,
            requestId: result.requestId,
            generation: confirmation.generation,
            account: confirmation.account,
            requestDigest: confirmation.requestDigest,
          },
        );
        return next.status === "needs_confirmation"
          ? await readStatus(next.requestId)
          : { result: next, confirmation: null };
      });
    }

    const entry = {
      rowAuthority,
      current,
      refresh,
      retire() {
        generation += 1;
        entries.delete(key);
      },
      view(): GitHubPublicationView | undefined {
        const facts = scope();
        if (!facts || !current()) {
          return undefined;
        }
        const { shared, personal } = publicationChoices({ ...facts, options: state.options });
        const recorded = state.result?.publisher?.source;
        const source =
          (state.choice === "personal" && personal) || (state.choice === "shared" && shared)
            ? state.choice
            : recorded
              ? recorded === "personal"
                ? "personal"
                : "shared"
              : shared
                ? "shared"
                : personal
                  ? "personal"
                  : null;
        return {
          ...facts,
          busy: state.busy,
          options: state.options,
          source,
          result: state.result,
          confirmation: state.confirmation,
          error: state.error,
          select: (choice) => !state.busy && update({ choice }),
          publish,
          confirm,
          refresh,
          dismiss: () => {
            const { result } = state;
            if (!state.busy && (result?.status === "published" || result?.status === "failed")) {
              dismissed = result.requestId;
              update({ result: null, confirmation: null });
            }
          },
        };
      },
      bind(): GitHubPublicationBinding {
        const handle = {};
        scopes.set(handle, null);
        return {
          subscribe: (listener) => {
            listeners.add(listener);
            return () => listeners.delete(listener);
          },
          sync: (next) => {
            if (!scopes.has(handle)) {
              return;
            }
            scopes.set(handle, next);
            if (next && !state.busy && !state.options && !state.error) {
              refresh();
            }
          },
          view: () => (scopes.get(handle) ? entry.view() : undefined),
          matches: (next) =>
            current() &&
            !host.deletionState(next) &&
            keyFor(next.key, next.agentId) === key &&
            authority(next) === rowAuthority,
          detach: () => {
            scopes.delete(handle);
            if (scopes.size === 0 && entries.get(key) === entry) {
              entry.retire();
            }
          },
        };
      },
    };
    return entry;
  }

  return {
    attach(row: GatewaySessionRow): GitHubPublicationBinding | null {
      if (!host.connection.capture()) {
        return null;
      }
      const key = keyFor(row.key, row.agentId);
      let entry = entries.get(key);
      if (entry && (!entry.current() || entry.rowAuthority !== authority(row))) {
        entry.retire();
        entry = undefined;
      }
      if (!entry) {
        entry = createEntry(key, row);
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
      entries.forEach((entry) => entry.retire());
    },
  };
}
