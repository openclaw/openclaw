import { createHash } from "node:crypto";
import { setImmediate } from "node:timers/promises";
import type {
  PluginDoctorStateMigration,
  PluginDoctorStateMigrationContext,
} from "openclaw/plugin-sdk/runtime-doctor-migrations";
import { asOptionalRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { CODEX_APP_SERVER_BINDING_NAMESPACE } from "../app-server/session-binding-meta.js";

const PAGE_SIZE = 512;
const KEY_PREFIXES = ["session-key:", "session:"] as const;

type MigrationParams = Parameters<PluginDoctorStateMigration["migrateLegacyState"]>[0];
type BindingRow = ReturnType<
  NonNullable<PluginDoctorStateMigrationContext["readPluginStateEntriesInKeyRange"]>
>[number];

function readBindingCandidate(row: BindingRow, prefix: (typeof KEY_PREFIXES)[number]) {
  const identity = /^([a-z0-9][a-z0-9_-]{0,63}):(.+)$/u.exec(row.key.slice(prefix.length));
  if (!identity) {
    return undefined;
  }
  const agentId = identity[1]!;
  const keyIdentity = identity[2]!;
  const stored = asOptionalRecord(row.value);
  const sessionId = typeof stored?.sessionId === "string" ? stored.sessionId.trim() : "";
  const stable = prefix === "session-key:";
  if (
    !stored ||
    stored.version !== 1 ||
    !sessionId ||
    (stable ? !/^[A-Za-z0-9_-]{43}$/u.test(keyIdentity) : sessionId !== keyIdentity)
  ) {
    return undefined;
  }
  if (stored.state === "cleared") {
    if (stored.binding !== undefined || (stored.retired !== undefined && stored.retired !== true)) {
      return undefined;
    }
  } else if (stored.state === "active") {
    const binding = asOptionalRecord(stored.binding);
    if (
      !binding ||
      typeof binding.threadId !== "string" ||
      !binding.threadId.trim() ||
      typeof binding.cwd !== "string" ||
      binding.connectionScope !== undefined ||
      binding.supervisionSourceThreadId !== undefined ||
      binding.pendingSupervisionBranch !== undefined ||
      stored.retired !== undefined
    ) {
      return undefined;
    }
  } else {
    return undefined;
  }
  if (stored.lease !== undefined) {
    const lease = asOptionalRecord(stored.lease);
    if (
      !lease ||
      typeof lease.token !== "string" ||
      !lease.token.trim() ||
      typeof lease.expiresAt !== "number" ||
      !Number.isFinite(lease.expiresAt) ||
      lease.expiresAt > Date.now()
    ) {
      return undefined;
    }
  }
  return { row, agentId, sessionId, stable };
}

type BindingRekey = {
  entry: BindingRow;
  key: string;
};

type BindingPlan = {
  remove: BindingRow[];
  rekey: BindingRekey[];
};

async function* iterateOrphanBindingPages({
  context,
}: MigrationParams): AsyncGenerator<BindingPlan> {
  const readPage = context.readPluginStateEntriesInKeyRange;
  const readEvidence = context.readSessionIdentityEvidenceBatch;
  if (!readPage || !readEvidence) {
    return;
  }
  for (const prefix of KEY_PREFIXES) {
    let after: string | undefined;
    const rekeyed = new Set<string>();
    while (true) {
      const rows = readPage(CODEX_APP_SERVER_BINDING_NAMESPACE, {
        prefix,
        ...(after ? { after } : {}),
        limit: PAGE_SIZE,
      });
      if (rows.length === 0) {
        break;
      }
      after = rows.at(-1)?.key;
      const candidates = rows.flatMap((row) => {
        const candidate = readBindingCandidate(row, prefix);
        return candidate ? [candidate] : [];
      });
      if (candidates.length > 0) {
        const identities = new Map(
          candidates.map(({ agentId, sessionId }) => [
            `${agentId}\0${sessionId}`,
            { agentId, sessionId },
          ]),
        );
        const evidence = new Map(
          (await readEvidence([...identities.values()])).map((owner) => [
            `${owner.agentId}\0${owner.sessionId}`,
            owner,
          ]),
        );
        const remove: BindingRow[] = [];
        const rekey: BindingPlan["rekey"] = [];
        for (const { row, agentId, sessionId, stable } of candidates) {
          const owner = evidence.get(`${agentId}\0${sessionId}`);
          if (!owner || owner.state === "unknown") {
            continue;
          }
          if (owner.state !== "current") {
            remove.push(row);
            continue;
          }
          if (!stable) {
            continue;
          }
          const digest = createHash("sha256").update(owner.sessionKey).digest("base64url");
          const targetKey = `session-key:${agentId}:${digest}`;
          if (row.key === targetKey) {
            continue;
          }
          // A recovered session keeps the same session ID under a new key. Move the
          // stored link to that key so the runtime binding lookup finds it again.
          const [target] = readPage(CODEX_APP_SERVER_BINDING_NAMESPACE, {
            prefix: targetKey,
            limit: 1,
          });
          if (target?.key === targetKey || rekeyed.has(targetKey)) {
            // Never overwrite a row that already owns the recovered key.
            continue;
          }
          rekeyed.add(targetKey);
          rekey.push({ entry: row, key: targetKey });
        }
        if (remove.length > 0 || rekey.length > 0) {
          yield { remove, rekey };
        }
      }
      if (rows.length < PAGE_SIZE) {
        break;
      }
      await setImmediate();
    }
  }
}

export const codexOrphanedSessionBindingMigration: PluginDoctorStateMigration = {
  id: "codex-app-server-orphaned-session-bindings",
  label: "Codex app-server orphaned session bindings",
  doctorOnly: true,
  phase: "after-session-repair",
  collectBackupResources: () => [],
  async detectLegacyState(params) {
    for await (const plan of iterateOrphanBindingPages(params)) {
      const preview: string[] = [];
      if (plan.rekey.length > 0) {
        preview.push(
          "- Codex app-server bindings: restore session ownership under recovered session keys",
        );
      }
      if (plan.remove.length > 0) {
        preview.push("- Codex app-server bindings: remove orphaned session ownership");
      }
      return { preview };
    }
    return null;
  },
  async migrateLegacyState(params) {
    const remove = params.context.deletePluginStateEntriesIfUnchanged;
    const move = params.context.movePluginStateEntriesIfUnchanged;
    if (!remove || !move) {
      return {
        changes: [],
        warnings: ["Codex session binding repair requires locked SQLite maintenance ownership"],
      };
    }
    let deleted = 0;
    let changed = 0;
    let restored = 0;
    for await (const plan of iterateOrphanBindingPages(params)) {
      const rekeyed = new Set(plan.rekey.map((item) => item.entry.key));
      const removals = plan.remove.filter((row) => !rekeyed.has(row.key));
      if (plan.rekey.length > 0) {
        const result = move(
          CODEX_APP_SERVER_BINDING_NAMESPACE,
          plan.rekey.map((item) => ({ source: item.entry, targetKey: item.key })),
        );
        restored += result.moved;
        changed += result.changed;
      }
      if (removals.length > 0) {
        const result = remove(CODEX_APP_SERVER_BINDING_NAMESPACE, removals);
        deleted += result.deleted;
        changed += result.changed;
      }
    }
    return {
      changes: [
        ...(restored > 0
          ? [
              `Restored ${restored} Codex app-server session binding(s) under recovered session keys`,
            ]
          : []),
        ...(deleted > 0 ? [`Removed ${deleted} orphaned Codex app-server session binding(s)`] : []),
      ],
      warnings:
        changed > 0
          ? [`Preserved ${changed} Codex app-server session binding(s) changed during repair`]
          : [],
    };
  },
};
