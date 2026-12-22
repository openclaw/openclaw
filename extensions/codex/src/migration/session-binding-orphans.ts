import { createHash } from "node:crypto";
import { setImmediate } from "node:timers/promises";
import type {
  PluginDoctorStateMigration,
  PluginDoctorStateMigrationContext,
} from "openclaw/plugin-sdk/runtime-doctor-migrations";
import { asOptionalRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import {
  CODEX_APP_SERVER_BINDING_MAX_ENTRIES,
  CODEX_APP_SERVER_BINDING_NAMESPACE,
} from "../app-server/session-binding-meta.js";

const PAGE_SIZE = 512;
const KEY_PREFIXES = ["session-key:", "session:"] as const;

type MigrationParams = Parameters<PluginDoctorStateMigration["migrateLegacyState"]>[0];
type BindingRow = ReturnType<
  NonNullable<PluginDoctorStateMigrationContext["readPluginStateEntriesInKeyRange"]>
>[number];

type Relocation = { row: BindingRow; identity: string; key: string };

function readStoredSessionId(stored: ReturnType<typeof asOptionalRecord>) {
  return typeof stored?.sessionId === "string" ? stored.sessionId.trim() : "";
}

function readActiveLinkIdentity(row: BindingRow, prefix: (typeof KEY_PREFIXES)[number]) {
  const agentId = row.key.slice(prefix.length).split(":", 1)[0];
  const stored = asOptionalRecord(row.value);
  const sessionId = readStoredSessionId(stored);
  return stored?.state === "active" && agentId && sessionId
    ? `${agentId}\0${sessionId}`
    : undefined;
}

// Destructive repair recognizes only ordinary session ownership. Runtime parsing tolerates
// optional-field damage; that must not erase supervision or lease uncertainty during repair.
function readBindingCandidate(row: BindingRow, prefix: (typeof KEY_PREFIXES)[number]) {
  const identity = /^([a-z0-9][a-z0-9_-]{0,63}):(.+)$/u.exec(row.key.slice(prefix.length));
  if (!identity) {
    return undefined;
  }
  const agentId = identity[1]!;
  const keyIdentity = identity[2]!;
  const stored = asOptionalRecord(row.value);
  const sessionId = readStoredSessionId(stored);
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

async function* iterateOrphanBindingPages(
  { context }: MigrationParams,
  activeLinks: Map<string, number>,
): AsyncGenerator<{ stale: BindingRow[]; recovered: Relocation[] }> {
  const readPage = context.readPluginStateEntriesInKeyRange;
  const readEvidence = context.readSessionIdentityEvidenceBatch;
  if (!readPage || !readEvidence) {
    return;
  }
  for (const prefix of KEY_PREFIXES) {
    let after: string | undefined;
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
      for (const row of rows) {
        const identity = readActiveLinkIdentity(row, prefix);
        if (identity) {
          activeLinks.set(identity, (activeLinks.get(identity) ?? 0) + 1);
        }
      }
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
        const stale: BindingRow[] = [];
        const recovered: Relocation[] = [];
        for (const { row, agentId, sessionId, stable } of candidates) {
          const identity = `${agentId}\0${sessionId}`;
          const owner = evidence.get(identity);
          if (!owner || owner.state === "unknown") {
            continue;
          }
          if (owner.state !== "current") {
            stale.push(row);
            continue;
          }
          if (!stable) {
            continue;
          }
          const digest = createHash("sha256").update(owner.sessionKey).digest("base64url");
          const key = `session-key:${agentId}:${digest}`;
          if (row.key === key) {
            continue;
          }
          const recoveredKey = `agent:${agentId}:recovered:${sessionId}`.toLowerCase();
          if (
            owner.sessionKey.toLowerCase() === recoveredKey &&
            readActiveLinkIdentity(row, prefix)
          ) {
            recovered.push({ row, identity, key });
          } else {
            stale.push(row);
          }
        }
        if (stale.length > 0 || recovered.length > 0) {
          yield { stale, recovered };
        }
      }
      if (rows.length < PAGE_SIZE) {
        break;
      }
      // SQLite work is synchronous; yield so the host's maintenance leases can renew between pages.
      await setImmediate();
    }
  }
}

