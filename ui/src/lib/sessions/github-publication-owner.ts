import { readGitHubPublicationSelectionRejectedError } from "@openclaw/gateway-protocol/gateway-error-details";
import type {
  GitHubPublicationSelection,
  SessionGitHubOptionsResult,
  SessionGitHubPublicationResult,
  SessionGitHubStatusResult,
} from "../../../../packages/gateway-protocol/src/schema/session-github-publication.js";
import type { GatewaySessionRow } from "../../api/types.ts";
import { formatUiError } from "../format-error.ts";
import { generateUUID } from "../uuid.ts";
import type { resolveUiConversationIdentity } from "./session-key.ts";
import type { SessionConnectionScope } from "./session-types.ts";

export type GitHubPublicationSource = "shared" | "personal";

/** A publish whose acknowledgement never arrived; its retry resends the same key and selection. */
export type GitHubPublicationInvocation = {
  key: string;
  selection: GitHubPublicationSelection;
  /** A resend was rejected; only a read by key can tell whether the first send landed. */
  rejected?: true;
};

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
  /** Repeats the failed operation: a failed read reads again, a lost publish resends its key. */
  retry: () => void;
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

/** The publisher a receipt was made with, as a choice the viewer can make again. */
export function recordedSource(
  result: SessionGitHubPublicationResult | null | undefined,
): GitHubPublicationSource | null {
  const source = result?.publisher?.source;
  return source ? (source === "personal" ? "personal" : "shared") : null;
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
  failed: "read" | "publish" | null;
};

/** What the session registry hands a publication owner for one session. */
export type GitHubPublicationContext = {
  connection: SessionConnectionScope;
  target: ReturnType<typeof resolveUiConversationIdentity>;
  /** False once the entry is retired or the connection or viewer changed. */
  current: () => boolean;
  matches: (row: GatewaySessionRow) => boolean;
  retire: () => void;
  /** The session's unacknowledged publish; the registry keeps it past the last pane. */
  held: () => GitHubPublicationInvocation | null;
  hold: (invocation: GitHubPublicationInvocation) => void;
  /** Releases the held invocation only if it is still the one with this key. */
  release: (key: string) => void;
};

