import { randomUUID } from "node:crypto";
import path from "node:path";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { afterAll, beforeAll, expect, it } from "vitest";
import { sessionManagerReadTranscriptBranch } from "../agents/sessions/session-manager-view-types.js";
import { SessionManager } from "../agents/sessions/session-manager.js";
import { resolveSessionStorePathCore } from "../config/sessions/paths.js";
import { loadSessionEntry } from "../config/sessions/session-accessor.js";
import { resolveBundledPluginPublicModulePath } from "../test-utils/bundled-plugin-public-surface.js";
import { deleteTestEnvValue, setTestEnvValue } from "../test-utils/env.js";
import { createChatFixture, sendChatAndWait } from "./gateway-chat-fixture.test-support.js";
import { waitForTestChatRun } from "./test-helpers.e2e.js";

const chat = createChatFixture("tool-policy-secrets", {
  configure: (config) => {
    const manifest = resolveBundledPluginPublicModulePath({
      pluginId: "parallel",
      artifactBasename: "index.js",
    });
    deleteTestEnvValue("OPENCLAW_DISABLE_BUNDLED_PLUGINS");
    setTestEnvValue("OPENCLAW_BUNDLED_PLUGINS_DIR", path.dirname(path.dirname(manifest)));
    setTestEnvValue("TEST_PARALLEL_KEY", "parallel-test-key");
    setTestEnvValue("TEST_DEEPSEEK_KEY", "deepseek-test-key");
    const key = (id: string) => ({
      enabled: true,
      config: { webSearch: { apiKey: { source: "env" as const, provider: "default", id } } },
    });
    return {
      ...config,
      tools: { web: { search: { enabled: true, provider: "parallel" } } },
      plugins: {
        allow: ["parallel", "deepseek"],
        entries: { parallel: key("TEST_PARALLEL_KEY"), deepseek: key("TEST_DEEPSEEK_KEY") },
      },
    };
  },
});

beforeAll(() => chat.start(), 120_000);
afterAll(() => chat.close());

it(
  "keeps the saved tool rules when the system starts the next turn",
  { timeout: 120_000 },
  async ({ signal }) => {
    const sessionKey = "agent:main:tool-policy";
    const policies = async () => {
      const storePath = resolveSessionStorePathCore(undefined, { agentId: "main" });
      const entry = loadSessionEntry({ agentId: "main", sessionKey, storePath });
      const manager = await SessionManager.openAsync({
        agentId: "main",
        sessionId: entry!.sessionId,
        sessionKey,
        storePath,
      });
      return manager[sessionManagerReadTranscriptBranch]().flatMap((saved) =>
        saved.type === "custom" &&
        saved.customType === "openclaw.system-prompt" &&
        isRecord(saved.data) &&
        typeof saved.data.toolPolicy === "string"
          ? [saved.data.toolPolicy]
          : [],
      );
    };
    await sendChatAndWait(chat.client, sessionKey, "Hello.");
    const accepted = await chat.client.request<{ runId: string }>("agent", {
      sessionKey,
      message: "A background check finished.",
      deliver: false,
      idempotencyKey: randomUUID(),
    });
    expect((await waitForTestChatRun(chat.client, accepted.runId, signal)).status).toBe("ok");
    await sendChatAndWait(chat.client, sessionKey, "And now?");
    const saved = await policies();
    expect(saved.length).toBeGreaterThan(0);
    expect(new Set(saved).size).toBe(1);
    expect(chat.errors).toEqual([]);
  },
);
