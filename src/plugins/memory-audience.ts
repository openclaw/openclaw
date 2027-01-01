import { isSessionDeliveryGenerationRevokedError } from "../config/sessions/session-delivery-generation.js";
import { withSessionEntryReadOnlyInWorker } from "../config/sessions/session-entry-read-runtime.js";
import {
  acquireTranscriptLease,
  type TranscriptLease,
} from "../config/sessions/transcript-lease.js";
import type {
  InternalSessionEntry,
  SessionEntry,
  SessionScheduledMemoryParent,
} from "../config/sessions/types.js";
import { formatErrorMessage } from "../infra/errors.js";
import { isIncognitoSessionKey, parseAgentSessionKey } from "../routing/session-key.js";
import { chatRef } from "../sessions/chat-ref.js";
import { resolveIncognitoOpenClawAgentSqlitePath } from "../state/openclaw-agent-db.paths.js";
import type { MemoryAudience, MemoryCallerContext } from "./memory-provider-types.js";

const MAX_LINEAGE_HOPS = 64;
const SESSION_ID_PATTERN = /^[a-f0-9-]{36}$/;

type GenerationLease = TranscriptLease;

type AudienceRecord = {
  parent?: AudienceRecord;
  leases: GenerationLease[];
  state: "current" | "stale" | "released";
  holders: number;
};

export type MemoryAudienceGrant = { audience: MemoryAudience; release: () => void };

type MemoryAudienceDenialKind = "stale-lineage" | "unverified" | "ineligible";

export type MemoryAudienceResolution =
  | ({ status: "granted" } & MemoryAudienceGrant)
  | { status: "denied"; kind: MemoryAudienceDenialKind; reason: string };

const audienceRecords = new WeakMap<object, AudienceRecord>();
const audienceSessionKeys = new WeakMap<object, string>();

function releaseRecordLeases(record: AudienceRecord): void {
  for (const lease of record.leases.splice(0)) {
    lease.release();
  }
}

const collectedAudienceRecords = new FinalizationRegistry<AudienceRecord>((record) => {
  for (let current: AudienceRecord | undefined = record; current; current = current.parent) {
    current.holders -= 1;
    if (current.holders > 0) {
      return;
    }
    releaseRecordLeases(current);
  }
});

function isAgentSessionKey(sessionKey: string, agentId: string): boolean {
  return parseAgentSessionKey(sessionKey)?.agentId === agentId;
}

function isSessionId(sessionId: string | undefined): sessionId is string {
  return typeof sessionId === "string" && SESSION_ID_PATTERN.test(sessionId);
}

function resolveGenerationStorePath(agentId: string, sessionKey: string, storePath: string) {
  return isIncognitoSessionKey(sessionKey)
    ? resolveIncognitoOpenClawAgentSqlitePath({ agentId })
    : storePath;
}

async function readEntryInWorker(params: {
  agentId: string;
  sessionKey: string;
  storePath: string;
  assertCallerCurrent: () => void;
}): Promise<InternalSessionEntry | undefined> {
  const read = await withSessionEntryReadOnlyInWorker(
    { agentId: params.agentId, sessionKey: params.sessionKey, storePath: params.storePath },
    params.assertCallerCurrent,
    async (result) => result,
  );
  if (!read.ok) {
    throw read.error;
  }
  return read.value;
}

async function leaseSessionGeneration(params: {
  agentId: string;
  sessionKey: string;
  storePath: string;
  entry: Pick<SessionEntry, "sessionId" | "lifecycleRevision"> | undefined;
}): Promise<GenerationLease | undefined> {
  try {
    return await acquireTranscriptLease(
      chatRef({
        agentId: params.agentId,
        sessionKey: params.sessionKey,
        storePath: resolveGenerationStorePath(params.agentId, params.sessionKey, params.storePath),
      }),
      {
        sessionId: params.entry?.sessionId ?? null,
        lifecycleRevision: params.entry?.lifecycleRevision,
      },
      { exact: "lifecycle" },
    );
  } catch (error) {
    if (isSessionDeliveryGenerationRevokedError(error)) {
      return undefined;
    }
    throw error;
  }
}

