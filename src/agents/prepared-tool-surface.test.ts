import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { toToolDefinitions } from "./agent-tool-definition-adapter.js";
import { finalizeAgentTools } from "./agent-tools.finalize.js";
import { createCoreCodingTools } from "./core-coding-tools.js";
import { projectAgentToolDefinition } from "./prepared-tool-definition.js";
import { prepareCoreToolPolicy } from "./prepared-tool-surface.js";
import { fakeTool } from "./test-helpers/fake-tool.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
describe("prepared core tool policy", () => {
  it.each([
    [undefined, false, false, true, false],
    ["full", false, false, false, false],
    ["full", true, false, true, false],
    ["full", false, true, true, false],
    ["read-only", false, false, true, true],
  ] as const)("resolves session policy (%#)", (mode, required, memory, workspaceOnly, readOnly) => {
    expect(
      prepareCoreToolPolicy({
        config: { tools: { fs: { workspaceOnly: true } } },
        sessionPermissionPolicy: mode ? { root: "/workspace", mode } : undefined,
        requireWorkspaceOnly: required || undefined,
        trigger: memory ? "memory" : "user",
      }),
    ).toMatchObject({
      workspaceOnly,
      readOnly,
      applyPatchEnabled: !readOnly,
      applyPatchContainmentSource: required ? "required-root" : mode ? "session" : "config",
    });
  });

  it.each([
    [" OPENAI/model-a ", "model-a", true],
    ["openai/model-a", "openai/model-a", true],
    ["model-b", "model-a", false],
    ["model-a", undefined, false],
  ] as const)("checks patch model allowlist (%#)", (allowed, modelId, applyPatchEnabled) => {
    expect(
      prepareCoreToolPolicy({
        config: {
          tools: { exec: { applyPatch: { allowModels: [allowed] } } },
          agents: { defaults: { imageMaxDimensionPx: 800 } },
        },
        modelProvider: "openai",
        modelId,
        modelContextWindowTokens: 32000,
        modelHasVision: false,
      }),
    ).toMatchObject({
      applyPatchEnabled,
      applyPatchWorkspaceOnly: false,
      imageSanitization: { maxDimensionPx: 800 },
      modelContextWindowTokens: 32000,
      modelHasVision: false,
    });
  });

  it.each([false, true])(
    "enforces configured containment after policy transport (%#)",
    async (agentScoped) => {
      const restrictions = {
        fs: { workspaceOnly: true },
        exec: { applyPatch: agentScoped ? { allowModels: ["other-model"] } : { enabled: false } },
      };
      const config: OpenClawConfig = agentScoped
        ? {
            tools: { fs: { workspaceOnly: false } },
            agents: { entries: { restricted: { tools: restrictions } } },
          }
        : { tools: restrictions };
      const parent = await fs.realpath(tempDirs.make("prepared-tool-policy-"));
      const root = path.join(parent, "workspace");
      const outside = path.join(parent, "outside.txt");
      await fs.mkdir(root);
      await fs.writeFile(outside, "unchanged");
      const policy = structuredClone(
        prepareCoreToolPolicy({ config, agentId: "restricted", modelId: "model-a" }),
      );
      const tools = createCoreCodingTools({
        ...policy,
        codingRoot: root,
        containmentRoot: root,
        includeBaseCodingTools: true,
        shellTools: "patch-only",
        execDefaults: {},
        processDefaults: {},
      });
      expect(tools.map((tool) => tool.name)).not.toContain("apply_patch");
      for (const name of ["read", "write"]) {
        const tool = tools.find((candidate) => candidate.name === name)!;
        await expect(
          tool.execute(`${name}-outside`, { path: outside, content: "changed" }),
        ).rejects.toThrow(/escapes sandbox root/);
      }
      await expect(fs.readFile(outside, "utf8")).resolves.toBe("unchanged");
      const write = tools.find((tool) => tool.name === "write")!;
      await write.execute("write-inside", { path: "inside.txt", content: "permitted" });
      await expect(fs.readFile(path.join(root, "inside.txt"), "utf8")).resolves.toBe("permitted");
    },
  );

  it.each(["session", "required-root"] as const)(
    "keeps %s recovery within the recorded root when cwd selects another repository",
    async (source) => {
      const parent = await fs.realpath(tempDirs.make("prepared-tool-root-recovery-"));
      const root = path.join(parent, "coordinator");
      const cwd = path.join(parent, "target");
      await fs.mkdir(root);
      await fs.mkdir(cwd);
      const target = path.join(cwd, "note.txt");
      await fs.writeFile(target, "unchanged\n");
      const policy = structuredClone(
        prepareCoreToolPolicy({
          sessionPermissionPolicy: { root, mode: source === "session" ? "workspace" : "full" },
          requireWorkspaceOnly: source === "required-root" ? true : undefined,
        }),
      );
      const tools = createCoreCodingTools({
        ...policy,
        codingRoot: cwd,
        containmentRoot: root,
        includeBaseCodingTools: true,
        shellTools: "patch-only",
        execDefaults: {},
        processDefaults: {},
      });
      const guidance =
        source === "session"
          ? /sessions_spawn.*inherits this root.*operator.*session.*recorded root.*target/i
          : /required root/i;
      for (const [name, args] of [
        ["read", { path: "note.txt" }],
        ["write", { path: "note.txt", content: "changed\n" }],
        ["edit", { path: "note.txt", edits: [{ oldText: "unchanged", newText: "changed" }] }],
        ["ls", { path: "." }],
        [
          "apply_patch",
          { input: "*** Begin Patch\n*** Add File: added.txt\n+changed\n*** End Patch" },
        ],
      ] as const) {
        const tool = tools.find((entry) => entry.name === name)!;
        const failure = await tool.execute(name, args).then(
          () => {
            throw new Error(`${name} unexpectedly escaped the recorded root`);
          },
          (error: unknown) => error,
        );
        expect(failure).toHaveProperty("message", expect.stringMatching(guidance));
        expect(failure).toHaveProperty("message", expect.not.stringContaining("set cwd"));
      }
      await expect(fs.readFile(target, "utf8")).resolves.toBe("unchanged\n");
      await expect(fs.readdir(cwd)).resolves.toEqual(["note.txt"]);
      await tools
        .find((tool) => tool.name === "write")!
        .execute("inside", {
          path: path.join(root, "permitted.txt"),
          content: "permitted",
        });
      await expect(fs.readFile(path.join(root, "permitted.txt"), "utf8")).resolves.toBe(
        "permitted",
      );
    },
  );
});

