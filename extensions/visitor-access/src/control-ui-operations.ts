import type { ControlUiHost } from "openclaw/plugin-sdk/control-ui";
import type { VisitorInventory } from "./admin.js";
import type { VisitorInviteDetails, VisitorRevokeDetails } from "./tool-results.js";
import type { VisitorRecipient } from "./visitor-input.js";

type Recovery = {
  message: string;
  grantId?: string;
  selectedRecipient?: VisitorRecipient;
  phase: "refresh" | "locate" | "ready";
};

export type VisitorMutationRejection = {
  kind: "rejected";
  message: string;
  reason?: "ambiguous_grant" | "stale_grant";
};

type Completion =
  | { kind: "invitation"; result: VisitorInviteDetails }
  | { kind: "revocation"; notice: string }
  | VisitorMutationRejection
  | { kind: "uncertain" };

type Cancellation = {
  outcome: VisitorRevokeDetails["outcome"];
  stop: VisitorRevokeDetails["stop"]["status"];
  recovery?: string;
};

export type VisitorOperationState = {
  pending: boolean;
  completion?: Exclude<Completion, VisitorMutationRejection> | { kind: "rejected" };
  recovery?: Recovery;
  refreshRequired?: boolean;
};

export type VisitorOperations = ReturnType<typeof createVisitorOperations>;

export function visitorAdminAvailable(host: ControlUiHost) {
  return !host.signal.aborted && host.connection.canAdmin;
}

function rejectedMutation(error: unknown): Pick<VisitorMutationRejection, "reason"> | undefined {
  if (!(error instanceof Error) || !("details" in error)) {
    return undefined;
  }
  const details = error.details;
  if (
    details === null ||
    typeof details !== "object" ||
    !("mutationAccepted" in details) ||
    details.mutationAccepted !== false
  ) {
    return undefined;
  }
  return "reason" in details &&
    (details.reason === "ambiguous_grant" || details.reason === "stale_grant")
    ? { reason: details.reason }
    : {};
}

export function createVisitorOperations(host: ControlUiHost) {
  let disposed = false;
  let state: VisitorOperationState = { pending: false };
  const listeners = new Set<() => void>();
  const current = () => !disposed && visitorAdminAvailable(host);
  const publish = (next: VisitorOperationState) => {
    state = next;
    for (const listener of listeners) {
      listener();
    }
  };
  return {
    get state() {
      return state;
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    beginAction() {
      if (
        !current() ||
        !host.connection.connected ||
        state.pending ||
        state.refreshRequired ||
        (state.recovery && state.recovery.phase !== "ready")
      ) {
        return false;
      }
      if (state.recovery || state.completion?.kind === "rejected") {
        publish({ pending: false });
      }
      return true;
    },
    beginScan(cursor?: string) {
      if (
        !current() ||
        state.pending ||
        (cursor && (state.refreshRequired || state.recovery?.phase === "refresh"))
      ) {
        return false;
      }
      if (!cursor && state.recovery) {
        publish({ ...state, recovery: { ...state.recovery, phase: "refresh" } });
      }
      return true;
    },
    observePage(page: VisitorInventory, cursor?: string) {
      if (!current() || state.pending) {
        return;
      }
      if (!cursor && state.refreshRequired) {
        publish({ ...state, refreshRequired: false });
      }
      const recovery = state.recovery;
      if (!recovery || (cursor && recovery.phase === "ready")) {
        return;
      }
      const recipient = recovery.selectedRecipient;
      const found =
        recovery.grantId &&
        page.grants.some(
          (row) =>
            row.grantId === recovery.grantId &&
            (!recipient ||
              ("email" in recipient
                ? row.email === recipient.email
                : row.githubAccountId === recipient.githubAccountId)),
        );
      publish({
        ...state,
        recovery: { ...recovery, phase: found || !page.nextCursor ? "ready" : "locate" },
      });
    },
    async run(request: {
      action: "invite" | "renew" | "revoke";
      params: Record<string, unknown>;
      label: string;
      grantId?: string;
      selectedRecipient?: VisitorRecipient;
    }): Promise<Completion | undefined> {
      if (
        !current() ||
        !host.connection.connected ||
        state.pending ||
        state.recovery ||
        state.refreshRequired
      ) {
        return undefined;
      }
      publish({ pending: true });
      let completion: Completion;
      try {
        if (request.action === "revoke") {
          const result = await host.request<Cancellation>(
            "visitor-access.admin.revoke",
            request.params,
          );
          completion = {
            kind: "revocation",
            notice:
              result.outcome === "not_found"
                ? "Invitation already absent."
                : result.stop === "unconfirmed"
                  ? "Invitation revoked. " + result.recovery
                  : "Invitation revoked.",
          };
        } else {
          const result = await host.request<VisitorInviteDetails>(
            "visitor-access.admin." + request.action,
            request.params,
          );
          completion = { kind: "invitation", result };
        }
      } catch (error) {
        if (!current()) {
          return undefined;
        }
        const message = error instanceof Error ? host.redact(error.message) : "";
        const rejected = rejectedMutation(error);
        if (rejected) {
          completion = { kind: "rejected", message, ...rejected };
        } else {
          completion = { kind: "uncertain" };
          publish({
            pending: false,
            completion,
            recovery: {
              message:
                "The operation outcome could not be confirmed for " +
                request.label +
                ". Review the visitor list before trying again. " +
                message,
              ...(request.grantId ? { grantId: request.grantId } : {}),
              ...(request.selectedRecipient
                ? { selectedRecipient: request.selectedRecipient }
                : {}),
              phase: "refresh",
            },
          });
          return completion;
        }
      }
      if (current()) {
        publish({
          pending: false,
          completion: completion.kind === "rejected" ? { kind: "rejected" } : completion,
          ...(completion.kind === "rejected" && completion.reason === "stale_grant"
            ? { refreshRequired: true }
            : {}),
        });
        return completion;
      }
      return undefined;
    },
    dispose() {
      disposed = true;
      state = { pending: false };
      listeners.clear();
    },
  };
}