function assertRecordCurrent(record: AudienceRecord): void {
  for (let current: AudienceRecord | undefined = record; current; current = current.parent) {
    if (current.state === "released") {
      throw new Error("memory audience was released by its owner");
    }
    if (current.state === "stale") {
      throw new Error("memory audience is no longer current");
    }
    for (const lease of current.leases) {
      try {
        lease.assertCurrent();
      } catch (error) {
        if (isSessionDeliveryGenerationRevokedError(error)) {
          current.state = "stale";
          releaseRecordLeases(current);
          throw new Error("memory audience is no longer current", { cause: error });
        }
        throw new Error("memory audience currency is unavailable; retry the operation", {
          cause: error,
        });
      }
    }
  }
}

export const PRIVATE_SESSION_MEMORY_WRITE_REFUSAL =
  "Memory saving is off in this private session (/private off)";

export function isPrivateMemoryRun(options?: {
  privateSession?: boolean;
  memoryAudience?: { privateSession?: true };
}): boolean {
  return options?.privateSession === true || options?.memoryAudience?.privateSession === true;
}

function privateSessionFact(lineagePrivate: boolean): { privateSession?: true } {
  return lineagePrivate ? { privateSession: true } : {};
}

function mintMemoryAudience(
  audience: MemoryAudience,
  sessionKey: string,
  record: AudienceRecord,
): MemoryAudienceGrant {
  const frozen = Object.freeze(audience);
  audienceRecords.set(frozen, record);
  audienceSessionKeys.set(frozen, sessionKey);
  for (let current: AudienceRecord | undefined = record; current; current = current.parent) {
    current.holders += 1;
  }
  collectedAudienceRecords.register(frozen, record);
  return {
    audience: frozen,
    release: () => {
      if (record.state !== "current") {
        return;
      }
      record.state = "released";
      releaseRecordLeases(record);
    },
  };
}

export type ScheduledMemoryParent = Readonly<SessionScheduledMemoryParent>;

type MemoryAudienceResolutionParams = {
  agentId: string;
  sessionKey: string;
  sessionId: string | undefined;
  senderIsOwner: boolean | undefined;
  storePath: string;
  resolveAgentStorePath?: (agentId: string) => string;
  scheduledParent?: ScheduledMemoryParent;
  assertCallerCurrent?: () => void;
};

