/** Model-facing description contracts at the public Bash/process tool factory boundary. */
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as execApprovals from "../infra/exec-approvals.js";
import { withMockedPlatform } from "../test-utils/vitest-spies.js";
import { finalizeAgentTools } from "./agent-tools.finalize.js";
import { EXEC_AUTO_REVIEW_GUIDANCE } from "./bash-tools.descriptions.js";
import { createExecTool } from "./bash-tools.js";
import { createLazyExecTool } from "./lazy-exec-tool.js";

const execDefaults = { host: "gateway", security: "full", ask: "off" } as const;

afterEach(() => vi.restoreAllMocks());

describe("tool descriptions", () => {
  it.each(["auto", "ask"] as const)("shows auto-review guidance only in auto mode: %s", (mode) => {
    for (const createTool of [createExecTool, createLazyExecTool]) {
      const tool = createTool({ ...execDefaults, mode });
      const [finalized] = finalizeAgentTools({
        tools: [tool],
        hookContext: {},
        wrapBeforeToolCallHook: false,
      });
      for (const { description } of [tool, expectDefined(finalized, "finalized exec tool")]) {
        expect(description.includes(EXEC_AUTO_REVIEW_GUIDANCE)).toBe(mode === "auto");
      }
    }
  });

  it.each(["win32"] as const)(
    "keeps exec descriptors stable across approval changes on %s",
    (platform) =>
      withMockedPlatform(platform, () => {
        const file: execApprovals.ExecApprovalsFile = {
          version: 1,
          agents: { main: { allowlist: [] } },
        };
        vi.spyOn(execApprovals, "loadExecApprovals").mockImplementation(() => file);
        const descriptors = () => {
          const tools = [
            createExecTool({ ...execDefaults, agentId: "main" }),
            createLazyExecTool({ ...execDefaults, agentId: "main" }),
          ];
          return JSON.stringify(
            [
              ...tools,
              ...tools.flatMap((tool) =>
                finalizeAgentTools({
                  tools: [tool],
                  hookContext: {},
                  wrapBeforeToolCallHook: false,
                }),
              ),
            ].map(({ name, description, parameters }) => ({ name, description, parameters })),
          );
        };
        const before = descriptors();
        file.agents!.main!.allowlist!.push({
          pattern: "C:\\Tools\\node.exe",
          argPattern: "--version",
        });
        expect(descriptors()).toBe(before);
      }),
  );
});
