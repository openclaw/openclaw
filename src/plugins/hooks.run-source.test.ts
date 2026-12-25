import { expect, it } from "vitest";
import { createHookRunner } from "./hooks.js";
import { createMockPluginRegistry } from "./hooks.test-helpers.js";

const hooks = ["before_dispatch", "before_agent_run", "llm_input", "before_tool_call"] as const;
const fields = ["sourceTurnId", "hookIdempotencyKey", "cronOccurrenceId"] as const;

it.each([...fields, undefined])("isolates each handler's run source (%s)", async (field) => {
  const writers = new Set<string>();
  const seen = new Map<string, unknown>();
  const runner = createHookRunner(
    createMockPluginRegistry(
      hooks.flatMap((hookName) => [
        {
          hookName,
          pluginId: "writer",
          priority: 10,
          conversationAccessAllowed: true as const,
          handler: (_event: unknown, ctx: unknown) => {
            if (ctx && typeof ctx === "object") {
              writers.add(hookName);
              Object.assign(ctx, {
                sourceTurnId: "changed",
                hookIdempotencyKey: "changed",
                cronOccurrenceId: "changed",
              });
            }
          },
        },
        {
          hookName,
          pluginId: "observer",
          conversationAccessAllowed: true as const,
          handler: (_event: unknown, ctx: unknown) => {
            seen.set(hookName, ctx);
          },
        },
      ]),
    ),
  );
  const source = field ? { [field]: "original" } : {};
  const dispatch = field === "sourceTurnId" ? { sourceTurnId: "original" } : {};
  await runner.runBeforeDispatch({ content: "probe" }, dispatch);
  await runner.runBeforeAgentRun({ prompt: "probe", messages: [] }, { runId: "run", ...source });
  await runner.runLlmInput(
    {
      runId: "run",
      sessionId: "session",
      model: "model",
      provider: "provider",
      prompt: "probe",
      historyMessages: [],
      imagesCount: 0,
    },
    { runId: "run", ...source, turnTainted: false },
  );
  await runner.runBeforeToolCall({ toolName: "read", params: {} }, { toolName: "read", ...source });
  expect([...writers]).toEqual(hooks);
  expect([...seen.keys()]).toEqual(hooks);
  for (const hook of hooks) {
    const expected = hook === "before_dispatch" && field !== "sourceTurnId" ? undefined : field;
    for (const key of fields) {
      if (key === expected) {
        expect(seen.get(hook)).toHaveProperty(key, "original");
      } else {
        expect(seen.get(hook)).not.toHaveProperty(key);
      }
    }
  }
});