export async function resolveMemoryAudienceFromEntry(
  params: MemoryAudienceResolutionParams,
  admittedEntry: InternalSessionEntry,
): Promise<MemoryAudienceResolution> {
  let { sessionKey, senderIsOwner } = params;
  const { agentId, sessionId } = params;
  let hopAgentId = agentId;
  let crossedAgents = false;
  const assertCallerCurrent = params.assertCallerCurrent ?? (() => {});
  const seen = new Set<string>();
  const record: AudienceRecord = { leases: [], state: "current", holders: 0 };
  let childCreatedAt: number | undefined;
  let lineagePrivate = false;
  const scheduledOwnerCap = params.scheduledParent?.senderIsOwner;
  const deny = (kind: MemoryAudienceDenialKind, reason: string): MemoryAudienceResolution => {
    releaseRecordLeases(record);
    return { status: "denied", kind, reason };
  };

  try {
    for (let depth = 0; depth < MAX_LINEAGE_HOPS; depth += 1) {
      if (
        !isAgentSessionKey(sessionKey, hopAgentId) ||
        !isSessionId(sessionId) ||
        seen.has(sessionKey)
      ) {
        return deny("ineligible", `session lineage at ${sessionKey} is malformed or cyclic`);
      }
      seen.add(sessionKey);
      const storePath =
        hopAgentId === agentId ? params.storePath : params.resolveAgentStorePath!(hopAgentId);
      const entry =
        depth === 0
          ? admittedEntry
          : await readEntryInWorker({
              agentId: hopAgentId,
              sessionKey,
              storePath,
              assertCallerCurrent,
            });
      if (
        !entry ||
        (depth === 0 && entry.sessionId !== sessionId) ||
        Math.max(entry.createdAt ?? 0, entry.owner?.assignedAt ?? 0) > (childCreatedAt ?? Infinity)
      ) {
        if (depth === 0) {
          return deny("unverified", `session ${sessionKey} no longer matches its admitted turn`);
        }
        return deny(
          "stale-lineage",
          `session ${params.sessionKey} has stale lineage: ancestor ${sessionKey} was removed, recreated or reassigned to another owner after its child was spawned. Respawn it from a current session to restore memory access.`,
        );
      }
      const lease = await leaseSessionGeneration({
        agentId: hopAgentId,
        sessionKey,
        storePath,
        entry,
      });
      if (!lease) {
        return deny(
          "unverified",
          `session ${sessionKey} changed while its memory audience was resolved`,
        );
      }
      record.leases.push(lease);
      childCreatedAt = entry.createdAt;
      lineagePrivate ||= entry.privateSession === true;

      const parent = depth === 0 ? params.scheduledParent : undefined;
      if (parent?.sessionKey === sessionKey) {
        senderIsOwner = parent.senderIsOwner;
      } else if (parent && entry.spawnedBy === undefined && !entry.$creatorSession) {
        sessionKey = parent.sessionKey;
        senderIsOwner = parent.senderIsOwner;
        continue;
      }
      const receipt =
        depth > 0 && entry.spawnedBy === undefined ? entry.scheduledMemoryParent : undefined;
      if (receipt?.senderIsOwner && senderIsOwner === true) {
        sessionKey = receipt.sessionKey;
        continue;
      }
      const source =
        entry.spawnedBy === undefined
          ? entry.$creatorSession && {
              ...entry.$creatorSession,
              senderIsOwner: entry.$creatorSession.requesterSenderIsOwner,
            }
          : {
              sessionKey: entry.spawnedBy,
              sessionId: entry.spawnedBySessionId,
              senderIsOwner: entry.spawnedBySenderIsOwner,
            };
      if (source) {
        if (typeof source.senderIsOwner !== "boolean") {
          return deny(
            "stale-lineage",
            `spawned session ${sessionKey} predates memory lineage receipts (spawnedBySenderIsOwner), so it has no inherited memory audience. Respawn it from its parent session to restore memory access.`,
          );
        }
        if (
          !source.sessionKey ||
          (entry.parentSessionKey !== undefined && entry.parentSessionKey !== source.sessionKey) ||
          !isSessionId(source.sessionId)
        ) {
          return deny("ineligible", `spawned session ${sessionKey} has malformed lineage receipts`);
        }
        const parentAgentId = parseAgentSessionKey(source.sessionKey)?.agentId;
        if (parentAgentId && parentAgentId !== hopAgentId) {
          if (!params.resolveAgentStorePath || !source.senderIsOwner) {
            return deny(
              "ineligible",
              `session lineage at ${sessionKey} crosses agents without an owner spawn`,
            );
          }
          crossedAgents = true;
          hopAgentId = parentAgentId;
        }
        sessionKey = source.sessionKey;
        senderIsOwner = source.senderIsOwner;
        continue;
      }

      assertCallerCurrent();
      assertRecordCurrent(record);
      if (entry.chatType === "direct" && senderIsOwner === true && scheduledOwnerCap !== false) {
        return {
          status: "granted",
          ...mintMemoryAudience(
            { kind: "owner-private", agentId, ...privateSessionFact(lineagePrivate) },
            params.sessionKey,
            record,
          ),
        };
      }
      if (crossedAgents) {
        return deny(
          "ineligible",
          `cross-agent lineage grants only owner-private memory; root session ${sessionKey} is not an owner direct chat`,
        );
      }
      if (
        entry.chatType === "direct" ||
        entry.chatType === "group" ||
        entry.chatType === "channel"
      ) {
        return {
          status: "granted",
          ...mintMemoryAudience(
            {
              kind: "conversation",
              agentId,
              sessionKey,
              sessionId: entry.sessionId,
              ...privateSessionFact(lineagePrivate),
            },
            params.sessionKey,
            record,
          ),
        };
      }
      return deny("ineligible", `root session ${sessionKey} has no durable chat type`);
    }
    return deny("ineligible", `session lineage exceeds ${MAX_LINEAGE_HOPS} hops`);
  } catch (error) {
    releaseRecordLeases(record);
    assertCallerCurrent();
    return deny(
      "unverified",
      `session storage could not verify the lineage: ${formatErrorMessage(error)}`,
    );
  }
}

