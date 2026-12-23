// Regression tests for the dangling configured workspace/agentDir doctor lint check.
import fs, { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
    // A custom workspace name under an old root: it does not exist and nothing rewrites it,
    // so the agent will fail to open it. Diagnostics must surface it regardless of name.
    const dangling = path.join(otherRoot, "ws");
    const cfg: OpenClawConfig = {
      agents: { entries: { work: { workspace: dangling } } },
    };
    vi.stubEnv("OPENCLAW_STATE_DIR", root);
    const findings = await detect(cfg);
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({
      checkId: CHECK_ID,
      severity: "warning",
      path: "agents.entries.work.workspace",
      target: "work",
    });
    expect(findings[0].message).toContain(dangling);
    expect(findings[0].message).toContain('Agent "work"');
    expect(findings[0].message).toContain("does not exist");
    expect(findings[0].fixHint).toContain("Re-point the config at the restored location");
    expect(findings[0].docsUrl).toBe(
      "https://docs.openclaw.ai/install/backups#restore-a-full-archive",
    );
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
    const findings = await detect(cfg);
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({
      checkId: CHECK_ID,
      path: "agents.entries.work.agentDir",
      target: "work",
    });
    expect(findings[0].message).toContain(dangling);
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
    // A workspace deliberately placed outside the state root (e.g. a project repo) that
    // exists is a valid user layout, not a dangling path.
    const external = path.join(otherRoot, "my-repo");
    mkdirSync(external, { recursive: true });
    const cfg: OpenClawConfig = {
      agents: { defaults: { workspace: external }, entries: { main: {} } },
    };
    vi.stubEnv("OPENCLAW_STATE_DIR", root);
    await expect(detect(cfg)).resolves.toEqual([]);
  });

  it("does not warn for a dangling symlink (owned by stale-auth-order)", async () => {
    // A broken symlink beneath agents/<id>/agent is the adjacent check's responsibility;
    // this check must stay out of scope to avoid contradicting it.
    const agentsDir = path.join(root, "agents", "work");
    mkdirSync(agentsDir, { recursive: true });
    const agentDir = path.join(agentsDir, "agent");
    symlinkSync(path.join(otherRoot, "does-not-exist"), agentDir);
    const cfg: OpenClawConfig = {
      agents: { entries: { work: { agentDir } } },
    };
    vi.stubEnv("OPENCLAW_STATE_DIR", root);
    // lstat sees the symlink itself, so the missing target is classified out of scope.
    await expect(detect(cfg)).resolves.toEqual([]);
  });

  it("warns about a missing external path named `workspace` without substituting the local one", async () => {
    // Regression for the P1 that removed an earlier runtime remap: inferring a path's origin
    // from its BASENAME hijacked unrelated external disks. Here an agent points at an
    // external project disk that is unavailable, while an unrelated <state>/workspace exists.
    // Nothing may silently redirect the agent to the local directory, and the missing
    // external path must be reported by its own name.
    const external = path.join(otherRoot, "workspace");
    mkdirSync(path.join(root, "workspace"), { recursive: true });
    const cfg: OpenClawConfig = {
      agents: { entries: { work: { workspace: external } } },
    };
    vi.stubEnv("OPENCLAW_STATE_DIR", root);
    const findings = await detect(cfg);
    expect(findings).toMatchObject([
      {
        path: "agents.entries.work.workspace",
        severity: "warning",
        target: "work",
      },
    ]);
    expect(findings[0].message).toContain(external);
    expect(findings[0].message).not.toContain(path.join(root, "workspace"));
  });

  it("warns about a missing external agents/<id>/agent path without substituting a local store", async () => {
    // Same basename-inference hazard for the agentDir shape: an external store directory is
    // unavailable while <state>/agents/<id>/agent exists for the same id.
    const external = path.join(otherRoot, "agents", "work", "agent");
    mkdirSync(path.join(root, "agents", "work", "agent"), { recursive: true });
    const cfg: OpenClawConfig = {
      agents: { entries: { work: { agentDir: external } } },
    };
    vi.stubEnv("OPENCLAW_STATE_DIR", root);
    const findings = await detect(cfg);
    expect(findings).toMatchObject([
      { path: "agents.entries.work.agentDir", severity: "warning", target: "work" },
    ]);
    expect(findings[0].message).toContain(external);
  });

  it("warns for a default-name workspace left under a deleted old state root", async () => {
    // A restored backup records default layout names too, and nothing rewrites them: the
    // agent would open a directory under the old root that no longer exists. Diagnostics are
    // name-agnostic, so this warns exactly like a custom name does.
    const staleWorkspace = path.join(otherRoot, "workspace");
    const cfg: OpenClawConfig = {
      agents: { entries: { main: { workspace: staleWorkspace } } },
    };
    vi.stubEnv("OPENCLAW_STATE_DIR", root);
    const findings = await detect(cfg);
    expect(findings).toMatchObject([
      {
        path: "agents.entries.main.workspace",
        severity: "warning",
        target: "main",
      },
    ]);
    expect(findings[0].message).toContain(staleWorkspace);
  });

  it("warns for a dangling agents.defaults.workspace with no agent id", async () => {
    const staleDefault = path.join(otherRoot, "ws");
    const cfg: OpenClawConfig = {
      agents: { defaults: { workspace: staleDefault }, entries: { main: {} } },
    };
    vi.stubEnv("OPENCLAW_STATE_DIR", root);
    const findings = await detect(cfg);
    expect(findings).toMatchObject([{ path: "agents.defaults.workspace", severity: "warning" }]);
    // No agent id means no agent prefix and no finding target.
    expect(findings[0].target).toBeUndefined();
    expect(findings[0].message).not.toContain("Agent ");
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
    // `agents add` pins `entries.main.workspace = <state>/workspace` into the config before
    // the agent ever runs, so on a fresh install the directory does not exist yet. An
    // in-state path that is simply not created is benign (created on first run), not a
    // dangling restore artifact, so it must stay quiet.
    const workspace = path.join(root, "workspace");
    const cfg: OpenClawConfig = {
      agents: { entries: { main: { workspace } } },
    };
    vi.stubEnv("OPENCLAW_STATE_DIR", root);
    await expect(detect(cfg)).resolves.toEqual([]);
  });

  it("has no repair action (warning only)", () => {
    expect(check.repair).toBeUndefined();
  });
});
