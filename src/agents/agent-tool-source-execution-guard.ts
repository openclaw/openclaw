import { AsyncLocalStorage } from "node:async_hooks";
import {
  composeSessionSourceAssertion,
  runWithSessionSourceScope,
  type SessionSourceAssertion,
} from "../config/sessions/session-source-authority.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { copyAgentToolMetadata } from "./agent-tool-metadata.js";
import type { AnyAgentTool } from "./agent-tools.types.js";

const executionBudgetContext = resolveGlobalSingleton(
  Symbol.for("openclaw.agentToolExecutionBudgetContext"),
  () => new AsyncLocalStorage<{ admit: () => void }>(),
);

export function createAgentToolExecutionBudget(params: {
  maxToolCalls?: number;
  signal: AbortSignal;
  abort: (reason: Error) => void;
  isCurrent?: () => boolean;
}) {
  let toolCalls = 0;
  let active = true;
  const assertCurrent = () => {
    params.signal.throwIfAborted();
    try {
      if (!active || params.isCurrent?.() === false) {
        throw new Error("Agent tool execution scope is no longer active");
      }
    } catch (error) {
      if (error instanceof Error) {
        params.abort(error);
      }
      throw error;
    }
  };
  const admit = () => {
    assertCurrent();
    if (params.maxToolCalls !== undefined && toolCalls >= params.maxToolCalls) {
      const error = new Error("Agent tool-call budget exhausted");
      params.abort(error);
      throw error;
    }
    toolCalls += 1;
  };
  return {
    get toolCalls() {
      return toolCalls;
    },
    async run<T>(run: () => Promise<T>): Promise<T> {
      try {
        return await executionBudgetContext.run({ admit }, run);
      } finally {
        active = false;
      }
    },
  };
}

export function captureAgentToolExecutionBudget(): (() => void) | undefined {
  return executionBudgetContext.getStore()?.admit;
}

export function runWithAgentToolSourceExecutionScope<T>(
  source: SessionSourceAssertion | undefined,
  run: () => Promise<T>,
): Promise<T> {
  return runWithSessionSourceScope(source, run, { checkAfter: false });
}

const SOURCE_EXECUTION_GUARD = Symbol.for("openclaw.agentToolSourceExecutionGuard");
type GuardedAgentTool = AnyAgentTool & { [SOURCE_EXECUTION_GUARD]?: SessionSourceAssertion };

function appendSourceExecutionGuard(tool: GuardedAgentTool, guard: SessionSourceAssertion): void {
  const inherited = tool[SOURCE_EXECUTION_GUARD];
  if (inherited === guard) {
    return;
  }
  Object.defineProperty(tool, SOURCE_EXECUTION_GUARD, {
    value: inherited ? composeSessionSourceAssertion([inherited, guard]) : guard,
    configurable: true,
    enumerable: false,
  });
}

export function bindAgentToolSourceExecutionGuard(
  tool: AnyAgentTool,
  guard: SessionSourceAssertion,
): AnyAgentTool {
  const bound = copyAgentToolMetadata(tool, { ...tool });
  copyAgentToolSourceExecutionGuard(tool, bound);
  appendSourceExecutionGuard(bound, guard);
  return bound;
}

export function copyAgentToolSourceExecutionGuard(
  source: GuardedAgentTool,
  target: GuardedAgentTool,
): void {
  const guard = source[SOURCE_EXECUTION_GUARD];
  if (guard) {
    appendSourceExecutionGuard(target, guard);
  }
}

export function runAgentToolSourceExecutionGuard(tool: GuardedAgentTool): void {
  tool[SOURCE_EXECUTION_GUARD]?.();
}

export function runWithBoundAgentToolSourceExecutionScope<T>(
  tool: GuardedAgentTool,
  run: () => Promise<T>,
): Promise<T> {
  return runWithAgentToolSourceExecutionScope(tool[SOURCE_EXECUTION_GUARD], async () => {
    runAgentToolSourceExecutionGuard(tool);
    return run();
  });
}
