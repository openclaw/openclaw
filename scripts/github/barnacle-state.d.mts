export const BARNACLE: Map<number, number>;
export const CLAWSWEEPER: number;
export const GITHUB_ACTIONS_BOT: number;
export const READY_FOR_MAINTAINER: string;
export const WAITING: string;
export const DECISION: string;
export const PR_HANDOFFS: readonly string[];
export function trustedClawSweeper(comment: unknown): boolean;
export function sourceMatches(pr: unknown, run: unknown): boolean;
export function ciHandoff(snapshot: unknown): {
  protection?: string;
  needsSourceCheck?: boolean;
  released?: number;
  approvalSince?: number;
  approvalIntervals?: Array<{ since: number; through: number }>;
  task?: string;
  since?: number;
  forkRun?: unknown;
};
export function time(value?: string): number;
export function trustedBarnacle(comment: unknown): boolean;
export function verifiedComment(
  comment: unknown,
  body: string,
  expectedAppId: number,
  existing?: boolean,
): boolean;
export function labelsOf(item: unknown): string[];
export function hasMaintainerMetadata(item: unknown): boolean;
export function cheapProtection(
  item: unknown,
  policy?: "response" | "stale" | "capacity",
): string | null;
export function admissionKey(item: unknown): string;
export function freshTarget(
  github: unknown,
  context: unknown,
  number: number,
): Promise<Record<string, unknown>>;
export function ownershipProtection(io: unknown, item: unknown): Promise<string | null>;
export function securityProtection(comments: unknown[], item: unknown): string | null;
export function humanActivityAt(snapshot: unknown, ignoredComment?: number): number;
export function reader(
  github: unknown,
  checksGithub: unknown,
  context: unknown,
  budget: number,
): unknown;
export function snapshotOf(
  github: unknown,
  checksGithub: unknown,
  io: unknown,
  number: number,
  kind?: "issue" | "pull-request",
  inspectChecks?: boolean,
  reviewScope?: "current-head" | "all-heads",
  changeKey?: typeof admissionKey,
): Promise<Record<string, unknown>>;
export function snapshotAfterComment(
  comment: unknown,
  ...args: Parameters<typeof snapshotOf>
): ReturnType<typeof snapshotOf>;
