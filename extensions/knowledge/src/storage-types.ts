import type { SourceIdentity } from "./ingestion-contract.js";
import type { LoadedRecord, Scope } from "./model.js";
import { CorrectInput, WithdrawInput, type Receipt } from "./mutation-contract.js";
import type { FileChange } from "./publication-files.js";
import type { PlannedItem } from "./remember.js";
import type { ActivityOrigin } from "./session-activity.js";
import { Manifest } from "./store-manifest.js";
import type { SampleVault } from "./vault.js";
export const canonical = (x: unknown): string =>
  JSON.stringify(x, (_, v) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).toSorted(([a], [b]) => a.localeCompare(b)))
      : v,
  );
export const scopeKey = (scope: Scope) =>
  scope.visibility === "conversation" ? `conversations/${scope.sessionId}` : "private";
export const blocked = () =>
  new Error(
    "Knowledge publication pending or conflicted; inspect mutation history and retry the original request. No partial catalog returned.",
  );
/** A settled remember request with no file publication; its original decisions still replay. */
export type DuplicateRememberPlan = {
  duplicateOnly: true;
  scope: string;
  // Published journals end with the manifest slot. Older readers subtract it
  // from the file count and omit it from inspection. No file is staged or written.
  changes: [{ path: "vault.json" }];
  records: [];
  rememberPlan: PlannedItem[];
};
// `agentId` is the writing agent, fixed at acceptance so a resumed publication
// keeps its original author whoever resumes it.
export type Plan = {
  originals?: Record<string, string>;
  descriptors?: Record<string, string>;
  activity?: ActivityOrigin;
  members?: string[];
  rootIdentity: string;
  before: Manifest;
  after: Manifest;
  changes: FileChange[];
  actor: string;
  agentId?: string;
  scope: string;
  record: LoadedRecord;
  records?: LoadedRecord[];
  rememberPlan?: PlannedItem[];
  source?: SourceIdentity;
  conversationWindow?: { sessionKey: string; through: number };
  /** Records an undone supersession restores; publishing them lifts their supersession guards. */
  restored?: string[];
};
export type Prepared = {
  requiredDescriptors?: Record<string, string>;
  record: LoadedRecord;
  artifacts: Record<string, string>;
  previous?: LoadedRecord;
  data: Awaited<ReturnType<SampleVault["scan"]>>;
  snapshot: string;
  claims?: { request: string; intent: string }[];
  additional?: { before?: LoadedRecord; after: LoadedRecord }[];
  batch?: {
    rememberPlan?: PlannedItem[];
    items: NonNullable<Receipt["items"]>;
    source?: SourceIdentity;
    conversationWindow?: Plan["conversationWindow"];
    expectedPreviousRequestId?: string;
  };
  lifecycle?: CorrectInput | WithdrawInput;
  merge?: {
    operation: "merge" | "unmerge";
    targetId: string;
    reason: string;
    report: NonNullable<Receipt["merge"]>;
  };
  extract?: { targetId: string; reason: string };
  supersede?: {
    operation: "supersede" | "unsupersede";
    by: string;
    reason: string;
    impact?: Receipt["impact"];
  };
  annotation?: boolean;
  annotationReferences?: string[];
  metadataOnly?: boolean;
  annotationEvidence?: import("./model.js").Evidence[];
};
export type ClaimMemberPlan = {
  scope: string;
  bulk: true;
  files: number[];
  changes: [FileChange];
};

type StoredClaimPlan = Omit<Plan, "record" | "records" | "members"> & {
  records: (Omit<LoadedRecord, "body" | "raw"> & { file: number; bodyAt: number })[];
};

/** The immutable group plan owns each document's bytes once. The records refer to their changes. */
export function encodeClaimPlan(plan: Plan, indices: Map<string, number>): string {
  const { record: _first, members: _members, records, ...group } = plan;
  const stored: StoredClaimPlan = { ...group, records: [] };
  for (const { raw, body, ...record } of records!) {
    stored.records.push({
      ...record,
      file: indices.get(`${plan.scope}/${record.path}`)!,
      bodyAt: raw.length - body.length,
    });
  }
  return JSON.stringify(stored);
}

export function decodeClaimPlan(serialized: string, members: string[]): Plan {
  const group: StoredClaimPlan = JSON.parse(serialized);
  const records = group.records.map(({ file, bodyAt, ...record }) => {
    const raw = group.changes[file]!.after;
    return { ...record, raw, body: raw.slice(bodyAt) };
  });
  return { ...group, record: records[0]!, records, members };
}
export type JournalPlan = Plan | DuplicateRememberPlan | ClaimMemberPlan;
export type Row = {
  scope: string;
  request: string;
  intent: string;
  state: Receipt["state"] | "bulk";
  plan: string;
  receipt: string;
};
export type PublicationHook = (stage: string) => void;
/** A page-budget rejection before acceptance; operations that write page prose return its receipt. */
export class PageBudgetError extends Error {
  constructor(readonly receipt: Receipt) {
    super(receipt.message);
  }
}
