import type { ControlUiHost } from "openclaw/plugin-sdk/control-ui";
import type { VisitorInventory } from "./admin.js";
import type { VisitorInviteDetails, VisitorRevokeDetails } from "./tool-results.js";

type Recovery = {
  message: string;
  grantId?: string;
  phase: "refresh" | "locate" | "ready";
};

type Completion =
  | { kind: "invitation"; result: VisitorInviteDetails }
  | { kind: "revocation"; notice: string }
  | { kind: "rejected"; message: string; reason?: "ambiguous_grant" }
  | { kind: "uncertain" };

type Cancellation = {
  outcome: VisitorRevokeDetails["outcome"];
  stop: VisitorRevokeDetails["stop"]["status"];
  recovery?: string;
};

export type VisitorOperationState = {
  pending: boolean;
  completion?: Completion;
  recovery?: Recovery;
};

export type VisitorOperations = ReturnType<typeof createVisitorOperations>;

export function visitorAdminAvailable(host: ControlUiHost) {
  return !host.signal.aborted && host.connection.canAdmin;
}

function rejectedMutation(error: unknown): { reason?: "ambiguous_grant" } | undefined {
  if (!(error instanceof Error) || !("details" in error)) {
    return;
  }
  const details = error.details;
  if (
    details === null ||
    typeof details !== "object" ||
    !("mutationAccepted" in details) ||
    details.mutationAccepted !== false
  ) {
    return;
  }
  return "reason" in details && details.reason === "ambiguous_grant"
    ? { reason: "ambiguous_grant" }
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
      if (!current() || state.pending || (cursor && state.recovery?.phase === "refresh")) {
        return false;
      }
      if (!cursor && state.recovery) {
        publish({ ...state, recovery: { ...state.recovery, phase: "refresh" } });
      }
      return true;
    },
    observePage(page: VisitorInventory, cursor?: string) {
      const recovery = state.recovery;
      if (!current() || state.pending || !recovery || (cursor && recovery.phase === "ready")) {
        return;
      }
      const found = recovery.grantId && page.grants.some((row) => row.grantId === recovery.grantId);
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
    }): Promise<Completion | undefined> {
      if (!current() || !host.connection.connected || state.pending || state.recovery) {
        return;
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
          return;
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
              phase: "refresh",
            },
          });
          return completion;
        }
      }
      if (current()) {
        publish({ pending: false, completion });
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