/** Chat-only operation state for one session; the registry keeps it out of the shared boot chunk. */
export function createGitHubPublicationOwner(context: GitHubPublicationContext) {
  const { connection, target, current, held, hold, release } = context;
  const listeners = new Set<() => void>();
  const scopes = new Map<object, GitHubPublicationScope | null>();
  // A hidden receipt stays hidden when the Gateway reports it again.
  let dismissed: string | null = null;
  // A receipt change seen during another operation; read once when it settles.
  let stale = false;
  let state: State = {
    busy: null,
    options: null,
    choice: null,
    result: null,
    confirmation: null,
    error: null,
    failed: null,
  };
  const update = (next: Partial<State>) => {
    state = { ...state, ...next };
    listeners.forEach((listener) => listener());
  };
  const scope = () => [...scopes.values()].find((value) => value !== null) ?? null;

  async function run(
    kind: "loading" | "publishing",
    failed: "read" | "publish",
    work: () => Promise<Partial<State>>,
  ) {
    if (state.busy) {
      stale ||= failed === "read";
      return;
    }
    if (!current()) {
      return;
    }
    update({ busy: kind, error: null, failed: null });
    let next: Partial<State>;
    try {
      next = await work();
    } catch (error) {
      next = { error: formatUiError(error), failed };
    }
    if (!current()) {
      return;
    }
    update({ ...next, busy: null });
    if (stale) {
      stale = false;
      refresh();
    }
  }

  const readStatus = async (requestId: string) =>
    await connection.client.request<SessionGitHubStatusResult>("sessions.github.status", {
      ...target,
      requestId,
    });

  function refresh() {
    void run(publicationPending(state.result) ? "publishing" : "loading", "read", async () => {
      if (publicationPending(state.result)) {
        return await readStatus(state.result!.requestId);
      }
      const pending = held();
      const options = await connection.client.request<SessionGitHubOptionsResult>(
        "sessions.github.options",
        // The key narrows shared recovery to the lost invocation's own receipt.
        pending ? { ...target, idempotencyKey: pending.key } : target,
      );
      const latest =
        options.latestShared?.result.requestId === dismissed ? null : options.latestShared;
      const recovered = options.pendingPersonal ?? latest;
      // Only this browser saw a finished My GitHub publication; shared receipts come back.
      const kept = state.result?.publisher?.source === "personal" ? state.result : null;
      // A found receipt settles custody: the keyed shared read returns only the lost invocation's
      // receipt, and status reads track a pending My GitHub receipt from here. With no receipt, a
      // rejected resend means the first send was rejected too or never arrived. Accepted edge:
      // a first send still preparing during this read is released and then reported as the
      // session's latest receipt.
      if (
        pending &&
        (pending.rejected ||
          (pending.selection.source === "shared" ? options.latestShared : options.pendingPersonal))
      ) {
        release(pending.key);
      }
      return {
        options,
        result: recovered?.result ?? kept,
        confirmation: recovered?.confirmation ?? null,
      };
    });
  }

  function selection(): GitHubPublicationSelection | null {
    const view = readView();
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
    if (held()?.rejected) {
      refresh();
      return;
    }
    const chosen = held()?.selection ?? selection();
    if (!chosen) {
      return;
    }
    void run("publishing", "publish", async () => {
      const replay = held();
      const invocation = replay ?? { key: generateUUID(), selection: chosen };
      if (!replay) {
        hold(invocation);
      }
      let result: SessionGitHubPublicationResult;
      try {
        result = await connection.client.request<SessionGitHubPublicationResult>(
          "sessions.github.publish",
          { ...target, idempotencyKey: invocation.key, selection: invocation.selection },
        );
      } catch (error) {
        if (readGitHubPublicationSelectionRejectedError(error)?.idempotencyKey === invocation.key) {
          if (!replay) {
            // The first send was rejected: nothing was admitted for this key, so drop the account.
            release(invocation.key);
            return { error: formatUiError(error), failed: "read", choice: null };
          }
          // A rejected resend says nothing about the first send; read by key before choosing again.
          if (held()?.key === invocation.key) {
            hold({ ...invocation, rejected: true });
          }
          return { error: formatUiError(error), failed: "read" };
        }
        throw error;
      }
      release(invocation.key);
      // The confirmation details are a read; its failure must not resend the publish.
      stale ||= result.status === "needs_confirmation";
      return { result, confirmation: null };
    });
  }

  function confirm() {
    const { confirmation, result } = state;
    if (!confirmation || !result || !scope()?.personalReady) {
      return;
    }
    void run("publishing", "read", async () => {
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
      stale ||= next.status === "needs_confirmation";
      return { result: next, confirmation: null };
    });
  }

  function readView(): GitHubPublicationView | undefined {
    const facts = scope();
    if (!facts || !current()) {
      return undefined;
    }
    const { shared, personal } = publicationChoices({ ...facts, options: state.options });
    // The recorded publisher wins only while it is still available to this viewer.
    const source =
      held()?.selection.source ??
      [state.choice, recordedSource(state.result), "shared" as const, "personal" as const].find(
        (choice) => (choice === "shared" && shared) || (choice === "personal" && personal),
      ) ??
      null;
    return {
      ...facts,
      busy: state.busy,
      options: state.options,
      source,
      result: state.result,
      confirmation: state.confirmation,
      error: state.error,
      // An unacknowledged publish keeps its account until its outcome is known.
      select: (choice) => !state.busy && !held() && update({ choice }),
      publish,
      confirm,
      refresh,
      retry: state.failed === "publish" ? publish : refresh,
      dismiss: () => {
        const { result } = state;
        if (!state.busy && (result?.status === "published" || result?.status === "failed")) {
          dismissed = result.requestId;
          update({ result: null, confirmation: null });
        }
      },
    };
  }

  return {
    refresh,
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
        view: () => (scopes.get(handle) ? readView() : undefined),
        matches: context.matches,
        detach: () => {
          scopes.delete(handle);
          if (scopes.size === 0) {
            context.retire();
          }
        },
      };
    },
  };
}
