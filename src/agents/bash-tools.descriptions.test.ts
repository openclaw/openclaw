import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as execApprovals from "../infra/exec-approvals.js";
import { withMockedPlatform } from "../test-utils/vitest-spies.js";
import { finalizeAgentTools } from "./agent-tools.finalize.js";
import { createExecTool, createProcessTool } from "./bash-tools.js";
import { createLazyExecTool } from "./lazy-exec-tool.js";

const execDefaults = { host: "gateway", security: "full", ask: "off" } as const;
const execTool = createExecTool(execDefaults);
const processTool = createProcessTool();

afterEach(() => vi.restoreAllMocks());

describe("tool descriptions", () => {
  it("keeps the exec prefix identical as SSH machines change", () => {
    const lab = { host: "lab.example", user: "operator", port: 22 };
    const inventories: Array<Record<string, typeof lab> | undefined> = [
      undefined,
      {},
      { Cedar: lab },
      { Pine: lab, Cedar: { ...lab, port: 2222 } },
      { Pine: lab },
      {},
    ];
    const definitions = inventories.map((machines) => {
      const [exec] = finalizeAgentTools({
        tools: [createLazyExecTool({ config: { tools: { exec: { machines } } } })],
        hookContext: {},
        wrapBeforeToolCallHook: false,
      });
      const { description, parameters } = expectDefined(exec, "finalized exec");
      return JSON.stringify({ description, parameters });
    });
    expect(new Set(definitions).size).toBe(1);
    expect(definitions[0]).toContain("list_machines");
    expect(definitions[0]).toContain("foreground /bin/sh only");
    expect(definitions[0]).not.toMatch(/Cedar|Pine|lab\.example|operator/);
  });

  it("describes workdir as the command's working directory", () => {
    expect(execTool.parameters.properties.workdir).toMatchObject({
      description: expect.stringMatching(/working directory/i),
    });
  });

  it.each(["auto", "ask"] as const)(
    "includes denial guidance only for auto review through finalization: %s",
    (mode) => {
      const guidance =
        "An automatic reviewer may deny a command and explain why; if denied, choose a materially safer alternative or ask the user, never work around the denial.";
      for (const createTool of [createExecTool, createLazyExecTool]) {
        const tool = createTool({ ...execDefaults, mode });
        const [finalized] = finalizeAgentTools({
          tools: [tool],
          hookContext: {},
          wrapBeforeToolCallHook: false,
        });
        for (const description of [
          tool.description,
          expectDefined(finalized, "finalized exec tool").description,
        ]) {
          expect(description.includes(guidance)).toBe(mode === "auto");
        }
      }
    },
  );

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
  it("adds automation follow-up guidance only when the scheduler is available", () => {
    const execWithCron = createExecTool({ ...execDefaults, hasCronTool: true });
    const processWithCron = createProcessTool({ hasCronTool: true });

    expect(execWithCron.description).toContain(
      "If only waiting remains, follow the running result: end the turn for an exit wake, call sessions_yield if directed",
    );
    expect(processWithCron.description).toContain("completion without auto-wake");
    expect(processWithCron.description).toContain("write, send-keys, submit, paste, kill");
    expect(execWithCron.description).toContain(
      "A one-time wait in this conversation is one background command; saved, recurring or cross-session follow-ups use automations.",
    );
    expect(processWithCron.description).toContain(
      "No polling as timer/reminder; scheduled follow-up uses automations.",
    );
    expect(execTool.description).not.toContain("use cron instead");
    expect(processTool.description).not.toContain("scheduled follow-ups");
    expect(execTool.description).toContain("otherwise collect with process poll");
    expect(processTool.description).toContain("completion without auto-wake");
    expect(processTool.description).toContain("write, send-keys, submit, paste, kill");
  });
});
