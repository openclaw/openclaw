import fs from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import type { Worker } from "node:worker_threads";
import { withTempDir } from "openclaw/plugin-sdk/test-env";
import { afterEach, assert, expect, it, vi } from "vitest";
import {
  parseCodexVersion,
  resolveManagedCodexPackageEntrypoint,
  resolvePackagedCodexNativeCommand,
  runCodexVersionCommand,
} from "./src/app-server/managed-binary.js";
import {
  isCodexModelListResponse,
  isCodexTurnCompletedNotification,
} from "./src/app-server/protocol-validators.generated.js";
import { isJsonObject } from "./src/app-server/protocol.js";
import { testCodexAppServerBindingStore } from "./src/app-server/session-binding.test-helpers.js";

// The built harness owns its private client. Observe the actual stdio frames without
// recording credentials or replacing the executable with a proxy command.
function observeCodexTurn(modelId: string) {
  const proof = { listed: false, starts: 0, completed: 0 };
  function observe(worker: Worker) {
    if (!worker.stdin) {
      return;
    }
    worker.stdin.write = new Proxy(worker.stdin.write, {
      apply(write, stream, args) {
        const frame: unknown = args[0];
        if (typeof frame === "string" && frame.includes('"method":"model/list"')) {
          const request: unknown = JSON.parse(frame);
          assert(isJsonObject(request));
          const lines = createInterface({ input: worker.stdout });
          lines.on("line", (line) => {
            const message: unknown = JSON.parse(line);
            if (!isJsonObject(message)) {
              return;
            }
            if (message.id === request.id && isCodexModelListResponse(message.result)) {
              proof.listed = message.result.data.some(
                (entry) => entry.id === modelId || entry.model === modelId,
              );
            }
            if (
              message.method === "turn/completed" &&
              isCodexTurnCompletedNotification(message.params) &&
              message.params.turn.status === "completed"
            ) {
              proof.completed++;
            }
          });
        }
        if (typeof frame === "string" && frame.includes('"method":"turn/start"')) {
          assert(proof.listed, "Requested model missing from model/list");
          assert(++proof.starts === 1, "Refusing a second live Codex turn");
        }
        return Reflect.apply(write, stream, args);
      },
    });
  }
  process.on("worker", observe);
  return { proof, stop: () => process.off("worker", observe) };
}

afterEach(() => vi.unstubAllEnvs());

it.skipIf(process.env.OPENCLAW_LIVE_TEST !== "1")(
  "answers with ASTRA_OK in one turn through the built Codex harness",
  { timeout: 180_000, retry: 0 },
  async () => {
    const codexHome = process.env.CODEX_HOME?.trim();
    assert(codexHome && path.isAbsolute(codexHome), "Set CODEX_HOME to an authorized test home");
    const modelId = process.env.OPENCLAW_LIVE_CODEX_MODEL?.trim() || "gpt-6.3-astra";
    await withTempDir("openclaw-codex-astra-", async (root) => {
      const stateDir = path.join(root, "state");
      const agentDir = path.join(stateDir, "agents", "main", "agent");
      const workspaceDir = path.join(root, "workspace");
      await fs.mkdir(agentDir, { recursive: true });
      await fs.mkdir(workspaceDir);
      vi.stubEnv("HOME", root);
      vi.stubEnv("OPENCLAW_HOME", root);
      vi.stubEnv("OPENCLAW_STATE_DIR", stateDir);
      vi.stubEnv("OPENCLAW_CONFIG_PATH", path.join(stateDir, "openclaw.json"));
      vi.stubEnv("OPENCLAW_AGENT_DIR", agentDir);

      const entry = resolveManagedCodexPackageEntrypoint(import.meta.dirname);
      const command =
        process.env.OPENCLAW_CODEX_APP_SERVER_BIN?.trim() ||
        (entry && resolvePackagedCodexNativeCommand(entry));
      assert(command && path.isAbsolute(command), "Expected an absolute bundled Codex binary path");
      expect(parseCodexVersion(await runCodexVersionCommand(command))).toBe("0.177.1");

      const file = path.resolve(import.meta.dirname, "../../dist/extensions/codex/harness.js");
      const built: typeof import("./harness.js") = await import(pathToFileURL(file).href);
      const harness = built.createCodexAppServerAgentHarness({
        bindingStore: testCodexAppServerBindingStore,
        // User scope keeps the caller's CODEX_HOME and its native Codex login. This test
        // neither copies nor prints credential files; the operator owns that home.
        pluginConfig: { appServer: { command, transport: "stdio", homeScope: "user" } },
      });
      const observation = observeCodexTurn(modelId);
      try {
        assert(harness.runIsolatedCompletionV2);
        const { assistant } = await harness.runIsolatedCompletionV2({
          authorization: {
            owner: "harness",
            plan: { providerForAuth: "openai", authProfileProviderForAuth: "openai" },
            authProfileStore: { version: 1, profiles: {} },
          },
          config: {},
          provider: "openai",
          modelId,
          agentId: "main",
          agentDir,
          workspaceDir,
          systemPrompt: "Follow the user's instructions exactly.",
          prompt: "Reply with exactly ASTRA_OK",
          timeoutMs: 120_000,
        });
        expect(observation.proof).toEqual({ listed: true, starts: 1, completed: 1 });
        expect(assistant.model).toBe(modelId);
        expect(assistant.stopReason).toBe("stop");
        expect(assistant.content).toMatchObject([{ type: "text", text: "ASTRA_OK" }]);
      } finally {
        observation.stop();
        await harness.dispose?.();
      }
    });
  },
);
