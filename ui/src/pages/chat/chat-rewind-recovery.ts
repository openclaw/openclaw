import { createSignal } from "solid-js";
import type { SessionsRewindResult } from "../../api/types.ts";
import type { ApplicationContext } from "../../app/context.ts";
import { visibleSessionMatches } from "../../lib/sessions/navigation.ts";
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
  private readonly revision = createSignal(0, { ownedWrite: true });

  begin(state: ChatPageHost, agentId: string | undefined) {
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
    return {
      keep: (result: SessionsRewindResult | undefined) => {
        recovery.kept = result;
      },
      settle: () => {
        clearTimeout(progress);
        recovery.pending -= 1;
        recovery.slow &&= recovery.pending > 0;
        this.publish();
      },
    };
  }

  notice(
    state: ChatPageHost,
    addToDraft: (result: SessionsRewindResult) => void,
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
    const take = () => {
      const current = recovery.kept === result && !recovery.pending;
      if (current) {
        recovery.kept = undefined;
        this.publish();
      }
      return current;
    };
    return {
      status: "kept",
      onAddToDraft: () => {
        if (take()) {
          addToDraft(result);
        }
      },
      onDismiss: take,
    };
  }

  clear(): void {
    this.entries = [];
    this.publish();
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