function selectRestorableLinks(
  { context }: MigrationParams,
  recovered: readonly Relocation[],
  activeLinks: ReadonlyMap<string, number>,
): Relocation[] {
  return recovered.filter(
    ({ identity, key }) =>
      activeLinks.get(identity) === 1 &&
      context.readPluginStateEntriesInKeyRange?.(CODEX_APP_SERVER_BINDING_NAMESPACE, {
        prefix: key,
        limit: 1,
      }).length === 0,
  );
}

export const codexOrphanedSessionBindingMigration: PluginDoctorStateMigration = {
  id: "codex-app-server-orphaned-session-bindings",
  label: "Codex app-server orphaned session bindings",
  doctorOnly: true,
  phase: "after-session-repair",
  // These bindings live in the core-captured shared SQLite store.
  collectBackupResources: () => [],
  async detectLegacyState(params) {
    const activeLinks = new Map<string, number>();
    const recovered: Relocation[] = [];
    let orphaned = false;
    for await (const page of iterateOrphanBindingPages(params, activeLinks)) {
      orphaned ||= page.stale.length > 0;
      recovered.push(...page.recovered);
    }
    const preview = [
      ...(orphaned ? ["- Codex app-server bindings: remove orphaned session ownership"] : []),
      ...(selectRestorableLinks(params, recovered, activeLinks).length > 0
        ? ["- Codex app-server bindings: restore thread links for recovered sessions"]
        : []),
    ];
    return preview.length > 0 ? { preview } : null;
  },
  async migrateLegacyState(params) {
    const remove = params.context.deletePluginStateEntriesIfUnchanged;
    if (!remove) {
      return {
        changes: [],
        warnings: ["Codex session binding repair requires locked SQLite maintenance ownership"],
      };
    }
    let deleted = 0;
    let changed = 0;
    let restored = 0;
    const activeLinks = new Map<string, number>();
    const recovered: Relocation[] = [];
    for await (const page of iterateOrphanBindingPages(params, activeLinks)) {
      recovered.push(...page.recovered);
      if (page.stale.length > 0) {
        const result = remove(CODEX_APP_SERVER_BINDING_NAMESPACE, page.stale);
        deleted += result.deleted;
        changed += result.changed;
      }
    }
    const restorable = selectRestorableLinks(params, recovered, activeLinks);
    if (restorable.length > 0) {
      const store = params.context.openPluginStateKeyedStore({
        namespace: CODEX_APP_SERVER_BINDING_NAMESPACE,
        maxEntries: CODEX_APP_SERVER_BINDING_MAX_ENTRIES,
        overflowPolicy: "reject-new",
      });
      for (const { row, key } of restorable) {
        try {
          if (await store.registerIfAbsent(key, row.value)) {
            restored += 1;
            changed += remove(CODEX_APP_SERVER_BINDING_NAMESPACE, [row]).changed;
          }
        } catch (error) {
          // Value validation can report the same limit code. Only free a slot at capacity.
          if (
            asOptionalRecord(error)?.code !== "PLUGIN_STATE_LIMIT_EXCEEDED" ||
            (await store.count?.()) !== CODEX_APP_SERVER_BINDING_MAX_ENTRIES
          ) {
            throw error;
          }
          const removal = remove(CODEX_APP_SERVER_BINDING_NAMESPACE, [row]);
          changed += removal.changed;
          if (removal.deleted === 0) {
            continue;
          }
          try {
            if (await store.registerIfAbsent(key, row.value)) {
              restored += 1;
              continue;
            }
          } catch (moveError) {
            await store.registerIfAbsent(row.key, row.value);
            throw moveError;
          }
          // A newly occupied destination must not replace either binding.
          if (!(await store.registerIfAbsent(row.key, row.value))) {
            throw new Error("Codex session binding changed during recovery rollback", {
              cause: error,
            });
          }
        }
      }
    }
    return {
      changes: [
        ...(restored > 0
          ? [`Restored ${restored} Codex app-server thread link(s) for recovered sessions`]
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
