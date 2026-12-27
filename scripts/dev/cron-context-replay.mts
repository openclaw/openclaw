import { chmod, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import JSON5 from "json5";
import { GATEWAY_OWNER_PROFILE_ID } from "../../packages/gateway-protocol/src/schema/user-profile-constants.js";
import { tryResolveAmbientOwnerAgentId } from "../../src/agents/agent-scope-config.js";
import { isRuntimeToolAllowed } from "../../src/agents/tool-policy-match.js";
import type { OpenClawConfig } from "../../src/config/types.openclaw.js";
import {
  CRON_AGENT_SELECTION_REQUIRED_MESSAGE,
  tryResolveCronJobEffectiveAgentId,
} from "../../src/cron/agent-id.js";
import {
  assembleScheduledAdmissionFacts,
  parentRowFactsFromEntry,
  scheduledParentOf,
} from "../../src/cron/execution-context-admission.js";
import {
  compareScheduledDecisions,
  type ScheduledDivergence,
} from "../../src/cron/execution-context-projection.js";
import {
  replayScheduledContextFixture,
  type ScheduledContextFixture,
} from "../../src/cron/execution-context.fixtures.test-support.js";
import {
  buildScheduledExecutionContext,
  resolveScheduledRequester,
  type ScheduledAdmissionFacts,
} from "../../src/cron/execution-context.js";
import { resolveCronSessionTargetSessionKey } from "../../src/cron/session-target.js";
import { resolveCronRunToolsAllow } from "../../src/cron/tools-allow.js";
import type { CronStoredJob } from "../../src/cron/types.js";
import { isNamedOperatorRoleEnforcementEnabled } from "../../src/gateway/operator-role-enforcement.js";
import {
  decodeGatewayOperatorRecoverySource,
  type OperatorRunRecoverySnapshot,
} from "../../src/gateway/operator-run-recovery-source.codec.js";

type Args = { stateDir: string; configPath?: string; json: boolean; emitFixtures?: string };

function parseArgs(argv: string[]): Args {
  const args: Args = { stateDir: path.join(homedir(), ".openclaw"), json: false };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    const value = () => {
      const next = argv[index + 1];
      if (!next) {
        throw new Error(`${flag} needs a value`);
      }
      index += 1;
      return next;
    };
    if (flag === "--state-dir") {
      args.stateDir = value();
    } else if (flag === "--config") {
      args.configPath = value();
    } else if (flag === "--json") {
      args.json = true;
    } else if (flag === "--emit-fixtures") {
      args.emitFixtures = value();
    } else {
      throw new Error(`unknown flag ${flag}`);
    }
  }
  return args;
}

async function exists(file: string) {
  return stat(file).then(
    () => true,
    () => false,
  );
}

async function copyDatabase(source: string, target: string) {
  const db = new DatabaseSync(source, { readOnly: true });
  try {
    await backup(db, target);
  } finally {
    db.close();
  }
  return new DatabaseSync(target, { readOnly: true });
}

type ReplayRow = {
  job: string;
  agentId: string;
  enabled: boolean;
  principal: string;
  placement?: string;
  ownerCheck: "checked" | "unverified" | "not-needed";
  divergence: ScheduledDivergence;
};

function runSessionKeyFor(job: CronStoredJob, agentId: string) {
  return (
    resolveCronSessionTargetSessionKey(job.sessionTarget) ??
    `agent:${agentId}:cron:${job.id}:run:replay`
  );
}

type ParentRow = NonNullable<ScheduledAdmissionFacts["parentRow"]>;

type RecoveryPrincipal = NonNullable<OperatorRunRecoverySnapshot["openclawIdPrincipal"]>;

