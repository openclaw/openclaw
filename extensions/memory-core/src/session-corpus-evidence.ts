import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  deleteMemoryCoreWorkspaceEntry,
  readMemoryCoreWorkspaceEntries,
  SESSION_EVIDENCE_NAMESPACE,
  writeMemoryCoreWorkspaceEntry,
} from "./dreaming-state.js";

export { SESSION_EVIDENCE_NAMESPACE };
export type SessionEvidence = {
  source: string;
  origin?: { agentId: string; sessionId: string; kind: "sqlite" | "file" };
  line: number;
  day: string;
  manual: boolean;
  quote?: { length: number; hash: string };
};

type EvidenceEntry = { key: string; value: SessionEvidence };
const EVIDENCE_BATCH_SIZE = 128;

async function evidenceBatches(workspaceDir: string) {
  const rows = await readMemoryCoreWorkspaceEntries<SessionEvidence | EvidenceEntry[]>({
    namespace: SESSION_EVIDENCE_NAMESPACE,
    workspaceDir,
  });
  return rows.map(({ key, value }) => ({
    key,
    entries: Array.isArray(value) ? value : [{ key, value }],
  }));
}

export async function readSessionEvidence(workspaceDir: string) {
  return (await evidenceBatches(workspaceDir)).flatMap((batch) => batch.entries);
}

export async function updateSessionEvidence(
  workspaceDir: string,
  changes: ReadonlyMap<string, SessionEvidence | null>,
) {
  if (!changes.size) {
    return;
  }
  const scope = { workspaceDir, namespace: SESSION_EVIDENCE_NAMESPACE };
  const batches = await evidenceBatches(workspaceDir);
  const pending = new Map(changes);
  const dirty = new Set<(typeof batches)[number]>();
  for (const batch of batches) {
    batch.entries = batch.entries.flatMap((entry) => {
      const next = changes.get(entry.key);
      if (next === undefined) {
        return [entry];
      }
      pending.delete(entry.key);
      if (isDeepStrictEqual(next, entry.value)) {
        return [entry];
      }
      dirty.add(batch);
      return next ? [{ key: entry.key, value: next }] : [];
    });
  }
  let index = 0;
  for (const [key, value] of pending) {
    if (!value) {
      continue;
    }
    while (batches[index] && batches[index]!.entries.length >= EVIDENCE_BATCH_SIZE) {
      index++;
    }
    const batch = (batches[index] ??= { key: randomUUID(), entries: [] });
    batch.entries.push({ key, value });
    dirty.add(batch);
  }
  for (const { key, entries } of dirty) {
    if (entries.length) {
      await writeMemoryCoreWorkspaceEntry({ ...scope, key, value: entries });
    } else {
      await deleteMemoryCoreWorkspaceEntry({ ...scope, key });
    }
  }
}

export function indexSessionQuotations(evidence: readonly { value: SessionEvidence }[]) {
  const byLength = new Map<number, Set<string>>();
  for (const {
    value: { quote },
  } of evidence) {
    if (!quote) {
      continue;
    }
    const hashes = byLength.get(quote.length) ?? new Set<string>();
    hashes.add(quote.hash);
    byLength.set(quote.length, hashes);
  }
  return byLength;
}
