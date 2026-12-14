import { expectTypeOf } from "vitest";

type SqliteRuntime = typeof import("../../src/plugin-sdk/sqlite-runtime.js");
type OpenWorkerStore = SqliteRuntime["openOpenClawAgentSqliteWorkerStore"];
type PublicationSource = Parameters<OpenWorkerStore>[1];
type Execution = Extract<PublicationSource, { execution: unknown }>["execution"];
type Source = Parameters<Execution["prepare"]>[0];
type ReleasedPrepare = (source: Source, signal?: AbortSignal) => Promise<void>;
type ReleasedExecution = {
  readonly agentId: string;
  readonly path: string;
  readonly fileIdentity: Execution["fileIdentity"];
  assertCurrent(): void;
  captureGenerationClaim: Execution["captureGenerationClaim"];
  prepare: ReleasedPrepare;
  runExisting: Execution["runExisting"];
  release(): Promise<void>;
};

const checkReleasedInputs = (
  open: OpenWorkerStore,
  options: Parameters<OpenWorkerStore>[0],
  worker: Parameters<OpenWorkerStore>[2],
  execution: ReleasedExecution,
) => {
  void open(options, { execution }, worker);
  void open(
    options,
    { execution: { ...execution, capturePreparedGenerationClaim: () => undefined } },
    worker,
  );
};
expectTypeOf(checkReleasedInputs).returns.toBeVoid();
expectTypeOf<Execution["capturePreparedGenerationClaim"]>().toEqualTypeOf<
  () => ReturnType<Execution["captureGenerationClaim"]> | undefined
>();
expectTypeOf<ReleasedPrepare>().toExtend<Execution["prepare"]>();
expectTypeOf<Execution["prepare"]>().toExtend<ReleasedPrepare>();
expectTypeOf<[Source]>().toExtend<Parameters<Execution["prepare"]>>();
expectTypeOf<[Source, AbortSignal]>().toExtend<Parameters<Execution["prepare"]>>();
expectTypeOf<ReturnType<Execution["prepare"]>>().toEqualTypeOf<Promise<void>>();
