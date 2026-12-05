import { AsyncLocalStorage } from "node:async_hooks";
import { isDeepStrictEqual } from "node:util";
import { expectDefined } from "@openclaw/normalization-core";
import { normalizeOptionalLowercaseString } from "@openclaw/normalization-core/string-coerce";
import { containsAsciiControlCharacter } from "@openclaw/normalization-core/string-normalization";
import { sliceUtf16Safe, truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { formatCliCommand } from "../../cli/command-format.js";
import {
  canonicalizeMainSessionAlias,
  resolveAgentMainSessionKey,
} from "../../config/sessions/main-session.js";
import { resolveSessionStorePathCore } from "../../config/sessions/paths.js";
import { loadSessionEntryReadOnlyResultInScope } from "../../config/sessions/session-accessor.sqlite-exact-read.js";
import { resolveSqliteSessionKey } from "../../config/sessions/session-accessor.sqlite-scope-helpers.js";
import {
  captureSessionActorStorageOwner,
  readCapturedSessionActorEntry,
} from "../../config/sessions/session-actor-storage-binding.js";
import { assertSessionEntryCohortScope } from "../../config/sessions/session-entry-cohort-scope.js";
import { captureNativeSessionEntryCurrentRead } from "../../config/sessions/session-entry-current-runtime.js";
import {
  sessionIsolationProfileId,
  type SessionCreatedActor,
} from "../../config/sessions/session-entry-provenance.js";
import { SessionEntryChangedDuringReadError } from "../../config/sessions/session-entry-read-errors.js";
import {
  captureSessionEntryReadScope,
  isNativeSessionEntryRead,
} from "../../config/sessions/session-entry-read-request.js";
import {
  readSessionEntriesFromStoreInWorker,
  withSessionEntryReadOnlyInWorker,
  withSessionEntriesFromStoreInWorker,
  withSessionEntriesFromStoresInWorker,
} from "../../config/sessions/session-entry-read-runtime.js";
import type {
  PreparedSessionEntryWorkerRead,
  SessionEntryCohortReader,
  SessionEntryWorkerRead,
} from "../../config/sessions/session-entry-read-runtime.types.js";
import { assertCapturedSessionEntryReadSource } from "../../config/sessions/session-entry-read-source.js";
import type { CapturedSessionEntryReadSource } from "../../config/sessions/session-entry-read-source.types.js";
import {
  collectSessionEntryLookupKeys,
  normalizeStoreSessionKey,
  resolveSessionEntryCandidates,
} from "../../config/sessions/store-entry.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { shellEscapeBackslash as shellEscapeSingleArg } from "../../shared/shell-quote.js";
import { readAgentConfigEntry } from "../agent-scope-config.js";
import { resolveSessionAgentId } from "../agent-scope.js";
import { auditSandboxToolPolicyBlock, escapeControlCharsVisible } from "../tool-policy-audit.js";
import { resolveSandboxRuntimeSettings } from "./config.js";
import {
  classifyToolAgainstSandboxToolPolicy,
  resolveSandboxToolPolicyForAgent,
} from "./tool-policy.js";
import type {
  SandboxConfig,
  SandboxIsolationSubject,
  SandboxToolPolicyResolved,
  SandboxWorkspaceAccess,
} from "./types.js";

type SandboxRuntimeIsolation =
  | {
      sandboxRequired: false;
      isolationSubject?: never;
      createdActor?: never;
      workspaceAccess?: never;
    }
  | {
      sandboxRequired: true;
      isolationSubject: SandboxIsolationSubject;
      createdActor?: SessionCreatedActor;
      workspaceAccess: SandboxWorkspaceAccess;
    };

/**
 * A run's sandbox requirement, fixed from its own admitted session row. A peer or
 * synthetic classification key without a row cannot drop it.
 */
export type SandboxExecutionGrant = Extract<SandboxRuntimeIsolation, { sandboxRequired: true }>;

export type SandboxRuntimeStatusParams = {
  cfg?: OpenClawConfig;
  sessionKey?: string;
  agentId?: string;
  /** Independent execution identity used for sandbox mode and policy classification. */
  classificationSessionKey?: string;
  classificationAgentId?: string;
  /** Trusted canonical candidate for the classification identity; null means no stored entry. */
  preparedSessionEntry?: Pick<SessionEntry, "sandbox" | "sandboxMode" | "createdActor"> | null;
  /** The run session's required sandbox, prepared from that session's own row. */
  grant?: SandboxExecutionGrant;
};

type SandboxSessionEntry = NonNullable<SandboxRuntimeStatusParams["preparedSessionEntry"]>;
type SandboxSessionRead = { agentId: string; sessionKey: string; storePath: string };
const legacySandboxReader = new AsyncLocalStorage<
  (scope: SandboxSessionRead) => SandboxSessionEntry | undefined
>();

/** Only deprecated synchronous SDK entry points install the compatibility reader. */
export function withLegacySandboxRuntimeStatusReader<T>(
  reader: (scope: SandboxSessionRead) => SandboxSessionEntry | undefined,
  read: () => T,
): T {
  return legacySandboxReader.run(reader, read);
}

export function resolveSandboxRuntimeStatus(params: SandboxRuntimeStatusParams) {
  return resolveSandboxRuntimeStatusForClassification(params);
}

/** Classify an already selected session without reading storage. */
export function resolvePreparedSandboxRuntimeStatus(
  params: SandboxRuntimeStatusParams & { preparedSessionEntry: SandboxSessionEntry | null },
) {
  return resolveSandboxRuntimeStatusForClassification(params);
}

function sandboxGrantOf(status: SandboxRuntimeIsolation): SandboxExecutionGrant | undefined {
  return status.sandboxRequired
    ? {
        sandboxRequired: true,
        isolationSubject: status.isolationSubject,
        createdActor: status.createdActor,
        workspaceAccess: status.workspaceAccess,
      }
    : undefined;
}

/** Build the grant from the run session's own admitted row; undefined when it requires no sandbox. */
export function resolveSessionSandboxGrant(params: {
  cfg?: OpenClawConfig;
  agentId?: string;
  sessionKey: string;
  entry: SandboxSessionEntry | undefined;
}): SandboxExecutionGrant | undefined {
  return sandboxGrantOf(
    resolveSandboxRuntimeStatusForClassification({
      cfg: params.cfg,
      agentId: params.agentId,
      sessionKey: params.sessionKey,
      preparedSessionEntry: params.entry ?? null,
    }),
  );
}

/** Projection owns this row; workspace classification does not need a tool policy. */
export function isOwnedSessionSandboxed(params: {
  cfg: OpenClawConfig;
  agentId: string;
  sessionKey: string;
  preparedSessionEntry: SandboxSessionEntry;
}) {
  return isSandboxed(
    resolveOwnedSandboxClassification({
      ...params,
      classificationAgentId: params.agentId,
      classificationSessionKey: params.sessionKey,
    }),
    params.preparedSessionEntry,
  );
}

export function resolveSandboxRuntimeStatusAsync(params: SandboxRuntimeStatusParams) {
  if (params.preparedSessionEntry !== undefined) {
    return Promise.resolve(resolveSandboxRuntimeStatus(params));
  }
  return withSandboxRuntimeStatusInWorker(
    params,
    { env: process.env, cwd: process.cwd(), assertCurrent() {} },
    async (status) => status,
  );
}

type SandboxStatusRequest = Omit<SandboxRuntimeStatusParams, "preparedSessionEntry">;
type SandboxStatus = ReturnType<typeof resolveSandboxRuntimeStatus>;
type SandboxRowTarget = {
  scope: { agentId: string; sessionKey: string; storePath: string; env: NodeJS.ProcessEnv };
  lookupKeys: string[];
  reader?: SessionEntryCohortReader;
};
/** The rows one status needs, shared by the singular and the batch read. */
type SandboxStatusPlan = {
  request: SandboxStatusRequest;
  classification: ReturnType<typeof resolveSandboxClassification>;
  /** Absent when no session key names a classification row. */
  row?: SandboxRowTarget;
  /** The run session's own row, read when a peer or synthetic key classifies it. */
  own?: SandboxStatusPlan;
};
type SandboxStatusSource<T> = {
  env: NodeJS.ProcessEnv;
  cwd: string;
  assertCurrent: () => void;
  readSource?: CapturedSessionEntryReadSource;
  assertEntryCurrent?: (entry: SessionEntry | undefined) => void;
  reader?: SessionEntryCohortReader;
  /** Select a full-entry consumer for the admitted reader's final synchronous phase. */
  prepareEntryConsumer?: (result: T) => ((entry: SessionEntry | undefined) => void) | undefined;
};

function planSandboxRuntimeStatus(
  request: SandboxStatusRequest,
  source: Pick<SandboxStatusSource<unknown>, "env" | "readSource" | "reader">,
): SandboxStatusPlan {
  const classification = resolveSandboxClassification(request);
  const ownSessionKey = request.sessionKey?.trim();
  const classificationSessionKey = request.classificationSessionKey?.trim();
  const own =
    !request.grant &&
    ownSessionKey &&
    classificationSessionKey &&
    classificationSessionKey !== ownSessionKey
      ? planSandboxRuntimeStatus(
          { cfg: request.cfg, agentId: request.agentId, sessionKey: ownSessionKey },
          { env: source.env },
        )
      : undefined;
  if (!classification.classificationSessionKey) {
    return { request, classification, own };
  }
  const { classificationAgentId: agentId, cfg } = classification;
  const sessionKey = resolveSqliteSessionKey(classification.comparableSessionKey, agentId);
  const reader =
    source.reader?.logicalAgentId === agentId && source.reader.sessionKey === sessionKey
      ? source.reader
      : undefined;
  const storePath =
    source.readSource?.path ??
    (reader && !cfg?.session?.store?.trim()
      ? reader.database.path
      : resolveSessionStorePathCore(cfg?.session?.store, { agentId, env: source.env }));
  return {
    request,
    classification,
    own,
    row: {
      scope: { agentId, sessionKey, storePath, env: source.env },
      lookupKeys: [
        normalizeStoreSessionKey(sessionKey),
        ...collectSessionEntryLookupKeys(sessionKey),
      ],
      reader,
    },
  };
}

function selectSandboxRow(
  row: SandboxRowTarget,
  entries: Parameters<typeof resolveSessionEntryCandidates>[0]["entries"],
) {
  return resolveSessionEntryCandidates({
    entries,
    sessionKey: row.scope.sessionKey,
    canonicalKeys: true,
  }).existing?.entry;
}

function plannedSandboxGrant(plan: SandboxStatusPlan, ownEntry: SessionEntry | undefined) {
  return (
    plan.request.grant ??
    (plan.own &&
      resolveSessionSandboxGrant({
        cfg: plan.own.request.cfg,
        agentId: plan.own.request.agentId,
        sessionKey: plan.own.classification.sessionKey,
        entry: ownEntry,
      }))
  );
}

/** Every planned status applies the run session's own-row grant before classifying. */
function finishSandboxRuntimeStatus(
  plan: SandboxStatusPlan,
  entry: SessionEntry | undefined,
  ownEntry: SessionEntry | undefined,
): SandboxStatus {
  const grant = plannedSandboxGrant(plan, ownEntry);
  return resolveSandboxRuntimeStatusForClassification(
    { ...plan.request, ...(grant ? { grant } : {}), preparedSessionEntry: entry ?? null },
    plan.classification,
  );
}

function readPlannedOwnEntry(
  plan: SandboxStatusPlan,
  source: Pick<SandboxStatusSource<unknown>, "env" | "cwd" | "assertCurrent">,
) {
  return plan.own
    ? withPlannedSandboxStatusInWorker(
        plan.own,
        undefined,
        { env: source.env, cwd: source.cwd, assertCurrent: source.assertCurrent },
        async (_own, entry) => entry,
      )
    : undefined;
}

/** The run session's own required sandbox, kept when a peer or synthetic key classifies its mode. */
export async function resolveRunSessionSandboxGrant(
  request: SandboxStatusRequest,
  source: { env: NodeJS.ProcessEnv; cwd: string; assertCurrent: () => void },
): Promise<SandboxExecutionGrant | undefined> {
  const plan = planSandboxRuntimeStatus(request, source);
  return plannedSandboxGrant(plan, await readPlannedOwnEntry(plan, source));
}

/** Keep the classification read's captured owner alive through one asynchronous policy preparation. */
export async function withSandboxRuntimeStatusInWorker<T>(
  request: SandboxStatusRequest,
  source: SandboxStatusSource<T>,
  consume: (runtime: SandboxStatus) => Promise<T>,
): Promise<T> {
  source.assertCurrent();
  const plan = planSandboxRuntimeStatus(request, source);
  return withPlannedSandboxStatusInWorker(
    plan,
    await readPlannedOwnEntry(plan, source),
    source,
    consume,
  );
}

async function withPlannedSandboxStatusInWorker<T>(
  plan: SandboxStatusPlan,
  ownEntry: SessionEntry | undefined,
  source: SandboxStatusSource<T>,
  consume: (runtime: SandboxStatus, entry: SessionEntry | undefined) => Promise<T>,
): Promise<T> {
  const finish = (entry: SessionEntry | undefined) =>
    finishSandboxRuntimeStatus(plan, entry, ownEntry);
  const prepare = (entry: SessionEntry | undefined) => {
    source.assertCurrent();
    source.assertEntryCurrent?.(entry);
    return consume(finish(entry), entry);
  };
  const { row } = plan;
  if (!row) {
    const result = await prepare(undefined);
    source.assertCurrent();
    return result;
  }
  const assertCurrent = () => {
    source.assertCurrent();
    if (source.readSource && typeof source.readSource.databaseIdentity === "string") {
      assertCapturedSessionEntryReadSource(source.readSource);
    }
  };
  assertCurrent();
  const { scope, reader } = row;
  const memory = captureSessionActorStorageOwner(scope, {
    assertCurrent,
    authorize() {},
  });
  if (memory) {
    const entry = readCapturedSessionActorEntry(memory, scope.sessionKey);
    source.assertEntryCurrent?.(entry);
    const sandbox = finish(entry);
    const result = await consume(sandbox, entry);
    assertCurrent();
    const currentEntry = readCapturedSessionActorEntry(memory, scope.sessionKey);
    source.assertEntryCurrent?.(currentEntry);
    // Policy preparation can await approval; apply its result only under the current policy.
    if (!isDeepStrictEqual(finish(currentEntry), sandbox)) {
      throw new SessionEntryChangedDuringReadError();
    }
    source.prepareEntryConsumer?.(result)?.(currentEntry);
    return result;
  }
  if (reader) {
    const key = assertSessionEntryCohortScope(reader, scope);
    const withClassification = <R>(
      consumeCurrent: (sandbox: SandboxStatus, entry: SessionEntry | undefined) => R,
      includeSnapshots = false,
    ) =>
      reader.withRead(
        { sessionKeys: [key], snapshotFields: includeSnapshots ? undefined : [] },
        assertCurrent,
        (read, assertPrepared) => {
          assertPrepared();
          const entry = read.entries.find((candidate) => candidate.sessionKey === key)?.entry;
          source.assertEntryCurrent?.(entry);
          return consumeCurrent(finish(entry), entry);
        },
      );
    const [sandbox, prepared] = await withClassification(
      (current, entry) => [current, entry] as const,
    );
    assertCurrent();
    reader.assertCurrent();
    const result = await consume(sandbox, prepared);
    const consumeEntry = source.prepareEntryConsumer?.(result);
    // Preparation may await approvals or skills. Publish its result only under
    // a new phase's witness, with the same policy predicates it prepared against.
    return withClassification((current, entry) => {
      if (!isDeepStrictEqual(current, sandbox)) {
        throw new SessionEntryChangedDuringReadError();
      }
      consumeEntry?.(entry);
      return result;
    }, consumeEntry !== undefined);
  }
  if (isNativeSessionEntryRead(scope, scope.agentId)) {
    return withSessionEntryReadOnlyInWorker(scope, assertCurrent, async (read) => {
      if (!read.ok) {
        throw read.error;
      }
      return prepare(read.value);
    });
  }
  // Exact reads validate selected foreign row bytes without requiring a listing's writer proof.
  return withSessionEntriesFromStoreInWorker(
    { ...scope, sessionKeys: row.lookupKeys, projection: "exact" },
    async (read) => {
      assertCurrent();
      const result = await prepare(selectSandboxRow(row, read.result.entries));
      assertCurrent();
      read.assertCurrent();
      return result;
    },
  );
}

/** Classifies several requests from one ordered read: durable rows are read after every store is admitted. */
export async function resolveSandboxRuntimeStatusesInWorker(
  requests: readonly SandboxStatusRequest[],
  source: { env: NodeJS.ProcessEnv; assertCurrent: () => void },
): Promise<SandboxStatus[]> {
  source.assertCurrent();
  const inputs: Array<SessionEntryWorkerRead & { sessionKeys: string[] }> = [];
  type ReadRow = (reads: readonly PreparedSessionEntryWorkerRead[]) => SessionEntry | undefined;
  // Memory and native rows stay out of the inputs: a memory owner there turns ordering off.
  const planRead = (row: SandboxRowTarget | undefined): ReadRow => {
    if (!row) {
      return () => undefined;
    }
    const memory = captureSessionActorStorageOwner(row.scope, {
      assertCurrent: source.assertCurrent,
      authorize() {},
    });
    if (memory) {
      return () => readCapturedSessionActorEntry(memory, row.scope.sessionKey);
    }
    const { scope } = captureSessionEntryReadScope(row.scope);
    if (isNativeSessionEntryRead(scope, scope.agentId)) {
      const native = captureNativeSessionEntryCurrentRead(scope);
      return () => {
        native.assertSourceCurrent();
        const read = loadSessionEntryReadOnlyResultInScope(scope);
        if (!read.ok) {
          throw read.error;
        }
        native.assertSourceCurrent();
        return read.value;
      };
    }
    const { agentId, storePath } = row.scope;
    let index = inputs.findIndex(
      (input) => input.agentId === agentId && input.storePath === storePath,
    );
    if (index < 0) {
      index =
        inputs.push({ agentId, storePath, env: scope.env, sessionKeys: [], projection: "exact" }) -
        1;
    }
    expectDefined(inputs[index], "sandbox session read").sessionKeys.push(...row.lookupKeys);
    return (reads) =>
      selectSandboxRow(row, expectDefined(reads[index], "sandbox session read").result.entries);
  };
  const finishers = requests.map((request) => {
    const plan = planSandboxRuntimeStatus(request, source);
    const read = planRead(plan.row);
    const readOwn = planRead(plan.own?.row);
    return (reads: readonly PreparedSessionEntryWorkerRead[]) =>
      finishSandboxRuntimeStatus(plan, read(reads), readOwn(reads));
  });
  return withSessionEntriesFromStoresInWorker(
    inputs,
    (reads) => {
      source.assertCurrent();
      const statuses = finishers.map((finish) => finish(reads));
      source.assertCurrent();
      for (const read of reads) {
        read.assertCurrent();
      }
      return statuses;
    },
    { ordered: true },
  );
}

/** Classifies durable canonical keys without admitting the same store once per session. */
export async function resolveSandboxRuntimeStatusesForPersistedSessions(
  requests: readonly {
    cfg: OpenClawConfig;
    agentId: string;
    sessionKeys: readonly string[];
    env: NodeJS.ProcessEnv;
  }[],
) {
  const results = await Promise.all(
    requests.map(async (params) =>
      params.sessionKeys.length === 0
        ? { entries: [] }
        : readSessionEntriesFromStoreInWorker({
            agentId: params.agentId,
            env: params.env,
            storePath: resolveSessionStorePathCore(params.cfg.session?.store, {
              agentId: params.agentId,
              env: params.env,
            }),
            projection: "list" as const,
            sessionKeys: params.sessionKeys.map((sessionKey) =>
              canonicalizeMainSessionAlias({ ...params, sessionKey }),
            ),
          }),
    ),
  );
  return requests.map((params, index) => {
    const result = expectDefined(results[index], "sandbox session read result");
    const byKey = new Map(result.entries.map(({ sessionKey, entry }) => [sessionKey, entry]));
    // Retained or removed entries still need the configured mode classification.
    return params.sessionKeys.map((sessionKey) => {
      const classification = resolveSandboxClassification({ ...params, sessionKey });
      return resolveSandboxRuntimeStatusForClassification(
        {
          ...params,
          sessionKey,
          preparedSessionEntry: byKey.get(classification.comparableSessionKey) ?? null,
        },
        classification,
      );
    });
  });
}

function resolveSandboxClassification(params: SandboxRuntimeStatusParams) {
  const sessionKey = params.sessionKey?.trim() ?? "";
  const agentId = resolveSessionAgentId({
    sessionKey,
    config: params.cfg,
    agentId: params.agentId,
  });
  const classificationSessionKey = params.classificationSessionKey?.trim() || sessionKey;
  const classificationAgentId = resolveSessionAgentId({
    sessionKey: classificationSessionKey,
    config: params.cfg,
    agentId: params.classificationAgentId,
    // Reuse the owner only for this session; independent targets still need their own identity.
    fallbackAgentId: classificationSessionKey === sessionKey ? agentId : undefined,
  });
  return resolveOwnedSandboxClassification({
    cfg: params.cfg,
    sessionKey,
    agentId,
    classificationSessionKey,
    classificationAgentId,
  });
}

function resolveOwnedSandboxClassification(params: {
  cfg?: OpenClawConfig;
  sessionKey: string;
  agentId: string;
  classificationSessionKey: string;
  classificationAgentId: string;
}) {
  const { cfg, sessionKey, agentId, classificationSessionKey, classificationAgentId } = params;
  const sandboxCfg = resolveSandboxRuntimeSettings(
    cfg?.agents?.defaults?.sandbox,
    cfg ? readAgentConfigEntry(cfg, classificationAgentId)?.sandbox : undefined,
  );
  const mainSessionKey =
    cfg?.session?.scope === "global"
      ? "global"
      : resolveAgentMainSessionKey({ cfg, agentId: classificationAgentId });
  const comparableSessionKey = canonicalizeMainSessionAlias({
    cfg,
    agentId: classificationAgentId,
    sessionKey: resolveSqliteSessionKey(classificationSessionKey, classificationAgentId),
  });
  return {
    sessionKey,
    agentId,
    classificationSessionKey,
    classificationAgentId,
    cfg,
    sandboxCfg,
    mainSessionKey,
    comparableSessionKey,
  };
}

function readLegacySandboxSession(scope: SandboxSessionRead) {
  const reader = legacySandboxReader.getStore();
  if (!reader) {
    throw new Error("Sandbox session policy requires asynchronous preparation");
  }
  return reader(scope);
}

function resolveSandboxRuntimeStatusForClassification(
  params: SandboxRuntimeStatusParams,
  classification = resolveSandboxClassification(params),
): {
  agentId: string;
  sessionKey: string;
  classificationAgentId: string;
  classificationSessionKey: string;
  mainSessionKey: string;
  mode: SandboxConfig["mode"];
  sandboxed: boolean;
  toolPolicy: SandboxToolPolicyResolved;
} & SandboxRuntimeIsolation {
  const {
    sessionKey,
    agentId,
    classificationSessionKey,
    classificationAgentId,
    cfg,
    sandboxCfg,
    mainSessionKey,
    comparableSessionKey,
  } = classification;
  const privateSource =
    params.preparedSessionEntry === undefined && classificationSessionKey
      ? captureSessionActorStorageOwner(
          {
            agentId: classificationAgentId,
            sessionKey: comparableSessionKey,
            storePath: cfg?.session?.store
              ? resolveSessionStorePathCore(cfg.session.store, { agentId: classificationAgentId })
              : undefined,
          },
          { assertCurrent() {}, authorize() {} },
        )
      : undefined;
  // Memory policy comes from the selected owner, including acknowledged absence.
  // Creation owns this immutable requirement; current callers and agent mode cannot relax it.
  const session = privateSource
    ? {
        existing: readCapturedSessionActorEntry(privateSource, comparableSessionKey),
        normalizedKey: comparableSessionKey,
      }
    : params.preparedSessionEntry !== undefined
      ? { existing: params.preparedSessionEntry ?? undefined, normalizedKey: comparableSessionKey }
      : classificationSessionKey
        ? {
            existing: readLegacySandboxSession({
              agentId: classificationAgentId,
              sessionKey: comparableSessionKey,
              storePath: resolveSessionStorePathCore(cfg?.session?.store, {
                agentId: classificationAgentId,
              }),
            }),
            normalizedKey: comparableSessionKey,
          }
        : undefined;
  const sandboxRequired = session?.existing?.sandbox === "required";
  const profileId = sessionIsolationProfileId(session?.existing?.createdActor)?.trim();
  const isolation: SandboxRuntimeIsolation = params.grant
    ? params.grant
    : sandboxRequired
      ? {
          sandboxRequired: true,
          createdActor: session.existing?.createdActor,
          isolationSubject: profileId
            ? { kind: "profile", profileId }
            : { kind: "session", sessionKey: session.normalizedKey },
          workspaceAccess: sandboxCfg.workspaceAccess === "rw" ? "ro" : sandboxCfg.workspaceAccess,
        }
      : { sandboxRequired: false };
  return {
    agentId,
    sessionKey,
    classificationAgentId,
    classificationSessionKey,
    mainSessionKey,
    mode: sandboxCfg.mode,
    ...isolation,
    sandboxed: params.grant !== undefined || isSandboxed(classification, session?.existing),
    toolPolicy: resolveSandboxToolPolicyForAgent(cfg, classificationAgentId),
  };
}

function isSandboxed(
  {
    classificationSessionKey,
    comparableSessionKey,
    mainSessionKey,
    sandboxCfg,
  }: ReturnType<typeof resolveSandboxClassification>,
  entry: SandboxSessionEntry | undefined,
): boolean {
  return (
    Boolean(classificationSessionKey) &&
    (entry?.sandbox === "required" ||
      (entry?.sandboxMode !== "off" &&
        sandboxCfg.mode !== "off" &&
        (sandboxCfg.mode === "all" || comparableSessionKey.trim() !== mainSessionKey.trim())))
  );
}

function redactSessionKey(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) {
    return "(unknown)";
  }
  if (trimmed.length <= 12) {
    return "(redacted)";
  }
  return `${escapeControlCharsVisible(truncateUtf16Safe(trimmed, 6))}…${escapeControlCharsVisible(sliceUtf16Safe(trimmed, -6))}`;
}

