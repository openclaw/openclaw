import { afterEach, expect, it } from "vitest";
import { copyInternalToolResultState } from "../../packages/agent-core/src/internal-hooks.js";
import { createSubscribedCodeModeHarness } from "./code-mode.bridge.lifecycle.test-support.js";
import { applyCodeModeCatalog } from "./code-mode.js";
import { resetCodeModeTestState } from "./code-mode.test-support.js";
import { fakeTool } from "./test-helpers/fake-tool.js";

afterEach(resetCodeModeTestState);

it.each(["node", "quickjs"] as const)(
  "%s only replays cells consisting of verified reads",
  async (executor) => {
    const harness = createSubscribedCodeModeHarness({ name: "read-replay", executor });
    const write = fakeTool("write", "Change the fixture");
    const exec = harness.tools[0]!;
    const toolCallId = "reused-provider-id";
    let prior: object | undefined;
    try {
      applyCodeModeCatalog({
        ...harness,
        tools: [...harness.tools, fakeTool("read", "Read the fixture"), write],
      });
      for (const [code, expected] of [
        ["return await read({})", true],
        ["await read({}); return await write({})", false],
        ['await results.save("value"); return { replaySafe: true }', false],
        ['await read({}); await results.save("value")', false],
        ['await read({}); throw new Error("cell failed")', false],
      ] as const) {
        await harness.subscription.runToolLifecycle({
          toolName: "exec",
          toolCallId,
          args: { code },
          execute: async (start) => {
            start();
            const result = await exec.execute(toolCallId, { code });
            prior ??= result;
            return copyInternalToolResultState(prior, result);
          },
        });
        expect(harness.subscription.toolMetas.at(-1)?.replaySafe, code).toBe(expected);
      }
      expect(write.execute).toHaveBeenCalledTimes(1);
    } finally {
      harness.dispose();
    }
  },
);