export function isHostMemoryAudience(value: unknown): value is MemoryAudience {
  return typeof value === "object" && value !== null && audienceRecords.has(value);
}

export function assertMemoryAudienceSession(
  audience: MemoryAudience,
  sessionKey: string | undefined,
): void {
  if (!isHostMemoryAudience(audience)) {
    throw new Error("memory audience was not minted by this host");
  }
  if (audienceSessionKeys.get(audience) !== sessionKey) {
    throw new Error("memory audience is bound to a different session");
  }
}

export async function delegateMemoryAudience(
  audience: MemoryAudience,
  child: {
    sessionKey: string;
    storePath: string;
    detached?: boolean;
    assertCallerCurrent?: () => void;
  },
): Promise<MemoryAudienceGrant> {
  assertMemoryAudienceCurrent(audience);
  const parent = audienceRecords.get(audience)!;
  const { agentId } = audience;
  const assertCallerCurrent = child.assertCallerCurrent ?? (() => {});
  if (!isAgentSessionKey(child.sessionKey, agentId)) {
    throw new Error("memory audience delegation requires a session for the same agent");
  }
  const entry = await readEntryInWorker({
    agentId,
    sessionKey: child.sessionKey,
    storePath: child.storePath,
    assertCallerCurrent,
  });
  if (
    entry
      ? typeof entry.sessionId !== "string" || entry.sessionId.length === 0
      : child.detached !== true
  ) {
    throw new Error(
      `memory audience delegation requires an existing child session: ${child.sessionKey}`,
    );
  }
  const lease = await leaseSessionGeneration({
    agentId,
    sessionKey: child.sessionKey,
    storePath: child.storePath,
    entry,
  });
  if (!lease) {
    throw new Error(`child session changed during memory audience delegation: ${child.sessionKey}`);
  }
  const record: AudienceRecord = { parent, leases: [lease], state: "current", holders: 0 };
  try {
    assertCallerCurrent();
    assertRecordCurrent(record);
  } catch (error) {
    releaseRecordLeases(record);
    throw error;
  }
  return mintMemoryAudience({ ...audience }, child.sessionKey, record);
}

export function prepareMemoryAudienceRead(audience: MemoryAudience): Promise<void> | undefined {
  const record = audienceRecords.get(audience);
  if (!record) {
    throw new Error("memory audience was not minted by this host");
  }
  const pending: Promise<void>[] = [];
  try {
    for (let current: AudienceRecord | undefined = record; current; current = current.parent) {
      if (current.state !== "current") {
        assertRecordCurrent(current);
      }
      for (const lease of current.leases) {
        const publication = lease.prepareRead();
        if (publication) {
          pending.push(publication);
        }
      }
    }
  } catch (error) {
    void Promise.all(pending).catch(() => {});
    throw error;
  }
  if (pending.length > 0) {
    return Promise.all(pending).then(() => prepareMemoryAudienceRead(audience));
  }
  assertRecordCurrent(record);
  return undefined;
}

export function prepareMemoryCallerRead(context: MemoryCallerContext): Promise<void> | undefined {
  context.signal?.throwIfAborted();
  const { authority } = context;
  if (authority.kind === "session" && authority.audience) {
    assertMemoryAudienceSession(authority.audience, authority.sessionKey);
    return prepareMemoryAudienceRead(authority.audience);
  }
  return undefined;
}

export function assertMemoryAudienceCurrent(audience: MemoryAudience): void {
  const record = audienceRecords.get(audience);
  if (!record) {
    throw new Error("memory audience was not minted by this host");
  }
  assertRecordCurrent(record);
}

export function assertMemoryCallerCurrent(context: MemoryCallerContext): void {
  context.assertCurrent();
  const { authority } = context;
  if (authority.kind === "session" && authority.audience) {
    assertMemoryAudienceSession(authority.audience, authority.sessionKey);
    assertMemoryAudienceCurrent(authority.audience);
  }
  context.signal?.throwIfAborted();
}
