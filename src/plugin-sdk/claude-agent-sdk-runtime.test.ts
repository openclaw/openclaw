import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createFixtureLifetime } from "../../test/helpers/fixture-lifetime.js";
import { buildClaudeAgentSdkCliBackend } from "./claude-agent-sdk-runtime.js";
import { resetFacadeLoaderStateForTest } from "./facade-loader.js";

const lifetime = createFixtureLifetime();
afterEach(async () => {
  resetFacadeLoaderStateForTest();
  vi.unstubAllEnvs();
  await lifetime.cleanup();
});

it("registers the shared descriptor without loading the full provider runtime", () => {
  const parent = path.resolve("dist-runtime", "extensions");
  fs.mkdirSync(parent, { recursive: true });
  const root = lifetime.createTempDir(".claude-descriptor-", parent);
  const owner = path.join(root, "anthropic");
  fs.mkdirSync(owner);
  fs.writeFileSync(path.join(owner, "package.json"), '{"type":"module"}');
  fs.writeFileSync(path.join(owner, "api.js"), 'throw new Error("full provider loaded");');
  fs.writeFileSync(
    path.join(owner, "cli-backend-api.js"),
    "export const buildClaudeAgentSdkCliBackend = (options) => ({ id: options.backendId });",
  );
  vi.stubEnv("OPENCLAW_BUNDLED_PLUGINS_DIR", root);
  expect(buildClaudeAgentSdkCliBackend({ backendId: "zai-claude-agent-sdk" })).toEqual({
    id: "zai-claude-agent-sdk",
  });
});
