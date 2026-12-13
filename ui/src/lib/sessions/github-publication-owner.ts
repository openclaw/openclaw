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
  /** The login a publish sends now: the held or picked account as captured, else the offer. */
  account: string | null;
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
  /** The account the viewer picked, captured as offered; the Gateway rejects it if it changed. */
  choice: GitHubPublicationSelection | null;
  result: SessionGitHubPublicationResult | null;
  confirmation: SessionGitHubStatusResult["confirmation"];
  error: string | null;
  failed: "read" | "publish" | null;
};

export type KeptPublication = {
  result: SessionGitHubPublicationResult;
  over: string | null;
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
  /**
   * The latest My GitHub outcome, which only this browser saw, kept past the last pane, with the
   * shared receipt it superseded; a different shared receipt is newer work and replaces it.
   */
  kept: () => KeptPublication | null;
  keep: (kept: KeptPublication | null) => void;
  /** Receipts the viewer hid; they stay hidden when the Gateway reports them again. */
  dismissed: () => readonly string[];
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
    result: kept()?.result ?? null,
    confirmation: null,
    error: null,
    failed: null,
  };
  const update = (next: Partial<State>) => {
    state = { ...state, ...next };
    listeners.forEach((listener) => listener());
  };

  /**
   * A shared publish answered, directly or by its keyed recovery read, settles custody and
   * replaces this browser's My GitHub outcome, including the earlier My GitHub request the
   * Gateway keeps projecting (for example, as an identity_changed failure).
   */
  function acknowledgeShared(key: string, projected: SessionGitHubStatusResult | null | undefined) {
    release(key);
    keep(null);
    // Accepted edge case: a superseded My GitHub request that still lands later stays hidden;
    // its PR still appears through the session's PR list.
    const earlier = projected?.result;
    if (earlier && earlier.status !== "published" && !dismissed().includes(earlier.requestId)) {
      context.dismiss(earlier.requestId);
    }
  }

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
    // pending one is not: the Gateway returns it as pendingPersonal. Redisplaying the retained
    // outcome is a projection, so it keeps the baseline recorded when it settled.
    if (
      next.result?.publisher?.source === "personal" &&
      (next.result.status === "published" || next.result.status === "failed") &&
      next.result.requestId !== kept()?.result.requestId
    ) {
      keep({ result: next.result, over: state.options?.latestShared?.result.requestId ?? null });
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
    // A status read is a read, even while the receipt it reads is publishing.
    void run("loading", "read", async () => {
      if (publicationPending(state.result)) {
        return await readStatus(state.result!.requestId);
      }
      const pending = held();
      const options = await connection.client.request<SessionGitHubOptionsResult>(
        "sessions.github.options",
        // The key narrows shared recovery to the lost invocation's own receipt. A held My GitHub
        // publish settles by resending, so its read still reports the session's shared receipt.
        pending?.selection.source === "shared"
          ? { ...target, idempotencyKey: pending.key }
          : target,
      );
      // The keyed shared read returns only the lost invocation's receipt.
      if (pending?.selection.source === "shared" && options.latestShared) {
        acknowledgeShared(pending.key, options.pendingPersonal);
      }
      const hidden = (receipt: SessionGitHubStatusResult | null | undefined) =>
        receipt && !dismissed().includes(receipt.result.requestId) ? receipt : null;
      const latest = hidden(options.latestShared);
      // The pending My GitHub receipt is not keyed, so it may be another request; a held My GitHub
      // publish settles only by resending its own key.
      const pendingPersonal =
        pending?.selection.source === "personal" ? null : hidden(options.pendingPersonal);
      // Only this browser saw a finished My GitHub publication, possibly from a pane that has
      // since closed. It outranks the shared receipt it superseded until it is hidden; a different
      // shared receipt is newer work, from here or another client, and replaces it.
      const known = kept();
      if (known && latest && latest.result.requestId !== known.over) {
        keep(null);
      }
      const personal = kept()?.result;
      // The result and its confirmation always come from the same receipt.
      const shown =
        pendingPersonal ?? (personal ? { result: personal, confirmation: null } : latest);
      return { options, result: shown?.result ?? null, confirmation: shown?.confirmation ?? null };
    });
  }

  function offered(
    facts: GitHubPublicationScope,
    source: GitHubPublicationSource,
  ): GitHubPublicationSelection | null {
    const { shared, personal } = publicationChoices({ ...facts, options: state.options });
    if (source === "personal") {
      return personal ? { source: "personal", ...personal } : null;
    }
    return shared ? { source: "shared", expected: shared } : null;
  }

  /** A My GitHub write needs the initiating pane's workspace ready; a shared one does not. */
  const ready = (facts: GitHubPublicationScope | null, chosen: GitHubPublicationSelection) =>
    Boolean(facts && (chosen.source !== "personal" || facts.personalReady));

  function publish(handle: object) {
    const view = readView(handle);
    // An explicit choice is sent as captured, so a changed account is the Gateway's rejection
    // rather than a silent switch.
    const chosen =
      held()?.selection ?? state.choice ?? (view?.source ? offered(view, view.source) : null);
    if (!chosen || !ready(scopes.get(handle) ?? null, chosen)) {
      return;
    }
    void run("publishing", "publish", async () => {
      // Readiness is checked again at dispatch; the invocation stays held for a later Retry.
      if (!ready(scopes.get(handle) ?? null, chosen)) {
        return {};
      }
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
      if (result.publisher?.source === "personal") {
        release(invocation.key);
      } else {
        acknowledgeShared(invocation.key, state.options?.pendingPersonal);
      }
      // The confirmation details are a read; its failure must not resend the publish.
      stale ||= result.status === "needs_confirmation";
      return { result, confirmation: null };
    });
  }

  function confirm(handle: object) {
    const { confirmation, result } = state;
    if (!confirmation || !result || !scopes.get(handle)?.personalReady) {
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

  function readView(handle: object): GitHubPublicationView | undefined {
    const facts = scopes.get(handle);
    if (!facts || !current()) {
      return undefined;
    }
    const { shared, personal } = publicationChoices({ ...facts, options: state.options });
    // A held or picked account is shown as captured, even if the offer changed since; otherwise
    // the recorded publisher wins only while it is still available to this viewer.
    const captured = held()?.selection ?? state.choice;
    const source =
      captured?.source ??
      [recordedSource(state.result), "shared" as const, "personal" as const].find(
        (choice) => (choice === "shared" && shared) || (choice === "personal" && personal),
      ) ??
      null;
    return {
      ...facts,
      busy: state.busy,
      options: state.options,
      source,
      account: (() => {
        const sent = captured ?? (source ? offered(facts, source) : null);
        return (sent?.source === "personal" ? sent.account.login : sent?.expected?.login) ?? null;
      })(),
      result: state.result,
      confirmation: state.confirmation,
      error: state.error,
      unconfirmed: held() !== null,
      // An unacknowledged publish keeps its account until its outcome is known.
      select: (choice) => !state.busy && !held() && update({ choice: offered(facts, choice) }),
      publish: () => publish(handle),
      confirm: () => confirm(handle),
      refresh,
      // Decided at the click: a held publish settles only by resending it, and once released
      // (for example by a late rejection seen in a closed pane) Retry reads instead of writing.
      // A My GitHub resend whose workspace is not ready reads instead; status reads stay open.
      retry: () => {
        const replay = held();
        if (
          state.failed !== "read" &&
          replay &&
          ready(scopes.get(handle) ?? null, replay.selection)
        ) {
          publish(handle);
        } else {
          refresh();
        }
      },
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
        view: () => readView(handle),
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
