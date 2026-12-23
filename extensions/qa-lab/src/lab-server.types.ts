import type { QaBusState } from "./bus-state.js";
import type { QaReportCheck } from "./report.js";
import type { QaSelfCheckResult } from "./self-check.js";
import type { StorageReplyHold, StorageReplyPlan } from "./storage-reply-hold.js";

export type QaLabLatestReport = {
  outputPath: string;
  markdown: string;
  generatedAt: string;
};

type QaLabRunStatus = "idle" | "running" | "completed";

export type QaLabScenarioOutcome = {
  id: string;
  name: string;
  status: "pending" | "running" | "pass" | "fail" | "skip";
  details?: string;
  steps?: QaReportCheck[];
  startedAt?: string;
  finishedAt?: string;
};

export type QaLabScenarioRun = {
  kind: "suite" | "self-check";
  status: QaLabRunStatus;
  startedAt?: string;
  finishedAt?: string;
  scenarios: QaLabScenarioOutcome[];
  counts: {
    total: number;
    pending: number;
    running: number;
    passed: number;
    failed: number;
    skipped: number;
  };
};

export type QaLabServerStartParams = {
  storageReply?: StorageReplyPlan;
  repoRoot?: string;
  host?: string;
  port?: number;
  outputPath?: string;
  advertiseHost?: string;
  advertisePort?: number;
  controlUiUrl?: string;
  controlUiProxyToken?: string;
  controlUiProxyTarget?: string;
  uiDistDir?: string;
  autoKickoffTarget?: string;
  embeddedGateway?: string;
  sendKickoffOnStart?: boolean;
  selfCheckWaitTimeoutMs?: number;
};

export type QaLabServerHandle = {
  storageReply?: StorageReplyHold["controller"];
  baseUrl: string;
  listenUrl: string;
  state: QaBusState;
  setControlUi: (next: {
    controlUiUrl?: string | null;
    controlUiProxyToken?: string | null;
    controlUiProxyTarget?: string | null;
  }) => void;
  setScenarioRun: (next: Omit<QaLabScenarioRun, "counts"> | null) => void;
  setLatestReport: (next: QaLabLatestReport | null) => void;
  runSelfCheck: () => Promise<QaSelfCheckResult>;
  stop: () => Promise<void>;
};
