import { createSubsystemLogger } from "../../logging/subsystem.js";
import type {
  CodexAppServerExtensionContext,
  CodexAppServerExtensionFactory,
  CodexAppServerExtensionRuntime,
  CodexAppServerToolResultEvent,
} from "../../plugins/codex-app-server-extension-types.js";
import { getPluginValueInstance } from "../../plugins/plugin-instance-scope.js";
import type { AgentToolResult } from "../runtime/index.js";

const log = createSubsystemLogger("agents/harness");

type CodexToolResultHandler = Parameters<CodexAppServerExtensionRuntime["on"]>[1];

export function createCodexAppServerToolResultExtensionRunner(
  ctx: CodexAppServerExtensionContext,
  factories: CodexAppServerExtensionFactory[] = [],
) {
  const handlers: CodexToolResultHandler[] = [];
  const initPromise = (async () => {
    for (const factory of factories) {
      const instance = getPluginValueInstance(factory);
      await factory({
        on(event, handler) {
          if (event === "tool_result") {
            if (instance) {
              instance.run(() => handlers.push(instance.wrap(handler)));
            } else {
              handlers.push(handler);
            }
          }
        },
      });
    }
  })();

  return {
    async applyToolResultExtensions(
      event: CodexAppServerToolResultEvent,
    ): Promise<AgentToolResult<unknown>> {
      await initPromise;
      let lastAcceptedResult = event.result;
      for (const handler of handlers) {
        try {
          const next = await handler({ ...event, result: lastAcceptedResult }, ctx);
          if (next?.result) {
            lastAcceptedResult = next.result;
          }
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          log.warn(`[codex] tool_result extension failed for ${event.toolName}: ${detail}`);
        }
      }
      return lastAcceptedResult;
    },
  };
}
