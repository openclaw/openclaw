import { beforeEach, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../config/config.js";
import { createDoctorPrompterFixture as createPrompter } from "../flows/doctor-health-context.test-support.js";

const { agentIds, resolveActiveMemoryBackendConfig, maybeRepairWorkspaceMemoryHealth } = vi.hoisted(
  () => ({
    agentIds: vi.fn<() => string[]>(),
    resolveActiveMemoryBackendConfig:
      vi.fn<() => { backend: "builtin" } | { backend: "provider-runtime"; providerId: string }>(),
    maybeRepairWorkspaceMemoryHealth: vi.fn(async () => undefined),
  }),
);
// mock-isolation: Keep agent discovery and workspace health inside the fixture.
vi.mock("../agents/agent-scope.js", () => ({
  listAgentIds: agentIds,
  resolveAgentDir: (_cfg: OpenClawConfig, id: string) => `/tmp/${id}`,
  resolveAgentWorkspaceDir: (_cfg: OpenClawConfig, id: string) => `/tmp/${id}/workspace`,
}));
// mock-isolation: Supply backend selection without loading the plugin runtime.
vi.mock("../plugins/memory-runtime.js", () => ({ resolveActiveMemoryBackendConfig }));
// mock-isolation: Observe repair routing without running real workspace repairs.
vi.mock("./doctor-workspace.js", () => ({ maybeRepairWorkspaceMemoryHealth }));
import { maybeRepairMemoryRecallHealth } from "./doctor-memory-recall.js";

beforeEach(() => {
  agentIds.mockReset().mockReturnValue(["agent-default", "secondary"]);
  resolveActiveMemoryBackendConfig.mockReset().mockReturnValue({ backend: "builtin" });
  maybeRepairWorkspaceMemoryHealth.mockClear();
});

it.each(["provider-runtime", "builtin"] as const)("routes %s workspace health", async (backend) => {
  if (backend === "provider-runtime") {
    resolveActiveMemoryBackendConfig.mockReturnValue({ backend, providerId: "records" });
  }
  const prompter = createPrompter(true, true);
  await maybeRepairMemoryRecallHealth({ cfg: {}, prompter });
  if (backend === "provider-runtime") {
    expect(maybeRepairWorkspaceMemoryHealth).not.toHaveBeenCalled();
  } else {
    expect(maybeRepairWorkspaceMemoryHealth).toHaveBeenCalledTimes(2);
    expect(maybeRepairWorkspaceMemoryHealth).toHaveBeenNthCalledWith(2, {
      prompter,
      scope: { agentId: "secondary", workspaceDir: "/tmp/secondary/workspace", labelAgent: true },
    });
  }
});
