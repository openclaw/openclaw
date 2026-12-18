import path from "node:path";
import { listMemoryFiles } from "openclaw/plugin-sdk/memory-core-host-engine-fs";
import { sha256Hex } from "openclaw/plugin-sdk/node-crypto-runtime";
import { parseUsageCountedSessionIdFromFileName } from "openclaw/plugin-sdk/session-key-runtime";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import {
  readMemoryCoreWorkspaceEntries,
  SESSION_BACKFILL_REWIND_NAMESPACE,
} from "../dreaming-state.js";
import {
  readSessionEvidence,
  updateSessionEvidence,
  type SessionEvidence,
} from "../session-corpus-evidence.js";
import {
  quotationCandidate,
  quotationMatcher,
  type QuotationCandidate,
} from "../session-quotation-match.js";
import { extractPromotionKeys } from "../short-term-promotion-memory-write.js";
import {
  corpusLine,
  type RetiredFile,
  type MemoryNoteReader,
} from "./doctor-retired-memory-files.js";

type AgentTarget = ReturnType<
  typeof import("../memory-agent-database.js").captureMemoryAgentDatabaseOptions
>;

async function resolveEvidenceOrigins(
  workspaceDir: string,
  evidence: Map<string, SessionEvidence>,
  sources: readonly RetiredFile[],
  targets: readonly AgentTarget[],
  claims: ReadonlyMap<string, Record<string, unknown>>,
) {
  const ambiguous = new Map<
    string,
    { agentId: string; candidates: NonNullable<SessionEvidence["origin"]>[]; origins: Set<string> }
  >();
  for (const [key, record] of evidence) {
    const identity = /^([^/]+)\/sessions\/([^/]+)\/([^/]+)$/u.exec(record.source);
    if (identity && identity[1] === identity[2]) {
      const agentId = identity[1]!;
      const literal = identity[3]!;
      const fileId = parseUsageCountedSessionIdFromFileName(literal);
      if (fileId) {
        ambiguous.set(key, {
          agentId,
          candidates: [
            { agentId, sessionId: literal, kind: "sqlite" },
            { agentId, sessionId: fileId, kind: "file" },
          ],
          origins: new Set(),
        });
      } else {
        record.origin = { agentId, sessionId: literal, kind: "sqlite" };
      }
    }
  }
  if (ambiguous.size) {
    const previous = new Map(
      (await readSessionEvidence(workspaceDir)).map(({ key, value }) => [key, value]),
    );
    const { renderSessionCorpusLine } = await import("../session-ingestion.js");
    const { listMemoryEntryOrigins } = await import("../memory-entry-origins.js");
    const corpusByPath = new Map(sources.map((file) => [file.relative, file.corpus]));
    for (const target of targets) {
      const origins = await listMemoryEntryOrigins(
        { agentId: target.agentId, entryKeys: [...claims.keys()] },
        target,
      );
      for (const { agentId, entryKey, sessionId } of origins) {
        const claim = claims.get(entryKey);
        if (
          !claim ||
          typeof claim.path !== "string" ||
          typeof claim.startLine !== "number" ||
          claim.startLine !== claim.endLine
        ) {
          continue;
        }
        const raw = corpusByPath.get(claim.path)?.lines[claim.startLine - 1];
        if (!raw || typeof claim.snippet !== "string") {
          continue;
        }
        const key = sha256Hex(raw);
        const item = ambiguous.get(key);
        const record = evidence.get(key);
        if (
          item?.agentId === agentId &&
          record &&
          renderSessionCorpusLine(record.source, record.line, claim.snippet) === raw
        ) {
          item.origins.add(sessionId);
        }
      }
    }
    for (const [key, { agentId, candidates, origins }] of ambiguous) {
      const record = evidence.get(key)!;
      const prior = previous.get(key);
      if (
        prior?.source === record.source &&
        prior.day === record.day &&
        prior.origin?.agentId === agentId
      ) {
        origins.add(prior.origin.sessionId);
      }
      const matches = candidates.filter((origin) => origins.has(origin.sessionId));
      if (matches.length === 1) {
        record.origin = matches[0]!;
      }
    }
  }
}

export async function retainCorpusEvidence(
  workspaceDir: string,
  notes: MemoryNoteReader,
  sources: readonly RetiredFile[],
  targets: readonly AgentTarget[],
  claims: ReadonlyMap<string, Record<string, unknown>>,
) {
  const legacy = new Set<string>();
  const receipts = await readMemoryCoreWorkspaceEntries<unknown>({
    namespace: SESSION_BACKFILL_REWIND_NAMESPACE,
    workspaceDir,
  });
  for (const { value } of receipts) {
    if (
      !isRecord(value) ||
      value.agentId !== undefined ||
      value.applied ||
      !Array.isArray(value.candidates)
    ) {
      continue;
    }
    for (const candidate of value.candidates) {
      if (
        isRecord(candidate) &&
        typeof candidate.stateKey === "string" &&
        typeof candidate.hash === "string" &&
        /^[a-f0-9]{40}$/u.test(candidate.hash)
      ) {
        legacy.add(candidate.stateKey.replace(":", "/"));
      }
    }
  }
  const evidence = new Map<string, SessionEvidence>();
  const candidates = new Map<string, QuotationCandidate>();
  for (const { corpus } of sources) {
    if (!corpus) {
      continue;
    }
    for (const raw of corpus.lines) {
      const match = corpusLine.exec(raw);
      if (!match) {
        continue;
      }
      const source = match[1]!;
      const snippet = match[3]!;
      const record: SessionEvidence = {
        source,
        day: corpus.day,
        line: Number(match[2]),
        manual: legacy.has(source),
      };
      const key = sha256Hex(raw);
      evidence.set(key, record);
      const candidate = quotationCandidate(snippet);
      if (candidate) {
        candidates.set(candidate.hash, candidate);
        record.quote = { length: candidate.length, hash: candidate.hash };
      }
    }
  }
  const matcher = quotationMatcher(candidates.values());
  const retainedEntryKeys = new Set<string>();
  for (const file of await listMemoryFiles(
    workspaceDir,
    [path.join(workspaceDir, "DREAMS.md"), path.join(workspaceDir, "dreams.md")],
    undefined,
    undefined,
    false,
  )) {
    const relative = path.relative(workspaceDir, file);
    if (relative.startsWith(`memory${path.sep}.dreams${path.sep}`)) {
      continue;
    }
    const content = await notes.readText(relative);
    for (const key of extractPromotionKeys(content)) {
      retainedEntryKeys.add(key);
    }
    matcher.scan(content);
  }
  for (const { agentId, path: databasePath } of targets) {
    const missing = Array.from(candidates.values()).filter(
      ({ hash }) => !matcher.matches.has(hash),
    );
    if (!missing.length) {
      break;
    }
    const { runIndexedQuotationRead } = await import("../memory/manager-cpu-worker-runtime.js");
    for (const hash of await runIndexedQuotationRead({ agentId, databasePath }, missing)) {
      matcher.matches.add(hash);
    }
  }
  for (const [key, value] of evidence) {
    if (value.quote && !matcher.matches.has(value.quote.hash)) {
      delete value.quote;
    }
    if (!value.manual && !value.quote) {
      evidence.delete(key);
    }
  }
  await resolveEvidenceOrigins(workspaceDir, evidence, sources, targets, claims);
  await updateSessionEvidence(workspaceDir, evidence);
  return retainedEntryKeys;
}
