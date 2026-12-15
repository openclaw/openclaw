import path from "node:path";
import { fileURLToPath } from "node:url";
import { embeddedAgentLog } from "openclaw/plugin-sdk/agent-harness-runtime";
import { withTempDir } from "openclaw/plugin-sdk/test-env";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CodexAppServerClient } from "./client.js";
import { resolveCodexAppServerRuntimeOptions } from "./config.js";
import { setManagedCodexPluginRoot } from "./managed-binary.js";
import { listAllCodexAppServerModels } from "./models.js";
import type { CodexAppServerScopedRequest } from "./request.js";
import { createIsolatedCodexAppServerClient } from "./shared-client.js";
import {
  createParams,
  resetThreadLifecycleTestFixtures,
  startOrResumeThread,
} from "./thread-lifecycle.test-fixtures.js";

const LIVE =
  process.env.OPENCLAW_LIVE_TEST === "1" &&
  process.env.OPENCLAW_LIVE_CODEX_MULTI_AGENT_VERSION === "1";
const describeLive = LIVE ? describe : describe.skip;

describeLive("Codex multi-agent version real-binary lifecycle", () => {
  beforeEach(() => {
    setManagedCodexPluginRoot(fileURLToPath(new URL("../../", import.meta.url)));
  });

  afterEach(() => {
    resetThreadLifecycleTestFixtures();
    setManagedCodexPluginRoot(undefined);
  });

  it("starts a new thread when the model/list multi-agent version changes", async () => {
    await withTempDir("openclaw-codex-multi-agent-", async (root) => {
      const workspace = path.join(root, "workspace");
      const runtime = resolveCodexAppServerRuntimeOptions({ env: {} });
      const agentDir = path.join(root, "agent");
      const sessionFile = path.join(root, "session.jsonl");
      const withClient = async <T>(run: (client: CodexAppServerClient) => Promise<T>) => {
        const client = await createIsolatedCodexAppServerClient({
          startOptions: runtime.start,
          agentDir,
          authProfileId: null,
          timeoutMs: 60_000,
        });
        try {
          return await run(client);
        } finally {
          await client.closeAndWait();
        }
      };
      const turn = (modelId: string) =>
        withClient(async (client) => {
          const params = createParams(sessionFile, workspace);
          params.disableTools = false;
          params.provider = "openai";
          params.modelId = modelId;
          params.model = { ...params.model, id: modelId, name: modelId, provider: "openai" };
          return await startOrResumeThread({
            client,
            params,
            signal: AbortSignal.timeout(60_000),
            cwd: workspace,
            dynamicTools: [],
            appServer: runtime,
          });
        });

      const { models } = await withClient((client) =>
        listAllCodexAppServerModels({
          includeHidden: true,
          request: <T>({ method, requestParams }: Parameters<CodexAppServerScopedRequest>[0]) =>
            client.request<T>(method, requestParams, { timeoutMs: 60_000 }),
        }),
      );
      const version = (id: string) => models.find((model) => model.id === id)?.multiAgentVersion;
      expect([version("gpt-5.6-luna"), version("gpt-6-sol")]).toEqual(["v1", "v2"]);

      const debug = vi.spyOn(embeddedAgentLog, "debug");
      const luna = await turn("gpt-5.6-luna");
      const sol = await turn("gpt-6-sol");

      expect(debug).toHaveBeenCalledWith(
        "codex app-server multi-agent version changed; starting a new thread",
        { threadId: luna.threadId, bindingModel: "gpt-5.6-luna", requestedModel: "gpt-6-sol" },
      );
      expect(sol.threadId).not.toBe(luna.threadId);
      expect(sol).toMatchObject({ model: "gpt-6-sol", lifecycle: { action: "started" } });
    });
  }, 180_000);
});
