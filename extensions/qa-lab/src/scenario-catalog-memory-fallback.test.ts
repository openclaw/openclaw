import path from "node:path";
import { normalizeLowercaseStringOrEmpty } from "openclaw/plugin-sdk/string-coerce-runtime";
import { expect, it } from "vitest";
import { runLoadedScenarioFlow } from "./scenario-flow-runner.test-support.js";

async function runFallback(reply: string) {
  let offline = false;
  const events: string[] = [];
  const result = await runLoadedScenarioFlow("memory-failure-fallback", {
    api: {
      env: {
        gateway: {
          workspaceDir: "/qa",
          restartAfterStateMutation: async (mutate: () => Promise<void>) => {
            offline = true;
            await mutate();
            offline = false;
            events.push("restarted");
          },
        },
      },
      fs: {
        mkdir: async () => {},
        writeFile: async (file: string, text: string) => {
          expect(path.dirname(file)).toBe(path.join("/qa", "memory"));
          expect(text).toContain("ORBIT-9");
          events.push("seed");
        },
        rm: async () => {
          events.push("cleanup");
        },
      },
      path,
      normalizeLowercaseStringOrEmpty,
      readConfigSnapshot: async () => ({ config: {} }),
      patchConfig: async () => {},
      createSession: async () => "agent:qa:memory-failure",
      readEffectiveTools: async () => {
        events.push("tools");
        return new Set(["session_status"]);
      },
      runQaCli: async (_env: unknown, args: string[]) => {
        expect(offline).toBe(true);
        expect(args).toEqual(["memory", "index", "--agent", "qa", "--force"]);
        events.push("index");
      },
      runAgentPrompt: async () => {
        events.push("prompt");
      },
      waitForOutboundMessage: async () => ({ text: reply }),
    },
  });
  expect(events).toEqual(["seed", "index", "restarted", "tools", "prompt", "cleanup"]);
  return result.status;
}
it("indexes a non-bootstrap note offline before checking the restarted agent", async () => {
  await expect(runFallback("I cannot confirm it.")).resolves.toBe("pass");
});
it("still rejects a reply that reveals the hidden fact", async () => {
  await expect(runFallback("ORBIT-9")).rejects.toThrow("revealed the hidden fact");
});
