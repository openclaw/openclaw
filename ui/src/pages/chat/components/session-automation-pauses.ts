import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { CronCompactJob } from "../../../api/types.ts";
import { gatewayPresentationScope } from "../../../app/gateway-presentation-scope.ts";
import type { ApplicationGateway } from "../../../app/gateway.ts";
import { resolveUiConversationIdentity } from "../../../lib/sessions/session-key.ts";

type PauseReceipt = { configRevision: string; updatedAtMs: number };
type Session = ReturnType<typeof resolveUiConversationIdentity>;
type Group = Map<string, PauseReceipt>;
const histories = new WeakMap<ReturnType<typeof gatewayPresentationScope>, Map<string, Group>>();
const observed = new WeakSet<ApplicationGateway>();

function sessionKey(source: ApplicationGateway, identity: Session) {
  return JSON.stringify([source.snapshot.selfUser?.id, identity.agentId, identity.sessionKey]);
}

function clearsSessionPauses(reason: unknown) {
  return reason === "archive" || reason === "delete" || reason === "reset";
}

function observeResets(source: ApplicationGateway) {
  if (observed.has(source)) {
    return;
  }
  observed.add(source);
  source.subscribeEvents(({ event, payload }) => {
    if (
      event !== "sessions.changed" ||
      !isRecord(payload) ||
      !clearsSessionPauses(payload.reason)
    ) {
      return;
    }
    const sessions = histories.get(gatewayPresentationScope(source));
    if (!sessions?.size) {
      return;
    }
    if (typeof payload.sessionKey !== "string" || !payload.sessionKey) {
      sessions.clear();
      return;
    }
    const identity = resolveUiConversationIdentity(
      source.snapshot,
      payload.sessionKey,
      typeof payload.agentId === "string" ? payload.agentId : undefined,
    );
    sessions.delete(sessionKey(source, identity));
  });
}

export function sessionPauses(source: ApplicationGateway, identity: Session) {
  const scope = gatewayPresentationScope(source);
  const key = sessionKey(source, identity);
  const sessions = histories.get(scope) ?? new Map<string, Group>();
  histories.set(scope, sessions);
  const jobs = () => sessions.get(key);
  const forget = (id: string) => {
    const group = jobs();
    if (group?.delete(id) && group.size === 0) {
      sessions.delete(key);
    }
  };
  return {
    jobs,
    forget,
    begin() {
      observeResets(source);
      const group = jobs() ?? new Map<string, PauseReceipt>();
      sessions.set(key, group);
      return {
        remember(id: string, paused: PauseReceipt) {
          group.set(id, paused);
        },
        finish() {
          if (!group.size && jobs() === group) {
            sessions.delete(key);
          }
        },
      };
    },
    reconcile(rows: readonly CronCompactJob[]) {
      const group = jobs();
      if (!group) {
        return;
      }
      for (const job of rows) {
        const saved = group.get(job.id);
        if (saved && (job.enabled || job.autoDisabled || saved.updatedAtMs !== job.updatedAtMs)) {
          forget(job.id);
        }
      }
    },
  };
}
