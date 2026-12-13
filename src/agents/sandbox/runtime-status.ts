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
import { resolveSqliteSessionKey } from "../../config/sessions/session-accessor.sqlite-scope-helpers.js";
import {
  captureSessionActorStorageOwner,
  readCapturedSessionActorEntry,
} from "../../config/sessions/session-actor-storage-binding.js";
import { assertSessionEntryCohortScope } from "../../config/sessions/session-entry-cohort-scope.js";
import {
  sessionIsolationProfileId,
  type SessionCreatedActor,
} from "../../config/sessions/session-entry-provenance.js";
import { SessionEntryChangedDuringReadError } from "../../config/sessions/session-entry-read-errors.js";
import { isNativeSessionEntryRead } from "../../config/sessions/session-entry-read-request.js";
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
import {
  SANDBOX_DEFAULT_TOOL_ALLOW,
  type SandboxConfig,
  type SandboxIsolationSubject,
  type SandboxToolPolicyResolved,
  type SandboxWorkspaceAccess,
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

/** The run session's own required sandbox, kept when a peer or synthetic key classifies its mode. */
export async function resolveRunSessionSandboxGrant(
  request: Omit<SandboxRuntimeStatusParams, "preparedSessionEntry">,
  source: { env: NodeJS.ProcessEnv; cwd: string; assertCurrent: () => void },
): Promise<SandboxExecutionGrant | undefined> {
  const ownSessionKey = request.sessionKey?.trim();
  const classificationSessionKey = request.classificationSessionKey?.trim();
  if (request.grant || !ownSessionKey || !classificationSessionKey) {
    return request.grant;
  }
  return classificationSessionKey === ownSessionKey
    ? undefined
    : withSandboxRuntimeStatusInWorker(
        { cfg: request.cfg, agentId: request.agentId, sessionKey: ownSessionKey },
        source,
        async (own) => sandboxGrantOf(own),
      );
}

/** Keep the classification read's captured owner alive through one asynchronous policy preparation. */
export async function withSandboxRuntimeStatusInWorker<T>(
  request: Omit<SandboxRuntimeStatusParams, "preparedSessionEntry">,
  source: {
    env: NodeJS.ProcessEnv;
    cwd: string;
    assertCurrent: () => void;
    readSource?: CapturedSessionEntryReadSource;
    assertEntryCurrent?: (entry: SessionEntry | undefined) => void;
    reader?: SessionEntryCohortReader;
    /** Select a full-entry consumer for the admitted reader's final synchronous phase. */
    prepareEntryConsumer?: (result: T) => ((entry: SessionEntry | undefined) => void) | undefined;
  },
  consume: (runtime: ReturnType<typeof resolveSandboxRuntimeStatus>) => Promise<T>,
): Promise<T> {
  source.assertCurrent();
  const grant = await resolveRunSessionSandboxGrant(request, {
    env: source.env,
    cwd: source.cwd,
    assertCurrent: source.assertCurrent,
  });
  const params = grant ? { ...request, grant } : request;
  const classification = resolveSandboxClassification(params);
  const prepare = (entry: SessionEntry | undefined) => {
    source.assertCurrent();
    source.assertEntryCurrent?.(entry);
    return consume(
      resolveSandboxRuntimeStatusForClassification(
        { ...params, preparedSessionEntry: entry ?? null },
        classification,
      ),
    );
  };
  if (!classification.classificationSessionKey) {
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
  const sessionKey = resolveSqliteSessionKey(
    classification.comparableSessionKey,
    classification.classificationAgentId,
  );
  const reader =
    source.reader?.logicalAgentId === classification.classificationAgentId &&
    source.reader.sessionKey === sessionKey
      ? source.reader
      : undefined;
  const scope = {
    agentId: classification.classificationAgentId,
    sessionKey,
    storePath:
      source.readSource?.path ??
      (reader && !params.cfg?.session?.store?.trim()
        ? reader.database.path
        : resolveSessionStorePathCore(params.cfg?.session?.store, {
            agentId: classification.classificationAgentId,
            env: source.env,
          })),
    env: source.env,
  };
  const memory = captureSessionActorStorageOwner(scope, {
    assertCurrent,
    authorize() {},
  });
  if (memory) {
    const entry = readCapturedSessionActorEntry(memory, sessionKey);
    source.assertEntryCurrent?.(entry);
    const sandbox = resolveSandboxRuntimeStatusForClassification(
      { ...params, preparedSessionEntry: entry ?? null },
      classification,
    );
    const result = await consume(sandbox);
    assertCurrent();
    const currentEntry = readCapturedSessionActorEntry(memory, sessionKey);
    source.assertEntryCurrent?.(currentEntry);
    const current = resolveSandboxRuntimeStatusForClassification(
      { ...params, preparedSessionEntry: currentEntry ?? null },
      classification,
    );
    // Policy preparation can await approval; apply its result only under the current policy.
    if (!isDeepStrictEqual(current, sandbox)) {
      throw new SessionEntryChangedDuringReadError();
    }
    source.prepareEntryConsumer?.(result)?.(currentEntry);
    return result;
  }
  if (reader) {
    const key = assertSessionEntryCohortScope(reader, scope);
    const withClassification = <R>(
      consumeCurrent: (
        sandbox: ReturnType<typeof resolveSandboxRuntimeStatus>,
        entry: SessionEntry | undefined,
      ) => R,
      includeSnapshots = false,
    ) =>
      reader.withRead(
        { sessionKeys: [key], snapshotFields: includeSnapshots ? undefined : [] },
        assertCurrent,
        (read, assertPrepared) => {
          assertPrepared();
          const entry = read.entries.find((row) => row.sessionKey === key)?.entry;
          source.assertEntryCurrent?.(entry);
          return consumeCurrent(
            resolveSandboxRuntimeStatusForClassification(
              { ...params, preparedSessionEntry: entry ?? null },
              classification,
            ),
            entry,
          );
        },
      );
    const sandbox = await withClassification((current) => current);
    assertCurrent();
    reader.assertCurrent();
    const result = await consume(sandbox);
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
    {
      ...scope,
      sessionKeys: [
        normalizeStoreSessionKey(scope.sessionKey),
        ...collectSessionEntryLookupKeys(scope.sessionKey),
      ],
      projection: "exact",
    },
    async (read) => {
      assertCurrent();
      const result = await prepare(
        resolveSessionEntryCandidates({
          entries: read.result.entries,
          sessionKey: scope.sessionKey,
          canonicalKeys: true,
        }).existing?.entry,
      );
      assertCurrent();
      read.assertCurrent();
      return result;
    },
  );
}

/** Read the run and policy rows for one collect decision after all its stores are admitted. */
export function readSandboxRuntimeStatusesForDelivery(
  requests: readonly Omit<SandboxRuntimeStatusParams, "preparedSessionEntry">[],
  env: NodeJS.ProcessEnv,
  assertCurrent: () => void,
) {
  assertCurrent();
  const inputs: Array<SessionEntryWorkerRead & { sessionKeys: string[] }> = [];
  const selectRow = (classification: ReturnType<typeof resolveSandboxClassification>) => {
    const { cfg, classificationAgentId: agentId, comparableSessionKey } = classification;
    const sessionKey = resolveSqliteSessionKey(comparableSessionKey, agentId);
    const storePath = resolveSessionStorePathCore(cfg?.session?.store, { agentId, env });
    const memory = captureSessionActorStorageOwner(
      { agentId, sessionKey, storePath, env },
      { assertCurrent, authorize() {} },
    );
    if (memory) {
      return () => ({
        entry: readCapturedSessionActorEntry(memory, sessionKey),
        owner: ["memory", memory.path, agentId, sessionKey],
      });
    }
    let index = inputs.findIndex(
      (input) => input.agentId === agentId && input.storePath === storePath,
    );
    if (index === -1) {
      index =
        inputs.push({
          agentId,
          storePath,
          env,
          sessionKeys: [],
          projection: "exact",
          snapshotFields: [],
        }) - 1;
    }
    inputs[index]!.sessionKeys.push(
      normalizeStoreSessionKey(sessionKey),
      ...collectSessionEntryLookupKeys(sessionKey),
    );
    return (reads: readonly PreparedSessionEntryWorkerRead[]) => {
      const read = reads[index]!;
      return {
        entry: resolveSessionEntryCandidates({
          entries: read.result.entries,
          sessionKey,
          canonicalKeys: true,
        }).existing?.entry,
        owner: [
          "durable",
          read.result.source?.databaseIdentity ?? read.database.path,
          agentId,
          sessionKey,
        ],
      };
    };
  };
  const project = requests.map((params) => {
    const classification = resolveSandboxClassification(params);
    const { cfg, agentId, sessionKey, classificationSessionKey } = classification;
    const own =
      !params.grant && sessionKey && sessionKey !== classificationSessionKey
        ? selectRow(resolveSandboxClassification({ cfg, agentId, sessionKey }))
        : undefined;
    const policy = classificationSessionKey ? selectRow(classification) : undefined;
    return (reads: readonly PreparedSessionEntryWorkerRead[]) => {
      const runRow = own?.(reads);
      const policyRow = policy?.(reads);
      const status = resolveSandboxRuntimeStatusForClassification(
        {
          ...params,
          grant: runRow
            ? resolveSessionSandboxGrant({ cfg, agentId, sessionKey, entry: runRow.entry })
            : params.grant,
          preparedSessionEntry: policyRow?.entry ?? null,
        },
        classification,
      );
      const toolPolicy = status.toolPolicy;
      return {
        ...status,
        deliveryPolicyKey: [
          runRow?.owner ?? policyRow?.owner,
          policyRow?.owner,
          status.mode,
          status.sandboxed,
          status.sandboxRequired,
          status.sandboxed
            ? [
                // A managed projection honors configured access; a required grant can cap the ordinary mount.
                classification.sandboxCfg.workspaceAccess,
                status.workspaceAccess,
                toolPolicy.allow.toSorted(),
                toolPolicy.deny.toSorted(),
                toolPolicy[SANDBOX_DEFAULT_TOOL_ALLOW] === toolPolicy.allow,
                // A worker may relax a default deny for a contained tool, never an explicit deny.
                toolPolicy.sources.deny.source === "default",
              ]
            : null,
        ],
      };
    };
  });
  const classify = (reads: readonly PreparedSessionEntryWorkerRead[]) => {
    assertCurrent();
    return project.map((select) => select(reads));
  };
  return inputs.length
    ? withSessionEntriesFromStoresInWorker(inputs, classify, { ordered: true })
    : Promise.resolve(classify([]));
}

export type PersistedSandboxSession = { sessionKey: string; entry: SandboxSessionEntry };

/** Classifies durable canonical keys without admitting the same store once per session. */
export async function resolveSandboxRuntimeStatusesForPersistedSessions(
  requests: readonly {
    cfg: OpenClawConfig;
    agentId: string;
    sessionKeys: readonly string[];
    env: NodeJS.ProcessEnv;
    /** Upgrade discovery already inspected these policy fields in the source schema. */
    entries?: readonly PersistedSandboxSession[];
  }[],
) {
  const results = await Promise.all(
    requests.map(async (params) => {
      if (params.entries || params.sessionKeys.length === 0) {
        return params.entries ?? [];
      }
      const { entries } = await readSessionEntriesFromStoreInWorker({
        agentId: params.agentId,
        env: params.env,
        storePath: resolveSessionStorePathCore(params.cfg.session?.store, {
          agentId: params.agentId,
          env: params.env,
        }),
        projection: "list",
        sessionKeys: params.sessionKeys.map((sessionKey) =>
          canonicalizeMainSessionAlias({ ...params, sessionKey }),
        ),
      });
      return entries;
    }),
  );
  return requests.map((params, index) => {
    const entries = expectDefined(results[index], "sandbox session read result");
    const byKey = new Map(entries.map(({ sessionKey, entry }) => [sessionKey, entry]));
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
  const agentSandbox = cfg ? readAgentConfigEntry(cfg, classificationAgentId)?.sandbox : undefined;
  const sandboxCfg = resolveSandboxRuntimeSettings(cfg?.agents?.defaults?.sandbox, agentSandbox);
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
    modeConfigKey: agentSandbox?.mode
      ? `agents.entries.${classificationAgentId}.sandbox.mode`
      : "agents.defaults.sandbox.mode",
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
  modeConfigKey: string;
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
    modeConfigKey: classification.modeConfigKey,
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
  if (runtime.sandboxRequired) {
    lines.push("- This session requires a sandbox; create a new session under an authorized role.");
  }
  for (const fix of fixes) {
    lines.push(`- ${fix}`);
  }
  if (!runtime.sandboxRequired) {
    lines.push(`- ${runtime.modeConfigKey}=off (disable sandbox)`);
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
