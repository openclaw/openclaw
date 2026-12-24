import fs, { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, assert, beforeEach, describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { agentConfiguredPathsCheck as check } from "./doctor-agent-configured-paths-check.js";

const runtime = { log() {}, error() {}, exit() {} };
const lintCtx = (cfg: OpenClawConfig, env: NodeJS.ProcessEnv = process.env) => ({
  mode: "lint" as const,
  runtime,
  cfg,
  env,
});
const detect = (cfg: OpenClawConfig, env: NodeJS.ProcessEnv = process.env) =>
  check.detect(lintCtx(cfg, env));

async function detectOne(cfg: OpenClawConfig) {
  const findings = await detect(cfg);
  expect(findings).toHaveLength(1);
  const [finding] = findings;
  assert(finding);
  return finding;
}

const CHECK_ID = "core/doctor/agent-configured-paths";

let root: string;
let otherRoot: string;

beforeEach(() => {
  root = mkdtempSync(path.join(realpathSync(tmpdir()), "openclaw-configured-paths-"));
  otherRoot = mkdtempSync(path.join(realpathSync(tmpdir()), "openclaw-configured-paths-other-"));
});

afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of [root, otherRoot]) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("agentConfiguredPathsCheck", () => {
  it("warns on a custom-named dangling workspace outside the state root", async () => {
    const dangling = path.join(otherRoot, "ws");
    const cfg: OpenClawConfig = {
      agents: { entries: { work: { workspace: dangling } } },
    };
    vi.stubEnv("OPENCLAW_STATE_DIR", root);
    const finding = await detectOne(cfg);
    expect(finding).toMatchObject({
      checkId: CHECK_ID,
      severity: "warning",
      path: "agents.entries.work.workspace",
      target: "work",
    });
    expect(finding.message).toContain(dangling);
    expect(finding.message).toContain('Agent "work"');
    expect(finding.message).toContain("does not exist");
    expect(finding.fixHint).toContain("Re-point the config at the restored location");
    expect(finding.docsUrl).toBe("https://docs.openclaw.ai/install/backups#restore-a-full-archive");
  });

  it("keeps missing path warnings when another configured folder is inaccessible", async () => {
    const workspace = path.join(otherRoot, "workspace");
    const agentDir = path.join(otherRoot, "private", "agent");
    const stat = fs.lstatSync;
    using probe = vi.spyOn(fs, "lstatSync").mockImplementation((...args) => {
      if (args[0] === agentDir) {
        throw Object.assign(new Error("Access denied"), { code: "EACCES" });
      }
      return Reflect.apply(stat, fs, args);
    });
    vi.stubEnv("OPENCLAW_STATE_DIR", root);
    const findings = await detect({
      agents: { entries: { work: { workspace, agentDir }, healthy: { workspace: otherRoot } } },
    });
    expect(probe).toHaveBeenCalledWith(agentDir);
    expect(findings).toMatchObject([
      { path: "agents.entries.work.workspace", message: expect.stringContaining("does not exist") },
      {
        path: "agents.entries.work.agentDir",
        message: expect.stringContaining("could not verify"),
      },
    ]);
  });

  it("warns on a dangling configured agentDir", async () => {
    const dangling = path.join(otherRoot, "agents", "work", "agent");
    const cfg: OpenClawConfig = {
      agents: { entries: { work: { agentDir: dangling } } },
    };
    vi.stubEnv("OPENCLAW_STATE_DIR", root);
    const finding = await detectOne(cfg);
    expect(finding).toMatchObject({
      checkId: CHECK_ID,
      path: "agents.entries.work.agentDir",
      target: "work",
    });
    expect(finding.message).toContain(dangling);
  });

  it("does not warn when a configured path exists (healthy)", async () => {
    const workspace = path.join(otherRoot, "real-project");
    mkdirSync(workspace, { recursive: true });
    const cfg: OpenClawConfig = {
      agents: { entries: { work: { workspace } } },
    };
    vi.stubEnv("OPENCLAW_STATE_DIR", root);
    await expect(detect(cfg)).resolves.toEqual([]);
  });

  it("does not warn for a genuine out-of-state-root path that exists", async () => {
    const external = path.join(otherRoot, "my-repo");
    mkdirSync(external, { recursive: true });
    const cfg: OpenClawConfig = {
      agents: { defaults: { workspace: external }, entries: { main: {} } },
    };
    vi.stubEnv("OPENCLAW_STATE_DIR", root);
    await expect(detect(cfg)).resolves.toEqual([]);
  });

  it("does not warn for a dangling symlink (owned by stale-auth-order)", async () => {
    const agentsDir = path.join(root, "agents", "work");
    mkdirSync(agentsDir, { recursive: true });
    const agentDir = path.join(agentsDir, "agent");
    symlinkSync(path.join(otherRoot, "does-not-exist"), agentDir);
    const cfg: OpenClawConfig = {
      agents: { entries: { work: { agentDir } } },
    };
    vi.stubEnv("OPENCLAW_STATE_DIR", root);
    await expect(detect(cfg)).resolves.toEqual([]);
  });

  it("warns about a missing external path named `workspace` without substituting the local one", async () => {
    const external = path.join(otherRoot, "workspace");
    mkdirSync(path.join(root, "workspace"), { recursive: true });
    const cfg: OpenClawConfig = {
      agents: { entries: { work: { workspace: external } } },
    };
    vi.stubEnv("OPENCLAW_STATE_DIR", root);
    const finding = await detectOne(cfg);
    expect(finding).toMatchObject({
      path: "agents.entries.work.workspace",
      severity: "warning",
      target: "work",
    });
    expect(finding.message).toContain(external);
    expect(finding.message).not.toContain(path.join(root, "workspace"));
  });

  it("warns about a missing external agents/<id>/agent path without substituting a local store", async () => {
    const external = path.join(otherRoot, "agents", "work", "agent");
    mkdirSync(path.join(root, "agents", "work", "agent"), { recursive: true });
    const cfg: OpenClawConfig = {
      agents: { entries: { work: { agentDir: external } } },
    };
    vi.stubEnv("OPENCLAW_STATE_DIR", root);
    const finding = await detectOne(cfg);
    expect(finding).toMatchObject({
      path: "agents.entries.work.agentDir",
      severity: "warning",
      target: "work",
    });
    expect(finding.message).toContain(external);
  });

  it("warns for a default-name workspace left under a deleted old state root", async () => {
    const staleWorkspace = path.join(otherRoot, "workspace");
    const cfg: OpenClawConfig = {
      agents: { entries: { main: { workspace: staleWorkspace } } },
    };
    vi.stubEnv("OPENCLAW_STATE_DIR", root);
    const finding = await detectOne(cfg);
    expect(finding).toMatchObject({
      path: "agents.entries.main.workspace",
      severity: "warning",
      target: "main",
    });
    expect(finding.message).toContain(staleWorkspace);
  });

  it("warns for a dangling agents.defaults.workspace with no agent id", async () => {
    const staleDefault = path.join(otherRoot, "ws");
    const cfg: OpenClawConfig = {
      agents: { defaults: { workspace: staleDefault }, entries: { main: {} } },
    };
    vi.stubEnv("OPENCLAW_STATE_DIR", root);
    const finding = await detectOne(cfg);
    expect(finding).toMatchObject({ path: "agents.defaults.workspace", severity: "warning" });
    expect(finding.target).toBeUndefined();
    expect(finding.message).not.toContain("Agent ");
  });

  it("does not warn for a healthy path inside the current state dir", async () => {
    const workspace = path.join(root, "workspace");
    mkdirSync(workspace, { recursive: true });
    const cfg: OpenClawConfig = {
      agents: { entries: { work: { workspace } } },
    };
    vi.stubEnv("OPENCLAW_STATE_DIR", root);
    await expect(detect(cfg)).resolves.toEqual([]);
  });

  it("does not warn for a pinned default-layout workspace inside the state dir that is not created yet", async () => {
    const workspace = path.join(root, "workspace");
    const cfg: OpenClawConfig = {
      agents: { entries: { main: { workspace } } },
    };
    vi.stubEnv("OPENCLAW_STATE_DIR", root);
    await expect(detect(cfg)).resolves.toEqual([]);
  });

  it("has no repair action (warning only)", () => {
    expect(check).not.toHaveProperty("repair");
  });
});
