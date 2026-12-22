import { expectTypeOf } from "vitest";
import type { AgentHarnessAttemptResult } from "../../src/agents/harness/types.js";

type LegacyResult = Exclude<AgentHarnessAttemptResult, { terminal: unknown }>;
expectTypeOf<
  Pick<LegacyResult, "timedOutDuringToolExecution" | "timedOutByRunBudget">
>().toEqualTypeOf<{
  timedOutDuringToolExecution?: boolean;
  timedOutByRunBudget?: boolean;
}>();
