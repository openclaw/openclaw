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
export const partitionBinding = (vaultId: string, scope: Scope) => `${vaultId}:${scopeKey(scope)}`;
export const blocked = () =>
  new Error(
    "Knowledge publication pending or conflicted; inspect mutation history and retry the original request. No partial catalog returned.",
  );
export type DuplicateRememberPlan = {
  duplicateOnly: true;
  scope: string;
  changes: [{ path: "vault.json" }];
  records: [];
  rememberPlan: PlannedItem[];
};
export type Plan = {
  memoryImportRows?: { requestId: string; path: string; sha256: string; partial?: boolean }[];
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
  restored?: string[];
};
export type Prepared = {
  memoryImportRows?: Plan["memoryImportRows"];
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
type ClaimMemberPlan = {
  scope: string;
  bulk: true;
  files: number[];
  changes: [FileChange];
};

type StoredClaimPlan = Omit<Plan, "record" | "records" | "members"> & {
  records: (Omit<LoadedRecord, "body" | "raw"> & { file: number; bodyAt: number })[];
};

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
export function isSingleRecordUpdate(
  plan: JournalPlan,
  receipt: Pick<Receipt, "operation" | "items">,
): plan is Plan {
  return (
    !("bulk" in plan) &&
    !("duplicateOnly" in plan) &&
    !plan.members &&
    !plan.restored &&
    !plan.rememberPlan &&
    !plan.memoryImportRows &&
    !plan.source &&
    !plan.conversationWindow &&
    plan.changes.length === 2 &&
    plan.records?.length === 1 &&
    !receipt.operation &&
    !receipt.items
  );
}
export type Row = {
  scope: string;
  request: string;
  intent: string;
  state: Receipt["state"] | "bulk";
  plan: string;
  receipt: string;
};
export type PublicationHook = (stage: string) => void;
export class PageBudgetError extends Error {
  constructor(readonly receipt: Receipt) {
    super(receipt.message);
  }
}