function anonymizePrincipal(principal: RecoveryPrincipal): RecoveryPrincipal {
  const peerKey = `iroh:${"00".repeat(32)}`;
  const listing = (ownerDevice: string | undefined) => ({
    clawId: "claw-1",
    rootPub: "root-1",
    listedSeq: 1,
    ...(ownerDevice ? { ownerDevice: "owner-device-1" } : {}),
  });
  if (principal.kind === "node") {
    return { kind: "node", peerKey, authority: listing(principal.authority.ownerDevice) };
  }
  const authority =
    "v" in principal.authority
      ? { v: 2 as const, clawId: "claw-1", generation: "generation-1", grantId: "grant-1" }
      : listing(principal.authority.ownerDevice);
  return principal.kind === "member"
    ? { kind: "member", accountId: "account-1", role: principal.role, peerKey, authority }
    : { kind: "owner", peerKey, authority };
}

function anonymizeOperatorSource(
  operatorSource: NonNullable<CronStoredJob["operatorSource"]>,
  agentId: string,
  key: (value: string) => string,
): CronStoredJob["operatorSource"] {
  let source;
  try {
    source = decodeGatewayOperatorRecoverySource(operatorSource.source);
  } catch {
    return { source: { version: 1 }, executionRevision: "execution-1" } as never;
  }
  if (source.kind === "channel") {
    return {
      executionRevision: "execution-1",
      source: {
        version: 1,
        kind: "channel",
        agentId: source.agentId === agentId ? "main" : "other",
        sessionKey: key(source.sessionKey),
        sessionId: "parent-session",
        ...(source.lifecycleRevision ? { lifecycleRevision: "rev-1" } : {}),
        sourceRunId: "source-run",
        snapshot: {
          reference: { version: 1, id: "00000000-0000-4000-8000-000000000001" },
          profileId: "profile-1",
          scopes: [...source.snapshot.scopes],
        },
      },
    };
  }
  const { snapshot } = source;
  const principal = snapshot.openclawIdPrincipal;
  const fixtureBase = {
    profileId: "profile-1",
    ...(principal ? { openclawIdPrincipal: anonymizePrincipal(principal) } : {}),
    scopes: [...snapshot.scopes],
    assignedRole: snapshot.assignedRole === null ? null : "role",
    githubLogin: null,
    grant: null,
    aliasBindingIds: [],
  };
  const fixtureSnapshot =
    snapshot.sourceIngress === "principal"
      ? {
          ...fixtureBase,
          sourceIngress: "principal" as const,
          ingress: {
            pluginId: "plugin-1",
            audienceId: "audience-1",
            recoveryId: "issuance-1",
          },
          controlUiAdmin: false as const,
          localOperator: false as const,
        }
      : {
          ...fixtureBase,
          authPolicy: {
            generation: "" as const,
            grantGeneration: "generation",
            role: "operator" as const,
            authMethod: snapshot.authPolicy.authMethod,
          },
          controlUiAdmin: snapshot.controlUiAdmin,
          localOperator: snapshot.localOperator,
          sourceIngress: snapshot.sourceIngress,
        };
  const shared = {
    version: 1 as const,
    agentId: source.agentId === agentId ? "main" : "other",
    sourceRunId: "source-run",
    snapshot: fixtureSnapshot,
  };
  return {
    executionRevision: "execution-1",
    source:
      source.kind === "gateway"
        ? { ...shared, kind: "gateway" }
        : {
            ...shared,
            sessionKey: key(source.sessionKey),
            sessionId: "parent-session",
            ...(source.lifecycleRevision ? { lifecycleRevision: "rev-1" } : {}),
          },
  };
}

export function anonymizeParentRow(
  row: ParentRow | undefined,
  job: CronStoredJob,
): ParentRow | undefined {
  if (!row || row.missing) {
    return row;
  }
  const source = job.operatorSource
    ? decodeGatewayOperatorRecoverySource(job.operatorSource.source)
    : undefined;
  const link = source && source.kind !== "gateway" ? source : job.sourceConversation;
  const worktreePath = "/work/parent/worktree";
  return {
    sessionId: row.sessionId === link?.sessionId ? "parent-session" : "replaced-session",
    ...(row.lifecycleRevision
      ? { lifecycleRevision: row.lifecycleRevision === link?.lifecycleRevision ? "rev-1" : "rev-2" }
      : {}),
    archived: row.archived,
    sandboxRequired: row.sandboxRequired,
    ...(row.workspaceDir ? { workspaceDir: "/work/parent" } : {}),
    ...(row.cwd ? { cwd: row.cwd === row.worktree?.path ? worktreePath : "/work/parent/cwd" } : {}),
    ...(row.worktree ? { worktree: { path: worktreePath } } : {}),
  };
}

