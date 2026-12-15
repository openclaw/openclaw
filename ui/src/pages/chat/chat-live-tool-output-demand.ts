import { createTranscriptMemo } from "./components/chat-transcript-memo.ts";
import { resolveChatSnapshotKey } from "./session-snapshot-key.ts";

type OutputDemandHost = Parameters<typeof resolveChatSnapshotKey>[0] & {
  sessionKey?: string;
  connectionEpoch?: number;
  settings?: { chatInlineCommands?: boolean; gatewayUrl?: string | null };
  inlineCommandPresentation?: unknown;
};

const groupedDemand = new WeakMap<OutputDemandHost, Map<string, number>>();
const readers = createTranscriptMemo<() => (() => void) | undefined>();

function scopeKey(host: OutputDemandHost, sessionKey: string) {
  return JSON.stringify([
    host.connectionEpoch,
    sessionKey,
    resolveChatSnapshotKey(host, { sessionKey }),
  ]);
}

export function groupedToolOutputReader(
  host: OutputDemandHost & { sessionKey: string },
  sync: () => void,
) {
  const key = scopeKey(host, host.sessionKey);
  return readers(host, [key, host.client], () => {
    const client = host.client;
    const current = () => client === host.client && key === scopeKey(host, host.sessionKey);
    let scheduled = false;
    const change = (delta: number) => {
      const before = requestsLiveToolOutput(host);
      const demand = groupedDemand.get(host) ?? new Map<string, number>();
      const count = (demand.get(key) ?? 0) + delta;
      if (count) {
        groupedDemand.set(host, demand.set(key, count));
      } else {
        demand.delete(key);
        if (!demand.size) {
          groupedDemand.delete(host);
        }
      }
      if (!scheduled && current() && requestsLiveToolOutput(host) !== before) {
        scheduled = true;
        queueMicrotask(() => {
          scheduled = false;
          if (current() && requestsLiveToolOutput(host) !== before) {
            sync();
          }
        });
      }
    };
    return () => {
      if (!current()) {
        return undefined;
      }
      change(1);
      return () => change(-1);
    };
  });
}

export function requestsLiveToolOutput(host: OutputDemandHost): boolean {
  return (
    (host.settings?.chatInlineCommands === true && host.inlineCommandPresentation !== undefined) ||
    Boolean(host.sessionKey && groupedDemand.get(host)?.has(scopeKey(host, host.sessionKey)))
  );
}
