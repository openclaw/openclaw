import { parseAgentSessionKey } from "../../routing/session-key.js";

export type SessionEntryKeySelection =
  | { kind: "exact"; keys: readonly string[] }
  | { kind: "segment"; segment: string }
  | { kind: "agent-rest"; rests: readonly string[] }
  | { kind: "agent-namespace"; namespace: string };

export function matchesSessionEntryKey(key: string, selection: SessionEntryKeySelection): boolean {
  switch (selection.kind) {
    case "exact":
      return selection.keys.includes(key);
    case "segment": {
      const segment = `:${selection.segment.toLowerCase()}`;
      const foldedKey = key.toLowerCase();
      return foldedKey.endsWith(segment) || foldedKey.includes(`${segment}:`);
    }
    case "agent-rest": {
      const rest = parseAgentSessionKey(key)?.rest;
      return rest !== undefined && selection.rests.includes(rest);
    }
    case "agent-namespace":
      return parseAgentSessionKey(key)?.rest.startsWith(`${selection.namespace}:`) ?? false;
  }
}