function anonymizeAgentToolsAllow(toolsAllow: string[]): string[] {
  if (toolsAllow.length <= 5) {
    return toolsAllow;
  }
  return isRuntimeToolAllowed("automations", toolsAllow) ? ["read", "automations"] : ["read"];
}

function anonymizePayload(payload: CronStoredJob["payload"]): CronStoredJob["payload"] {
  const tools = {
    ...("toolsAllow" in payload && payload.toolsAllow
      ? { toolsAllow: [...payload.toolsAllow] }
      : {}),
    ...("toolsAllowIsDefault" in payload && payload.toolsAllowIsDefault !== undefined
      ? { toolsAllowIsDefault: payload.toolsAllowIsDefault }
      : {}),
  };
  if (payload.kind === "agentTurn") {
    return {
      kind: "agentTurn",
      message: "fixture",
      ...tools,
      ...(tools.toolsAllow ? { toolsAllow: anonymizeAgentToolsAllow(tools.toolsAllow) } : {}),
      ...(payload.externalContentSource
        ? { externalContentSource: payload.externalContentSource }
        : {}),
    };
  }
  if (payload.kind === "script") {
    return { kind: "script", script: "return null", ...tools };
  }
  if (payload.kind === "systemEvent") {
    return { kind: "systemEvent", text: "fixture", ...tools };
  }
  return { kind: "command", argv: ["true"] };
}

