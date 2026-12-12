import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import { listAgentEntriesWithSource } from "../agents/agent-roster.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { parseToolsBySenderTypedKey } from "../config/types.tools.js";
import type { SecurityAuditFinding } from "./audit.types.js";

function* mutableToolsBySenderKeys(
  value: unknown,
  path: string,
  isAccountRoot = true,
): Generator<string> {
  const record = asNullableRecord(value);
  if (!record) {
    return;
  }
  for (const [key, child] of Object.entries(record)) {
    if (key === "toolsBySender") {
      const policies = asNullableRecord(child);
      for (const senderKey of Object.keys(policies ?? {})) {
        const typed = parseToolsBySenderTypedKey(senderKey);
        if (typed?.type === "name" || typed?.type === "username") {
          yield `${path}.toolsBySender`;
        }
      }
      continue;
    }
    // Account roots are audited separately; a nested room named accounts is not.
    if (isAccountRoot && key === "accounts") {
      continue;
    }
    yield* mutableToolsBySenderKeys(child, `${path}.${key}`, false);
  }
}

export function collectMutableToolsBySenderFindings(params: {
  value: unknown;
  path: string;
  checkId: string;
  title: string;
}): SecurityAuditFinding[] {
  const mutableToolKeys = [...mutableToolsBySenderKeys(params.value, params.path)];
  if (mutableToolKeys.length === 0) {
    return [];
  }
  const uniqueScopes = [...new Set(mutableToolKeys)];
  return [
    {
      checkId: params.checkId,
      severity: "warn",
      title: params.title,
      detail: `${mutableToolKeys.length} toolsBySender ${mutableToolKeys.length === 1 ? "entry" : "entries"} in ${uniqueScopes
        .slice(0, 3)
        .join(
          ", ",
        )}${uniqueScopes.length > 3 ? ", …" : ""} match mutable username:/name: sender attributes. Because group members can change their display names or handles, another sender could select that tool policy override.`,
      remediation:
        "Prefer stable id: keys in toolsBySender, especially for entries that grant extra tools or override group deny rules.",
    },
  ];
}

export function collectGlobalAndAgentToolsBySenderFindings(
  cfg: OpenClawConfig,
): SecurityAuditFinding[] {
  const scopes = [
    { path: "tools", value: { toolsBySender: cfg.tools?.toolsBySender } },
    ...listAgentEntriesWithSource(cfg).map(({ entry, source }) => ({
      path:
        source.kind === "entries"
          ? `agents.entries.${source.key}.tools`
          : `agents.list.${source.index}.tools`,
      value: { toolsBySender: entry.tools?.toolsBySender },
    })),
  ];
  return scopes.flatMap(({ path, value }) =>
    collectMutableToolsBySenderFindings({
      value,
      path,
      checkId: "tools.toolsBySender.mutable_entries",
      title: `${path}.toolsBySender uses mutable sender keys`,
    }),
  );
}
