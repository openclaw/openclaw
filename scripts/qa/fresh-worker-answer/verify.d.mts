export type WorkerAnswerArmFiles = Readonly<{ frozen: string; export: string; cleanup: string }>;

export type WorkerAnswerRunnerReceipt = Readonly<{
  nativeRunId: string;
  file: string;
  title: string;
  sourcePin: string;
  stdoutSha256: string;
  selectorExit: number | null;
  launcherExit: number | null;
  supervisorExit: number | null;
  containerName: string;
  finalExists: { containerName: string; exit: number | null } | null;
}>;

type Diagnostic = {
  reason?: string;
  contradiction?: {
    type: "missing-B-terminal" | "wrong-B-terminal-answer" | "wrong-B-active-answer";
    rowCount?: 0;
    invocationId: string;
    file: string;
    title: string;
    arm: string;
    key: ReadonlyArray<string | number>;
    readId: string;
    terminalSha256?: string;
    branchSha256?: string;
  };
  arms?: ReadonlyArray<{ status: string; reason: string }>;
  runtime?: { status: "INCONCLUSIVE" | "RUN_FAILED"; reason: string; exitCode: 1 | 2 };
};

export type WorkerAnswerReview = Diagnostic &
  (
    | { status: "CONSISTENT_EXPORT_ONLY" | "CONSISTENT_RECEIPTS_ONLY"; exitCode: 0 }
    | { status: "REJECTED_EXPORT" | "RUN_FAILED"; exitCode: 1 }
    | { status: "INCONCLUSIVE"; exitCode: 2 }
  );

export function reviewFreshWorkerAnswerFiles(
  control: WorkerAnswerArmFiles,
  replacement: WorkerAnswerArmFiles,
): WorkerAnswerReview;

export function verifyFreshWorkerAnswer(
  stdoutBytes: Buffer,
  runner: WorkerAnswerRunnerReceipt,
): WorkerAnswerReview;
