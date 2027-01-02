import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import { createSignal } from "solid-js";
import type { SessionsRewindResult } from "../../api/types.ts";
import type { ApplicationContext } from "../../app/context.ts";
import { visibleSessionMatches } from "../../lib/sessions/navigation.ts";
import { uiSessionEventMatches } from "../../lib/sessions/session-key.ts";
import { readSessionChangedEvent } from "../../lib/sessions/session-row-reconcile.ts";
import type { ChatPageHost } from "./chat-state-host.ts";

const REWIND_PROGRESS_DELAY_MS = 500;

type RewindRecovery = {
  client: ChatPageHost["client"];
  sessionKey: string;
  agentId: string | undefined;
  pending: number;
  slow: boolean;
  kept?: SessionsRewindResult;
};

export type ChatRewindNotice =
  | { status: "pending" }
  | { status: "kept"; onAddToDraft: () => void; onDismiss: () => void };

class ChatRewindRecoveries {
  private entries: RewindRecovery[] = [];
  private stopGateway?: () => void;
  private readonly revision = createSignal(0, { ownedWrite: true });

  begin(gateway: ApplicationContext["gateway"], state: ChatPageHost, agentId: string | undefined) {
    this.stopGateway ??= this.followGateway(gateway);
    const { client, sessionKey } = state;
    let entry = this.find(state);
    if (!entry) {
      entry = { client, sessionKey, agentId, pending: 0, slow: false };
      this.entries = [
        ...this.entries.filter((other) => other.client === client && (other.kept || other.pending)),
        entry,
      ];
    }
    const recovery = entry;
    recovery.pending += 1;
    const progress = setTimeout(() => {
      recovery.slow = true;
      this.publish();
    }, REWIND_PROGRESS_DELAY_MS);
    this.publish();
    let settled = false;
    const settle = () => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(progress);
      recovery.pending -= 1;
      recovery.slow &&= recovery.pending > 0;
      this.publish();
    };
    return {
      complete: (kept?: SessionsRewindResult) => {
        recovery.kept = kept;
        settle();
      },
      settle,
    };
  }

  notice(
    state: ChatPageHost,
    addToDraft: (result: SessionsRewindResult) => boolean,
  ): ChatRewindNotice | undefined {
    this.revision[0]();
    const recovery = this.find(state);
    if (recovery?.pending) {
      return recovery.slow ? { status: "pending" } : undefined;
    }
    const result = recovery?.kept;
    if (!recovery || !result) {
      return undefined;
    }
    const isCurrent = () => recovery.kept === result && !recovery.pending;
    const retire = () => {
      if (isCurrent()) {
        recovery.kept = undefined;
        this.publish();
      }
    };
    return {
      status: "kept",
      onAddToDraft: () => {
        if (isCurrent() && addToDraft(result)) {
          retire();
        }
      },
      onDismiss: retire,
    };
  }

  clear(): void {
    this.stopGateway?.();
    this.stopGateway = undefined;
    this.keepEntries([]);
  }

  private followGateway(gateway: ApplicationContext["gateway"]): () => void {
    const stopConnection = gateway.subscribe(({ phase }) => {
      if (phase !== "connected") {
        this.keepEntries([]);
      }
    });
    const stopEvents = gateway.subscribeEvents((event) => {
      if (event.event === "sessions.changed") {
        this.retireChangedSession(gateway, event.payload);
      }
    });
    return () => {
      stopConnection();
      stopEvents();
    };
  }

  private keepEntries(entries: RewindRecovery[]): void {
    if (entries.length !== this.entries.length) {
      this.entries = entries;
      this.publish();
    }
  }

  private retireChangedSession(gateway: ApplicationContext["gateway"], payload: unknown): void {
    const reason = asNullableRecord(payload)?.reason;
    const changed = readSessionChangedEvent(payload);
    if (!changed && reason === "update") {
      this.keepEntries([]);
      return;
    }
    if (!changed || (reason !== "reset" && reason !== "new" && reason !== "delete")) {
      return;
    }
    const { hello } = gateway.snapshot;
    this.keepEntries(
      this.entries.filter(
        ({ sessionKey, agentId }) =>
          !uiSessionEventMatches(
            { hello, assistantAgentId: agentId, sessionKey },
            changed.key,
            changed.agentId,
          ),
      ),
    );
  }

  private find(state: ChatPageHost): RewindRecovery | undefined {
    return this.entries.find(
      ({ client, sessionKey, agentId }) =>
        client === state.client && visibleSessionMatches(state, sessionKey, agentId),
    );
  }

  private publish(): void {
    this.revision[1]((previous) => previous + 1);
  }
}

const recoveriesByContext = new WeakMap<ApplicationContext, Map<string, ChatRewindRecoveries>>();

export function rewindRecoveriesForPane(
  context: ApplicationContext,
  paneId: string,
): ChatRewindRecoveries {
  let byPane = recoveriesByContext.get(context);
  if (!byPane) {
    byPane = new Map();
    recoveriesByContext.set(context, byPane);
  }
  let recoveries = byPane.get(paneId);
  if (!recoveries) {
    recoveries = new ChatRewindRecoveries();
    byPane.set(paneId, recoveries);
  }
  return recoveries;
}

export function clearRewindRecoveries(context: ApplicationContext, paneId: string): void {
  const byPane = recoveriesByContext.get(context);
  byPane?.get(paneId)?.clear();
  byPane?.delete(paneId);
}
