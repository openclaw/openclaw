export type AnchorIdentity = {
  path: string;
  dev: bigint;
  ino: bigint;
  uid: bigint;
  mode: bigint;
};
export type CacheLock = {
  cache: string;
  path: string;
  identity: Omit<AnchorIdentity, "path">;
  owner: string;
};
export declare const ANCHOR_PREFIX: string;
export declare const dependencyCacheRoot: () => string;
export declare function claimCreatedAnchor(path: string, creatorPid: number): AnchorIdentity;
export declare function withDependencyCacheLock<T>(
  cache: string,
  operation: (lock: CacheLock) => T,
): T;
export declare function recoverDependencyCache(
  planPath: string,
  planSha256: string,
): {
  state: "recovered" | "already-recovered";
  installations: number;
  planSha256: string;
  retirementPlans?: Array<DependencyRetirementPlan & { stage: string }>;
};
type PhysicalIdentity = { dev: string; ino: string; uid: string; mode: string };
export type DependencyRetirementPlan = {
  version: 1;
  kind: "dependency-cache-retirement";
  cache: string;
  cacheIdentity: PhysicalIdentity;
  ledgerIdentity: PhysicalIdentity;
  key: string;
  installation: PhysicalIdentity;
  lastUsed: number;
  stage?: string;
};
export type DependencyRecoveryOperatorStage = {
  plan: DependencyRetirementPlan;
  path: string;
  identity: PhysicalIdentity;
  side: "precommit" | "committed";
  counterpart: PhysicalIdentity | null;
};
export declare function planDependencyCacheRetirement(
  key: string,
  timeoutMs: number,
): DependencyRetirementPlan;
export declare function retireDependencyCache(
  planPath: string,
  planSha256: string,
  timeoutMs: number,
): { state: "retired"; key: string; planSha256: string };
export declare function holdDependencyCache(
  lock: CacheLock,
  entry: string,
  anchor: AnchorIdentity,
): boolean;
export declare function publishDependencyCache(
  lock: CacheLock,
  stage: string,
  entry: string,
  anchor: AnchorIdentity,
): void;
export declare function stageDependencyCache(
  lock: CacheLock,
  entry: string,
  anchor: AnchorIdentity,
): string;
export declare function collectAndHoldDependencyCache(
  cache: string,
  entry: string,
  anchor: AnchorIdentity,
): boolean;
export declare function holdDependencyCacheForHandoff(
  cache: string,
  entry: string,
  anchor: AnchorIdentity,
  collect?: boolean,
): boolean;
export declare function sweepDependencyCaches(): void;
export declare function assertDependencyTarget(target: string, destination: string): void;
export declare function privateDependencyDonor(root: string, destination: string): boolean;
export declare function collectUnusedDependencyCaches(lock: CacheLock, current?: string): string[];
export declare function retireAnchorDependencies(anchor: AnchorIdentity, retire: () => void): void;

export type DependencyHold = {
  path: string;
  dev: string;
  ino: string;
  uid: string;
  mode: string;
  holds: Array<Omit<DependencyHold, "path" | "holds"> & { key: string }>;
};
export declare function readDependencyHolds(): { cache: string; holds: DependencyHold[] };
export declare function dependencyHoldState(hold: DependencyHold): {
  anchor: "present" | "missing" | "changed";
  created?: string;
  entriesIntact: boolean;
};
export declare function releaseFinishedAnchor(reviewed: DependencyHold): {
  state: "released" | "already-released";
  settled: string[];
  retained: string[];
};
