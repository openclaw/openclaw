import { expect, it } from "vitest";
import { readQaScenarioById } from "./scenario-catalog.js";
import { runLoadedScenarioFlow } from "./scenario-flow-runner.test-support.js";

it.each(["success", "refused", "inspect failed"])(
  "stages Kitchen Sink before activation and isolates adversarial probes: %s",
  async (outcome) => {
    const scenario = readQaScenarioById("kitchen-sink-live-openai");
    const { flow, config } = scenario.execution;
    if (!flow || !config || !Array.isArray(config.requiredAdversarialDiagnostics)) {
      throw new Error("missing Kitchen Sink fixture");
    }
    const id = "openclaw-kitchen-sink-fixture";
    let text = "{}";
    const entry = () => JSON.parse(text).plugins?.entries?.[id];
    const calls: string[] = [];
    const first = flow.steps[0]!;
    const list = first.actions.findIndex(
      (action) =>
        action !== null &&
        typeof action === "object" &&
        "saveAs" in action &&
        action.saveAs === "pluginList",
    );
    expect(list).toBeGreaterThan(0);
    const diagnostics = config.requiredAdversarialDiagnostics.map((message) => ({
      level: "error",
      message,
    }));
    const run = runLoadedScenarioFlow(scenario.id, {
      flow: {
        steps: [{ name: first.name, actions: first.actions.slice(0, list) }, flow.steps.at(-1)!],
      },
      api: {
        fs: {
          readFile: async () => text,
          writeFile: async (_path: string, value: string) => {
            text = value;
          },
        },
        env: {
          gateway: {
            configPath: "qa.json",
            restartAfterStateMutation: async (
              mutate: (ctx: { configPath: string }) => Promise<void>,
            ) => {
              await mutate({ configPath: "qa.json" });
              expect(entry().config.personality).toBe("conformance");
            },
          },
        },
        runQaCli: async (_env: unknown, args: string[]) => {
          calls.push(args[1]!);
          if (args[1] === "install") {
            expect(args).toContain("npm:@openclaw/kitchen-sink@0.4.2");
            expect(args).toContain("--no-enable");
            expect(args).toContain("--accept-capabilities");
          } else if (args[1] === "enable") {
            expect(args).toEqual(["plugins", "enable", id, "--accept-capabilities"]);
            expect(entry()).toMatchObject({
              enabled: false,
              config: { personality: "conformance" },
            });
            if (outcome === "refused") {
              throw new Error("consent refused");
            }
            const cfg = JSON.parse(text);
            cfg.plugins.entries[id].enabled = true;
            text = JSON.stringify(cfg);
          } else {
            expect(args).toEqual(["plugins", "inspect", id, "--runtime", "--json"]);
            expect(entry().config.personality).toBe("adversarial");
            if (outcome === "inspect failed") {
              throw new Error("inspect failed");
            }
            return { diagnostics };
          }
          return undefined;
        },
      },
    });
    if (outcome === "refused") {
      await expect(run).rejects.toThrow("consent refused");
      expect(calls).toEqual(["install", "enable"]);
      expect(entry().enabled).toBe(false);
      return;
    }
    if (outcome === "inspect failed") {
      await expect(run).rejects.toThrow("inspect failed");
    } else {
      await run;
    }
    expect(calls).toEqual(["install", "enable", "inspect"]);
    expect(entry()).toMatchObject({ enabled: true, config: { personality: "conformance" } });
  },
);
