import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { expect, it } from "vitest";
import { isLiveTestEnabled } from "../agents/live-test-config.js";
import { captureRuntimeConfigAsyncReader } from "../config/config.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { createNonExitingRuntime } from "../runtime.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { applySystemAgentSetup } from "./setup-apply.js";
import { activateSetupInference } from "./setup-inference-activate.js";

const modelId = process.env.LLAMA_SERVER_LIVE_MODEL_ID?.trim();

it.runIf(isLiveTestEnabled(["LLAMA_SERVER_LIVE_TEST"]) && modelId)(
  "recovers first-agent enrollment when a verified model change is not applied",
  { timeout: 180_000 },
  async () => {
    await withOpenClawTestState(
      { label: "first-agent-activation", applyEnv: true },
      async (state) => {
        await captureRuntimeConfigAsyncReader()();
        const read = async (): Promise<OpenClawConfig> =>
          JSON.parse(await fs.readFile(state.configPath, "utf8"));
        const runtime = createNonExitingRuntime();
        const access = {
          kind: "provider-auto:llama-cpp-existing-server",
          modelRef: `llama-cpp/${modelId}`,
          agentId: "main",
          workspace: state.workspaceDir,
          surface: "gateway",
          runtime,
          activationConfirmed: true,
        } as const;
        const signedIn = await activateSetupInference({ ...access, selectModel: false });
        expect(signedIn.ok, signedIn.ok ? undefined : signedIn.error).toBe(true);
        let finish: (() => Promise<boolean>) | undefined;
        const selected = await activateSetupInference({
          ...access,
          onActivationCompletion: (complete) => {
            finish = complete;
          },
        });
        expect(selected.ok, selected.ok ? undefined : selected.error).toBe(true);
        const selectedConfig = await read();
        expect(selectedConfig.agents?.defaults?.model).toBeDefined();
        expect(Object.keys(selectedConfig.agents?.entries ?? {})).toEqual([]);
        assert(finish);
        await expect(finish()).rejects.toThrow(/restored on disk|did not complete activation/);
        const restored = await read();
        expect(restored.agents?.defaults?.model).toBeUndefined();
        expect(Object.keys(restored.agents?.entries ?? {})).toEqual([]);
        expect(restored.plugins?.slots?.memory).toBeUndefined();
        await applySystemAgentSetup({
          workspace: state.workspaceDir,
          firstAgent: { name: "ember" },
          runtime,
          surface: "gateway",
          installDaemon: false,
        });
        expect((await read()).plugins?.entries?.["active-memory"]?.config?.agents).toEqual([
          "ember",
        ]);
      },
    );
  },
);
