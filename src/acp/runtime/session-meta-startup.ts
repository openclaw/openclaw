import { AgentSelectionRequiredError, listAgentIds } from "../../agents/agent-scope-config.js";
import { SessionStoreMigrationRequiredError } from "../../config/sessions/migration-required.js";
import { resolveSessionStorePathCore } from "../../config/sessions/paths.js";
import {
  resolveSqliteReadScope,
  toDatabaseOptions,
} from "../../config/sessions/session-accessor.sqlite-scope.js";
import { withSessionEntryReadOnlyInWorker } from "../../config/sessions/session-entry-read-runtime.js";
import {
  resolveConfiguredAgentDatabaseCandidatePaths,
  type SessionStoreTarget,
} from "../../config/sessions/targets.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import {
  listAgentDatabaseAdmissionRefusals,
  readAgentDatabaseAdmissionRefusal,
} from "../../state/agent-database-admission.js";
import type { OpenClawAgentDatabaseOptions } from "../../state/openclaw-agent-db.js";
import {
  createOpenClawAgentDatabasePathMatcher,
  resolveOpenClawAgentSqlitePath,
} from "../../state/openclaw-agent-db.paths.js";
import { executeExistingOpenClawStateRead } from "../../state/openclaw-state-db-readonly.js";
import { readTrial, resolvePrefix } from "../../update/store.js";
import { acpSessionRowMatchesEntry, buildAcpDatabaseSessionKey } from "./session-meta-keys.js";
import { legacyAcpSessionKeyCandidates } from "./session-meta-migration-keys.js";
import { resolveSessionStorePathForAcp } from "./session-meta-store.js";

function migrationRequired(source: string): never {
  throw new SessionStoreMigrationRequiredError(
    `ACP metadata requires offline migration at ${source}. Stop the Gateway and run "openclaw doctor --fix" against the same state/config before starting OpenClaw.`,
  );
}

/** Initial boot defers isolated stores; live readmission checks only its physical store. */
export async function assertAcpSessionKeysMigratedForStartup(
  cfg: OpenClawConfig,
  env: NodeJS.ProcessEnv,
  admittedAgentIds: readonly string[],
  admittedDatabase: OpenClawAgentDatabaseOptions | undefined,
  assertCurrent: (() => void) | undefined,
  excludeTarget: (target: SessionStoreTarget) => boolean,
): Promise<void> {
  assertCurrent?.();
  const result = await executeExistingOpenClawStateRead({ env }, { type: "acpSessions.list" });
  assertCurrent?.();
  if (!result) {
    return;
  }
  const trialPhase = (await readTrial(resolvePrefix(env)))?.phase;
  const candidateAgentIds = [...new Set([...listAgentIds(cfg), ...admittedAgentIds])];
  const admittedPath = admittedDatabase
    ? resolveOpenClawAgentSqlitePath(admittedDatabase)
    : undefined;
  // Historical ACP rows do not admit retired stores. Keep physical shared stores
  // in scope, and let the admission owner's refusals defer configured stores.
  const configuredPaths = resolveConfiguredAgentDatabaseCandidatePaths(cfg, { env });
  const refusedPaths = admittedDatabase
    ? []
    : listAgentDatabaseAdmissionRefusals({ env }).flatMap(
        ({ agentId }) => readAgentDatabaseAdmissionRefusal(agentId, { env })?.paths ?? [],
      );
  const matchesPath = createOpenClawAgentDatabasePathMatcher();
  const candidatePath = (agentId: string, storePath: string, sessionKey: string) =>
    resolveOpenClawAgentSqlitePath(
      toDatabaseOptions(resolveSqliteReadScope({ agentId, storePath, sessionKey, env })),
    );
  const ownsPath = (agentId: string, storePath: string, sessionKey: string) => {
    const pathname = candidatePath(agentId, storePath, sessionKey);
    if (!configuredPaths.some((configuredPath) => matchesPath(pathname, configuredPath))) {
      return false;
    }
    return admittedPath === undefined
      ? !refusedPaths.some((refusedPath) => matchesPath(pathname, refusedPath)) &&
          (trialPhase === "trial" || !readAgentDatabaseAdmissionRefusal(agentId, { env }))
      : matchesPath(pathname, admittedPath);
  };
  for (const row of result.rows) {
    const identities = legacyAcpSessionKeyCandidates(row.session_key, candidateAgentIds);
    const candidates: Array<{
      owner: ReturnType<typeof resolveSessionStorePathForAcp>;
      ownerRecorded: boolean;
      local: boolean;
    }> = [];
    for (const identity of identities) {
      // Historical explicit ACP owners can outlive their roster entry and schema.
      if (
        excludeTarget({
          agentId: identity.agentId,
          storePath: resolveSessionStorePathCore(cfg.session?.store, {
            agentId: identity.agentId,
            env,
          }),
        })
      ) {
        continue;
      }
      let owner: ReturnType<typeof resolveSessionStorePathForAcp>;
      try {
        owner = resolveSessionStorePathForAcp({
          cfg,
          env,
          sessionKey: identity.storeSessionKey,
          agentId: identity.agentId,
        });
      } catch (error) {
        if (!(error instanceof AgentSelectionRequiredError)) {
          throw error;
        }
        const storePath = resolveSessionStorePathCore(cfg.session?.store, {
          agentId: identity.agentId,
          env,
        });
        if (identity.ownerRecorded && ownsPath(identity.agentId, storePath, "")) {
          migrationRequired(`unresolved shared ACP owner ${JSON.stringify(row.session_key)}`);
        }
        continue;
      }
      candidates.push({
        owner,
        ownerRecorded: identity.ownerRecorded,
        local: ownsPath(owner.agentId, owner.storePath, owner.storeSessionKey),
      });
    }
    for (const candidate of candidates) {
      if (!candidate.local) {
        continue;
      }
      if (
        candidate.ownerRecorded &&
        buildAcpDatabaseSessionKey(candidate.owner.storeSessionKey, candidate.owner.agentId) ===
          row.session_key
      ) {
        continue;
      }
      // Doctor retains unbound historical rows. Only a current binding needs
      // migration; runtime never consumes these noncanonical rows directly.
      const { owner } = candidate;
      await withSessionEntryReadOnlyInWorker(
        {
          agentId: owner.agentId,
          storePath: owner.storePath,
          env,
          sessionKey: owner.storeSessionKey,
        },
        () => assertCurrent?.(),
        async (read) => {
          if (!read.ok) {
            migrationRequired(`unreadable ACP candidate store ${JSON.stringify(owner.storePath)}`);
          }
          if (read.value && acpSessionRowMatchesEntry(row, read.value)) {
            migrationRequired(`historical ACP key ${JSON.stringify(row.session_key)}`);
          }
        },
      );
      assertCurrent?.();
    }
  }
  if (!matchesPath.isCurrent()) {
    throw new Error("ACP session store ownership changed during startup; retry admission.");
  }
}

/** Refuse the startup scan's finding after legacy repair and canonical admission. */
export function assertEmbeddedAcpMetadataMigratedForStartup(
  options: OpenClawAgentDatabaseOptions,
  sessionKey: string | undefined,
): void {
  if (sessionKey !== undefined) {
    migrationRequired(
      `agent ${JSON.stringify(options.agentId)} session ${JSON.stringify(sessionKey)}`,
    );
  }
}