export function anonymize(job: CronStoredJob, agentId: string, index: number): CronStoredJob {
  const keys = new Map<string, string>();
  const key = (value: string) => {
    if (!keys.has(value)) {
      keys.set(value, `agent:main:dashboard:session-${keys.size + 1}`);
    }
    return keys.get(value) as string;
  };
  const channelRequester = job.toolsAllowProvenance?.channelRequester;
  const target = resolveCronSessionTargetSessionKey(job.sessionTarget);
  return {
    id: `fixture-job-${index}`,
    agentId: "main",
    name: `fixture ${index}`,
    enabled: job.enabled,
    createdAtMs: 0,
    updatedAtMs: 0,
    schedule: { kind: "every", everyMs: 60_000 },
    sessionTarget: target ? `session:${key(target)}` : job.sessionTarget,
    wakeMode: "now",
    payload: anonymizePayload(job.payload),
    delivery: { mode: "none" },
    state: {},
    ...(job.trigger?.script.trim()
      ? {
          trigger: {
            script: "return null",
            ...(job.trigger.once !== undefined ? { once: job.trigger.once } : {}),
          },
        }
      : {}),
    ...(job.runtimeAuthority
      ? {
          runtimeAuthority: {
            version: 1,
            runtimeId: job.runtimeAuthority.runtimeId,
            namespace: job.runtimeAuthority.namespace,
            payload: {},
          },
        }
      : {}),
    ...(job.runtimeAuthorityRecoveryRequired ? { runtimeAuthorityRecoveryRequired: true } : {}),
    ...(job.owner
      ? {
          owner: {
            agentId: "main",
            ...(job.owner.sessionKey ? { sessionKey: key(job.owner.sessionKey) } : {}),
            ...(job.owner.accountId ? { accountId: "default" } : {}),
          },
        }
      : {}),
    ...(job.scheduledToolPolicy
      ? {
          scheduledToolPolicy:
            job.scheduledToolPolicy.mode === "account"
              ? {
                  version: 1,
                  mode: "account",
                  ownerSessionKey: key(job.scheduledToolPolicy.ownerSessionKey),
                  ownerAccountId: "default",
                }
              : job.scheduledToolPolicy,
        }
      : {}),
    ...(job.operatorSource
      ? { operatorSource: anonymizeOperatorSource(job.operatorSource, agentId, key) }
      : {}),
    ...(job.sourceConversation
      ? {
          sourceConversation: {
            sessionKey: key(job.sourceConversation.sessionKey),
            sessionId: "parent-session",
            ...(job.sourceConversation.lifecycleRevision ? { lifecycleRevision: "rev-1" } : {}),
          },
        }
      : {}),
    ...(job.createdActor?.type === "human" && job.createdActor.source === "profile"
      ? { createdActor: { type: "human", source: "profile", id: "profile-1" } }
      : {}),
    ...(job.toolsAllowProvenance
      ? {
          toolsAllowProvenance: {
            version: 1,
            source: "final-executable-surface",
            ...(job.toolsAllowProvenance.callerOrigin
              ? { callerOrigin: job.toolsAllowProvenance.callerOrigin }
              : {}),
            ...(channelRequester
              ? {
                  channelRequester: {
                    version: 1,
                    channel: channelRequester.channel,
                    accountId: "default",
                    senderId: "sender-1",
                  },
                }
              : {}),
          },
        }
      : {}),
  } as CronStoredJob;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const stateDb = path.join(args.stateDir, "state", "openclaw.sqlite");
  const configPath = args.configPath ?? path.join(args.stateDir, "openclaw.json");
  const cfg: OpenClawConfig = (await exists(configPath))
    ? (JSON5.parse(await readFile(configPath, "utf8")) as OpenClawConfig)
    : {};
  const workDir = await mkdtemp(path.join(tmpdir(), "cron-context-replay-"));
  await chmod(workDir, 0o700);
  const opened: DatabaseSync[] = [];
  try {
    const state = await copyDatabase(stateDb, path.join(workDir, "state.sqlite"));
    opened.push(state);
    const agentsDir = path.join(args.stateDir, "agents");
    const agentDbs = new Map<string, DatabaseSync>();
    for (const agentId of await readdir(agentsDir).catch(() => [])) {
      const source = path.join(agentsDir, agentId, "agent", "openclaw-agent.sqlite");
      if (await exists(source)) {
        const db = await copyDatabase(source, path.join(workDir, `agent-${agentId}.sqlite`));
        opened.push(db);
        agentDbs.set(agentId, db);
      }
    }
    const profiles = new Map(
      (
        state.prepare("select id, merged_into from user_profiles").all() as Array<{
          id: string;
          merged_into: string | null;
        }>
      ).map((row) => [row.id, row.merged_into]),
    );
    const jobs = (
      state.prepare("select job_json from cron_jobs").all() as Array<{ job_json: string }>
    ).map((row) => JSON.parse(row.job_json) as CronStoredJob);
    const rows: ReplayRow[] = [];
    const fixtures = new Map<string, ScheduledContextFixture>();
    for (const job of jobs) {
      if (job.sessionTarget === "main") {
        continue;
      }
      const agentId = tryResolveCronJobEffectiveAgentId(job, tryResolveAmbientOwnerAgentId(cfg));
      if (!agentId) {
        rows.push({
          job: job.name || job.id,
          agentId: "(unresolved)",
          enabled: job.enabled,
          principal: "fail",
          ownerCheck: "not-needed",
          divergence: {
            status: "fail",
            labels: {},
            changes: [],
            reason: CRON_AGENT_SELECTION_REQUIRED_MESSAGE,
          },
        });
        continue;
      }
      const runSessionKey = runSessionKeyFor(job, agentId);
      const parent = scheduledParentOf(job, agentId);
      let parentRow;
      if (parent) {
        const node = agentDbs
          .get(parent.agentId)
          ?.prepare("select entry_json, archived_at from session_nodes where session_key = ?")
          .get(parent.sessionKey) as { entry_json: string; archived_at: number | null } | undefined;
        const entry = node
          ? {
              ...JSON.parse(node.entry_json),
              ...(node.archived_at ? { archivedAt: node.archived_at } : {}),
            }
          : undefined;
        parentRow = parentRowFactsFromEntry(entry);
      }
      const requester = resolveScheduledRequester(job);
      let owner: boolean | undefined;
      let ownerCheck: ReplayRow["ownerCheck"] = "not-needed";
      if (parentRow) {
        if (requester.kind === "profile") {
          owner =
            profiles.has(requester.profileId) &&
            !profiles.get(requester.profileId) &&
            (!isNamedOperatorRoleEnforcementEnabled(cfg) ||
              requester.profileId === GATEWAY_OWNER_PROFILE_ID);
          ownerCheck = "checked";
        } else if (requester.kind === "unknown") {
          owner = false;
          ownerCheck = "checked";
        } else {
          owner = false;
          ownerCheck = "unverified";
        }
      }
      const facts = assembleScheduledAdmissionFacts(
        {
          cfg,
          job,
          trigger: "cron",
          runId: "replay",
          agentId,
          runSessionKey,
          toolsAllow: resolveCronRunToolsAllow(job),
        },
        parentRow,
        owner,
      );
      const result = buildScheduledExecutionContext(job, facts);
      const divergence = compareScheduledDecisions(job, facts, result);
      rows.push({
        job: job.name || job.id,
        agentId,
        enabled: job.enabled,
        principal: result.status === "ready" ? result.facts.principal.kind : result.status,
        ...(result.status === "ready" ? { placement: result.facts.placement } : {}),
        ownerCheck,
        divergence,
      });
      if (args.emitFixtures) {
        const fixtureJob = anonymize(job, agentId, fixtures.size + 1);
        const fixtureParentRow = anonymizeParentRow(parentRow, job);
        const shapeKey = JSON.stringify({
          ...fixtureJob,
          id: "",
          name: "",
          parentRow: fixtureParentRow,
          owner,
        });
        if (![...fixtures.keys()].includes(shapeKey)) {
          fixtures.set(shapeKey, {
            job: fixtureJob,
            ...(fixtureParentRow ? { parentRow: fixtureParentRow } : {}),
            ...(owner !== undefined ? { owner } : {}),
          });
        }
      }
    }
    const totals: Record<string, number> = {};
    for (const row of rows) {
      const labels = new Set(Object.values(row.divergence.labels));
      for (const label of labels.size > 0 ? labels : new Set([row.divergence.status])) {
        totals[label] = (totals[label] ?? 0) + 1;
      }
    }
    if (args.json) {
      process.stdout.write(`${JSON.stringify({ totals, rows }, null, 2)}\n`);
    } else {
      process.stdout.write(`jobs replayed: ${rows.length} (main-session jobs skipped)\n`);
      process.stdout.write(`jobs per label: ${JSON.stringify(totals)}\n`);
      for (const row of rows) {
        const changes = row.divergence.changes
          .map((change) => `${change.field}=${change.label}`)
          .join(", ");
        process.stdout.write(
          `- ${row.enabled ? "[on] " : "[off]"} ${row.job}: ${row.principal}${row.placement ? `/${row.placement}` : ""} ` +
            `${row.divergence.status}${row.divergence.reason ? ` (${row.divergence.reason})` : ""}` +
            `${changes ? ` | ${changes}` : ""}${row.ownerCheck === "unverified" ? " | owner check unverified" : ""}\n`,
        );
      }
    }
    if (args.emitFixtures) {
      const pinned = [...fixtures.values()];
      for (const fixture of pinned) {
        fixture.expected = replayScheduledContextFixture(fixture);
      }
      await writeFile(args.emitFixtures, `${JSON.stringify(pinned, null, 2)}\n`, {
        mode: 0o600,
      });
      process.stderr.write(`wrote ${fixtures.size} job shapes to ${args.emitFixtures}\n`);
    }
  } finally {
    for (const db of opened) {
      db.close();
    }
    await rm(workDir, { recursive: true, force: true });
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  await main();
}