export function formatSandboxToolPolicyBlockedMessage(params: {
  cfg?: OpenClawConfig;
  sessionKey?: string;
  agentId?: string;
  toolName: string;
  audit?: boolean;
  preparedRuntimeStatus: ReturnType<typeof resolveSandboxRuntimeStatus>;
}): string | undefined {
  const tool = normalizeOptionalLowercaseString(params.toolName);
  if (!tool) {
    return undefined;
  }

  const runtime = params.preparedRuntimeStatus;
  if (!runtime.sandboxed) {
    return undefined;
  }

  const { blockedByDeny, blockedByAllow } = classifyToolAgainstSandboxToolPolicy(
    tool,
    runtime.toolPolicy,
  );
  if (!blockedByDeny && !blockedByAllow) {
    return undefined;
  }

  const blockingSource = blockedByDeny
    ? runtime.toolPolicy.sources.deny
    : runtime.toolPolicy.sources.allow;
  if (params.audit === true) {
    // Audit only on actual enforcement paths; explain/status calls can format without side effects.
    auditSandboxToolPolicyBlock({
      toolName: tool,
      ruleType: blockedByDeny ? "deny" : "allow",
      ruleSource: blockingSource.source,
      configKey: blockingSource.key,
      policy: runtime.toolPolicy,
      mode: runtime.mode,
    });
  }

  const reasons: string[] = [];
  const fixes: string[] = [];
  if (blockedByDeny) {
    reasons.push("deny list");
    fixes.push(`Remove "${tool}" from ${runtime.toolPolicy.sources.deny.key}.`);
  }
  if (blockedByAllow) {
    reasons.push("allow list");
    fixes.push(
      `Add "${tool}" to ${runtime.toolPolicy.sources.allow.key} (or set it to [] to allow all).`,
    );
  }

  const lines: string[] = [];
  lines.push(`Tool "${tool}" blocked by sandbox tool policy (mode=${runtime.mode}).`);
  lines.push(`Session: ${redactSessionKey(runtime.sessionKey)}`);
  lines.push(`Reason: ${reasons.join(" + ")}`);
  lines.push("Fix:");
  lines.push(
    runtime.sandboxRequired
      ? "- This session requires a sandbox; create a new session under an authorized role."
      : "- agents.defaults.sandbox.mode=off (disable sandbox)",
  );
  for (const fix of fixes) {
    lines.push(`- ${fix}`);
  }
  if (runtime.mode === "non-main" && !runtime.sandboxRequired) {
    lines.push("- Use the agent main session instead of a non-main session.");
  }
  const explainCommand =
    runtime.sessionKey && !containsAsciiControlCharacter(runtime.sessionKey)
      ? `openclaw sandbox explain --session ${shellEscapeSingleArg(runtime.sessionKey)} --agent ${runtime.agentId}`
      : `openclaw sandbox explain --agent ${runtime.agentId}`;
  lines.push(`- See: ${formatCliCommand(explainCommand)}`);

  return lines.join("\n");
}
