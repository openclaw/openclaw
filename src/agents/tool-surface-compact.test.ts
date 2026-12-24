import { expect, it, vi } from "vitest";
import {
  prepareAgentToolSurfacePresentation,
  resolveAgentToolSurfacePlan,
} from "./tool-surface-model-plan.js";

vi.mock("./model-profiles/base.generated.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./model-profiles/base.generated.js")>()),
  BASE_COMPACT_TOOL_SEARCH_DEFAULTS: Object.freeze({
    enabled: true,
    mode: "tools",
    searchDefaultLimit: 2,
    maxSearchLimit: 3,
  }),
}));

it.each([true, false])(
  "carries the generated compact preset without replacing base defaults (lean: %s)",
  (localModelLean) => {
    const config = {
      agents: { defaults: { experimental: { localModelLean } } },
      tools: { codeMode: false as const },
    };
    const params = {
      config,
      model: localModelLean ? undefined : { toolSearchMode: "tools" as const },
      forceDirectMessageTool: false,
      toolsEnabled: true,
      isRawModelRun: false,
    };
    const plan = resolveAgentToolSurfacePlan(params);
    const compact = { enabled: true, mode: "tools", searchDefaultLimit: 2, maxSearchLimit: 3 };
    expect(plan.toolSearchProfileDefaults).toMatchObject({
      searchDefaultLimit: 8,
      maxSearchLimit: 20,
    });
    expect(plan.toolSearchOrigins).toMatchObject({
      searchDefaultLimit: { kind: "model-default" },
      maxSearchLimit: { kind: "model-default" },
    });
    expect(plan.toolSearchConfig).toEqual(compact);
    expect(prepareAgentToolSurfacePresentation(params).toolSearch).toEqual(compact);
    expect(config.tools).toEqual({ codeMode: false });
  },
);
