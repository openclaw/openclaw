export interface MaintainerQueueRow {
  number: number;
  url: string;
  head: string;
  updatedAt: string;
  task: "review" | "maintainer decision" | "authorize CI" | "proof decision";
  since: string;
  days: number;
  stage: "ready" | "waiting" | "area-review" | "decision-needed" | "overdue";
  evidence: string[];
  assignees: string[];
  reviewers: string[];
  teams: string[];
  deferral: { owner: string; revisitAt: string; evidence: string; due: boolean } | null;
  nextAction: string;
}

export interface MaintainerQueuePage {
  repository: string;
  sourceRevision: string;
  refreshedAt: string;
  after: string | null;
  next: string | null;
  totalOpen: number | null;
  scanned: number;
  complete: boolean;
  rows: MaintainerQueueRow[];
  gaps: Array<{
    number?: number;
    reason: "changed" | "unverified" | "inventory" | "read" | "interrupted" | "deferral";
  }>;
}

export function maintainerQueuePages(options: {
  github: unknown;
  context: { repo: { owner: string; repo: string }; sha: string };
  now?: () => number;
  after?: string | null;
}): AsyncGenerator<MaintainerQueuePage>;
