import { beforeEach, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { handleSkillsInstall } from "./skills-install.js";
import { callGatewayHandler } from "./skills.test-helpers.js";

const execute = vi.hoisted(() => vi.fn());
// mock-isolation: The service is the effect boundary; request validation and target selection stay real.
vi.mock("../../plugins/dependency-skills.js", () => ({ installPluginSkillDependency: execute }));
const config: OpenClawConfig = {
  agents: {
    entries: { alpha: { workspace: "/fixture/alpha" }, beta: { workspace: "/fixture/beta" } },
  },
};
const params = {
  source: "plugin",
  plugin: { source: "installed", pluginId: "mail", skillName: "gog", version: "1.0.0" },
  installId: "brew",
  digest: "a".repeat(64),
};

beforeEach(() => {
  execute.mockReset().mockImplementation(async (request) => {
    request.beforePersistentApply();
    return { ok: true, message: "Installed", stdout: "", stderr: "", code: 0 };
  });
});

it("installs global plugin CLI requirements without choosing an agent workspace", async () => {
  const result = await callGatewayHandler(
    { "skills.install": handleSkillsInstall },
    "skills.install",
    params,
    { context: { getRuntimeConfig: () => config } },
  );
  expect(result.ok).toBe(true);
  expect(execute).toHaveBeenCalledExactlyOnceWith({
    source: params.plugin,
    digest: params.digest,
    installId: "brew",
    config,
    timeoutMs: undefined,
    beforePersistentApply: expect.any(Function),
  });
  expect(execute.mock.calls[0]![0]).not.toHaveProperty("workspaceDir");
});

it("still rejects an invalid explicitly supplied agent origin", async () => {
  const result = await callGatewayHandler(
    { "skills.install": handleSkillsInstall },
    "skills.install",
    { ...params, agentId: "missing" },
    { context: { getRuntimeConfig: () => config } },
  );
  expect(result.ok).toBe(false);
  expect(result.error).toMatchObject({
    code: "INVALID_REQUEST",
    message: expect.stringContaining("unknown agent id"),
  });
  expect(execute).not.toHaveBeenCalled();
});
