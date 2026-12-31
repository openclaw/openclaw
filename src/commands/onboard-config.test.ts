import nodeFs from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import type { OpenClawConfig } from "../config/config.js";
import {
  applyComputerDefault,
  applyLocalSetupWorkspaceConfig,
  applySkipBootstrapConfig,
  describeSetupToolProfile,
  resolveOnboardingWorkspaceConflict,
} from "./onboard-config.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const current = "/tmp/current-workspace";
const requested = "/tmp/requested-workspace";
const workspaceConfig: OpenClawConfig = { agents: { defaults: { workspace: current } } };
afterEach(() => vi.restoreAllMocks());

it("only defaults computer control for a new local desktop without an explicit choice", () => {
  const local: OpenClawConfig = { gateway: { mode: "local" }, tools: { profile: "full" } };
  expect(applyComputerDefault(local, true).desktop?.computerControl).toBe(true);
  expect(applyComputerDefault(local, false)).toBe(local);
  for (const config of [
    { ...local, desktop: { computerControl: false } },
    { ...local, tools: { profile: "coding" } },
    { ...local, wizard: { accessMode: "guarded" } },
    { gateway: { mode: "remote" } },
  ] satisfies OpenClawConfig[]) {
    expect(applyComputerDefault(config, true)).toBe(config);
  }
});

it("sets skipBootstrap without mutating the existing agent defaults or other config", () => {
  const config: OpenClawConfig = {
    agents: {
      defaults: { workspace: "/tmp/workspace" },
      entries: { ops: { name: "Operations" } },
    },
    gateway: { mode: "remote" },
  };
  const result = applySkipBootstrapConfig(config);

  expect(result).toEqual({
    ...config,
    agents: { ...config.agents, defaults: { workspace: "/tmp/workspace", skipBootstrap: true } },
  });
  expect(config.agents?.defaults).toEqual({ workspace: "/tmp/workspace" });
});

it("defaults to full tools and preserves independent policies on rerun", () => {
  const baseConfig: OpenClawConfig = {
    tools: {
      allow: ["group:openclaw"],
      deny: ["exec"],
      byProvider: { anthropic: { profile: "messaging", deny: ["browser"] } },
      exec: { security: "deny", ask: "always" },
      fs: { workspaceOnly: true },
      sandbox: { tools: { deny: ["openclaw"] } },
    },
    agents: {
      defaults: { sandbox: { mode: "all" } },
      entries: { main: { tools: { profile: "minimal", alsoAllow: ["message"] } } },
    },
  };
  const result = applyLocalSetupWorkspaceConfig(baseConfig, "/tmp/workspace");

  expect(result.tools).toEqual({ ...baseConfig.tools, profile: "full" });
  expect(result.agents).toEqual(baseConfig.agents);
});

it.each([
  [
    "an agent profile outranks the full default",
    { agents: { entries: { main: { tools: { profile: "minimal" } } } } },
    'Tool profile: minimal (agents.entries.main.tools.profile). This profile allows status checks, session presence, and authorized Gateway maintenance. To add one tool, list it in agents.entries.main.tools.alsoAllow, or set agents.entries.main.tools.profile to "full".',
  ],
  [
    "kept allow, deny and provider policies change the full default",
    {
      tools: { deny: ["exec"], byProvider: { openai: { deny: ["browser"] } } },
      agents: { entries: { main: { tools: { allow: ["read"] } } } },
    },
    "Tool profile: full (tools.profile). This profile allows every tool, including files, commands, the web and plugins. These settings also change which tools the agent gets: tools.deny, tools.byProvider, agents.entries.main.tools.allow.",
  ],
  [
    "a kept alsoAllow widens a kept messaging profile",
    { tools: { profile: "messaging", alsoAllow: ["exec"] } },
    'Tool profile: messaging (tools.profile). This profile allows chat, messages and sessions, but not files, commands or the web. These settings also change which tools the agent gets: tools.alsoAllow. To widen it, set tools.profile to "full".',
  ],
] satisfies Array<[string, OpenClawConfig, string]>)(
  "names the tool profile setup leaves when %s",
  (_case, base, line) => {
    const config = applyLocalSetupWorkspaceConfig(base, "/tmp/workspace");
    expect(describeSetupToolProfile(config, "main")).toBe(line);
  },
);

it.each([false, true])("moves a roster workspace only with confirmation (%s)", (confirmed) => {
  const baseConfig: OpenClawConfig = {
    agents: {
      ...workspaceConfig.agents,
      entries: { main: {}, ops: {} },
    },
  };

  expect(resolveOnboardingWorkspaceConflict(baseConfig, requested)).toEqual({
    currentWorkspaceDir: current,
    requestedWorkspaceDir: requested,
  });
  expect(
    applyLocalSetupWorkspaceConfig(baseConfig, requested, {
      allowWorkspaceChange: confirmed,
    }).agents?.defaults?.workspace,
  ).toBe(confirmed ? requested : current);
});

it("keeps fresh-install workspace writes when only inference state exists on disk", async () => {
  const stateDir = tempDirs.make("openclaw-onboard-state-");
  await fs.mkdir(path.join(stateDir, "agents", "main", "sessions"), { recursive: true });
  const env = { HOME: stateDir, OPENCLAW_STATE_DIR: stateDir };

  const result = applyLocalSetupWorkspaceConfig({}, requested, { env });

  expect(result.agents?.defaults?.workspace).toBe(requested);
  const rerun = applyLocalSetupWorkspaceConfig(workspaceConfig, requested, { env });
  expect(rerun.agents?.defaults?.workspace).toBe(current);
});

it("fails closed when existing agent state cannot be inspected", () => {
  vi.spyOn(nodeFs, "readdirSync").mockImplementationOnce(() => {
    throw Object.assign(new Error("permission denied"), { code: "EACCES" });
  });
  const result = applyLocalSetupWorkspaceConfig(workspaceConfig, requested, {
    env: { HOME: "/tmp/unreadable-home", OPENCLAW_STATE_DIR: "/tmp/unreadable-state" },
  });
  expect(result.agents?.defaults?.workspace).toBe(current);
});