it("issues byte-identical definitions to the local session adapter", () => {
  const tools = finalizeAgentTools({
    tools: [
      {
        ...fakeTool("sample", "A canonical tool."),
        parameters: {
          type: "object",
          properties: { value: { type: "string" } },
          required: ["value"],
        },
        hideFromChannelProgress: true,
        executionMode: "sequential",
        repeatable: { actions: ["poll"] },
      },
    ],
    modelProvider: "openai",
    hookContext: {},
    wrapBeforeToolCallHook: false,
  });
  const local = toToolDefinitions(tools);
  const placed = tools.map(projectAgentToolDefinition);
  expect(JSON.stringify(placed)).toBe(JSON.stringify(local));
  expect(placed[0]).toMatchObject({ executionMode: "sequential", hideFromChannelProgress: true });
  expect(Object.keys(placed[0]!)).not.toContain("execute");
  expect(placed[0]).toMatchObject({ repeatable: { actions: ["poll"] } });
});

it("tells workers when tools.loopDetection turns the repeat guard off", () => {
  const off = { tools: { loopDetection: { enabled: false } } } as OpenClawConfig;
  const agentOn = {
    ...off,
    agents: { list: [{ id: "main", tools: { loopDetection: { enabled: true } } }] },
  } as OpenClawConfig;
  expect(prepareCoreToolPolicy({}).toolRepeatGuard).toBeUndefined();
  expect(prepareCoreToolPolicy({ config: off, agentId: "main" }).toolRepeatGuard).toBe(false);
  expect(
    prepareCoreToolPolicy({ config: agentOn, agentId: "main" }).toolRepeatGuard,
  ).toBeUndefined();
});

it("projects only opted-in recovery attempts and respects per-agent overrides", () => {
  const config: OpenClawConfig = {
    tools: { loopDetection: { recoveryAttempts: 2 } },
    agents: {
      entries: {
        inherit: { tools: { loopDetection: { enabled: true } } },
        once: { tools: { loopDetection: { recoveryAttempts: 1 } } },
        never: { tools: { loopDetection: { recoveryAttempts: 0 } } },
        disabled: { tools: { loopDetection: { enabled: false } } },
      },
    },
  };
  const attempts = (agentId: string) =>
    prepareCoreToolPolicy({ config, agentId }).toolRepeatRecoveryAttempts;
  expect(prepareCoreToolPolicy({})).not.toHaveProperty("toolRepeatRecoveryAttempts");
  expect(attempts("inherit")).toBe(2);
  expect(attempts("once")).toBe(1);
  expect(attempts("never")).toBeUndefined();
  expect(attempts("disabled")).toBeUndefined();
});
