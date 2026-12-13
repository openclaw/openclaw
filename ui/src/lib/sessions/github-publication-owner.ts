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
export type GitHubPublicationInvocation = { key: string; selection: GitHubPublicationSelection };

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
  /** A publish whose outcome is unknown; only Retry, with its original account, settles it. */
  unconfirmed: boolean;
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
  /** The latest My GitHub outcome, which only this browser saw; kept past the last pane. */
  kept: () => SessionGitHubPublicationResult | null;
  keep: (result: SessionGitHubPublicationResult | null) => void;
  /** The receipt the viewer hid; it stays hidden when the Gateway reports it again. */
  dismissed: () => string | null;
  dismiss: (requestId: string) => void;
};

/** Chat-only operation state for one session; the registry keeps it out of the shared boot chunk. */
export function createGitHubPublicationOwner(context: GitHubPublicationContext) {
  const { connection, target, current, held, hold, release, kept, keep, dismissed } = context;
  const listeners = new Set<() => void>();
  const scopes = new Map<object, GitHubPublicationScope | null>();
  // A receipt change seen during another operation; read once when it settles.
  let stale = false;
  let state: State = {
    busy: null,
    options: null,
    choice: null,
    result: kept(),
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
    // Recorded even when the pane closed meanwhile, so reopening the session still shows it. A
    // pending one is not: the Gateway returns it as pendingPersonal.
    if (
      next.result?.publisher?.source === "personal" &&
      (next.result.status === "published" || next.result.status === "failed")
    ) {
      keep(next.result);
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
        options.latestShared?.result.requestId === dismissed() ? null : options.latestShared;
      // The pending My GitHub receipt is not keyed, so it may be another request; a held My GitHub
      // publish settles only by resending its own key.
      const pendingPersonal =
        pending?.selection.source === "personal" ? null : options.pendingPersonal;
      // The keyed shared read returns only the lost invocation's receipt; finding it settles
      // custody and, like its direct response, replaces an earlier My GitHub outcome.
      if (pending?.selection.source === "shared" && options.latestShared) {
        release(pending.key);
        keep(null);
      }
      // Only this browser saw a finished My GitHub publication, possibly from a pane that has
      // since closed. It outranks the session's older shared receipt until it is hidden or a
      // shared publish from here replaces it.
      const personal = kept();
      return {
        options,
        result: pendingPersonal?.result ?? personal ?? latest?.result ?? null,
        confirmation:
          pendingPersonal?.confirmation ?? (personal ? null : latest?.confirmation) ?? null,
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
        // A rejected first send admitted nothing for this key, so drop the account. A rejected
        // resend says nothing about the first send, which may still land: keep it for Retry.
        if (
          !replay &&
          readGitHubPublicationSelectionRejectedError(error)?.idempotencyKey === invocation.key
        ) {
          release(invocation.key);
          return { error: formatUiError(error), failed: "read", choice: null };
        }
        throw error;
      }
      release(invocation.key);
      if (result.publisher?.source !== "personal") {
        keep(null);
      }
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
      unconfirmed: held() !== null,
      // An unacknowledged publish keeps its account until its outcome is known.
      select: (choice) => !state.busy && !held() && update({ choice }),
      publish,
      confirm,
      refresh,
      // A held publish settles only by resending it, even after a read cleared its error.
      retry: state.failed === "publish" || (!state.failed && held()) ? publish : refresh,
      dismiss: () => {
        const { result } = state;
        if (!state.busy && (result?.status === "published" || result?.status === "failed")) {
          context.dismiss(result.requestId);
          if (result.publisher?.source === "personal") {
            keep(null);
          }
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
