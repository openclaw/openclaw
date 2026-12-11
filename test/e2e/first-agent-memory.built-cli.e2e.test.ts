import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import type { OpenClawConfig } from "../../src/config/types.openclaw.js";
import { createOpenClawTestInstance } from "../helpers/openclaw-test-instance.js";

it.for(["continue", "replace"] as const)(
  "resolves the first agent when a Models key save is followed by %s",
  { timeout: 180_000 },
  async (mode, { onTestFinished }) => {
    const token = randomUUID();
    const instance = await createOpenClawTestInstance({
      name: `first-agent-memory-${mode}`,
      entrypoint: ["openclaw.mjs"],
      gatewayToken: token,
      gatewayArgs: ["--auth", "token"],
      env: {
        OPENCLAW_GATEWAY_TOKEN: token,
        OPENCLAW_TEST_MINIMAL_GATEWAY: undefined,
        OPENCLAW_SKIP_PROVIDERS: undefined,
        OPENCLAW_BUNDLED_PLUGINS_DIR: undefined,
        OPENCLAW_DISABLE_BUNDLED_PLUGINS: undefined,
      },
    });
    onTestFinished(instance.cleanup);
    await fs.rm(instance.configPath);
    const read = async (): Promise<OpenClawConfig> =>
      JSON.parse(await fs.readFile(instance.configPath, "utf8"));
    const cli = async (args: string[]) => {
      const result = await instance.cli(args, { timeoutMs: 60_000 });
      expect(result.code, result.stderr).toBe(0);
      return result.stdout;
    };
    await instance.startGateway();
    await cli([
      "gateway",
      "call",
      "models.authSetApiKey",
      "--url",
      instance.url,
      "--token",
      token,
      "--params",
      JSON.stringify({ provider: "llama-cpp", agentId: "main", apiKey: "local-test-key" }),
    ]);
    await instance.stopGateway();
    const model = "llama-cpp/first-agent";
    const saved = await read();
    expect(saved.auth?.profiles?.["llama-cpp:manual"]?.provider).toBe("llama-cpp");
    const next: OpenClawConfig = mode === "continue" ? saved : { agents: { defaults: { model } } };
    const replacement = instance.configPath + ".next";
    await fs.writeFile(replacement, JSON.stringify(next, null, 4));
    await fs.rename(replacement, instance.configPath);
    await cli(["models", "set", model]);
    expect((await read()).plugins?.entries?.["active-memory"]?.config?.agents).toBeUndefined();
    await cli([
      "onboard",
      "--non-interactive",
      "--accept-risk",
      "--mode",
      "local",
      "--agent-name",
      "ember",
      "--workspace",
      path.join(instance.homeDir, "ember"),
      "--auth-choice",
      "skip",
      "--skip-daemon",
      "--skip-health",
      "--skip-skills",
      "--skip-search",
      "--skip-channels",
      "--skip-ui",
      "--json",
    ]);
    const result = await read();
    expect(Object.keys(result.agents?.entries ?? {})).toEqual(["ember"]);
    expect(result.plugins?.slots?.memory).toBe(mode === "continue" ? "knowledge" : undefined);
    expect(result.plugins?.entries?.["active-memory"]?.config?.agents).toEqual(
      mode === "continue" ? ["ember"] : undefined,
    );
  },
);
