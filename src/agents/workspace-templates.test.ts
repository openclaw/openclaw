/**
 * Regression coverage for workspace template directory discovery.
 * Verifies packaged and fallback documentation template search paths.
 */
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import * as packageRoot from "../infra/openclaw-root.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
afterEach(() => vi.restoreAllMocks());

async function loadWorkspaceTemplateResolvers() {
  return import("./workspace-templates.js");
}

describe("resolveWorkspaceTemplateSearchDirs", () => {
  it("falls back to checkout docs when package-root templates are missing", async () => {
    const { resolveWorkspaceTemplateSearchDirs } = await loadWorkspaceTemplateResolvers();
    const root = tempDirs.make("openclaw-templates-");
    await fs.writeFile(path.join(root, "package.json"), JSON.stringify({ name: "openclaw" }));

    const distDir = path.join(root, "dist");
    await fs.mkdir(distDir, { recursive: true });
    const checkoutTemplates = path.resolve("docs", "reference", "templates");
    vi.spyOn(process, "cwd").mockReturnValue(distDir);
    vi.spyOn(packageRoot, "resolveOpenClawPackageRoot").mockResolvedValue(root);

    const [resolved = ""] = await resolveWorkspaceTemplateSearchDirs();
    expect(path.normalize(resolved)).toBe(checkoutTemplates);
  });

  it("returns only existing documentation template directories", async () => {
    const { resolveWorkspaceTemplateSearchDirs } = await loadWorkspaceTemplateResolvers();
    const root = tempDirs.make("openclaw-templates-");
    await fs.writeFile(path.join(root, "package.json"), JSON.stringify({ name: "openclaw" }));

    const docsTemplatesDir = path.join(root, "docs", "reference", "templates");
    await fs.mkdir(docsTemplatesDir, { recursive: true });

    const distDir = path.join(root, "dist");
    await fs.mkdir(distDir, { recursive: true });
    vi.spyOn(process, "cwd").mockReturnValue(distDir);
    vi.spyOn(packageRoot, "resolveOpenClawPackageRoot").mockResolvedValue(root);

    const resolved = await resolveWorkspaceTemplateSearchDirs();
    expect(resolved[0]).toBe(docsTemplatesDir);
    expect(resolved).not.toContain(path.join(root, "src", "agents", "templates"));
    for (const templateDir of resolved) {
      expect((await fs.stat(templateDir)).isDirectory()).toBe(true);
    }
  });

  it("does not ship a retired runtime heartbeat template", async () => {
    const heartbeatTemplate = path.resolve("src", "agents", "templates", "HEARTBEAT.md");

    await expect(fs.access(heartbeatTemplate)).rejects.toMatchObject({ code: "ENOENT" });
  });
});

describe("seeded AGENTS.md automation instructions", () => {
  it("directs a sandboxed agent to the in-turn automations tool, not the host CLI", async () => {
    const { loadWorkspaceTemplate } = await import("./workspace-template-load.js");
    const body = await loadWorkspaceTemplate("AGENTS.md");

    // The sandbox image has no `openclaw` binary, so a workspace that follows the
    // template through sandboxed exec fails with `openclaw: not found`. The
    // in-turn tool is the only supported path there.
    expect(body).not.toContain("openclaw automations list");
    expect(body).not.toContain("openclaw automations scratch <jobId>");
    expect(body).toContain("`automations` tool");
    expect(body).toContain('action: "list"');
    expect(body).toContain("includeDisabled");
    expect(body).toContain("scratch_get");
    expect(body).toContain("scratch_set");
    expect(body).toContain("record_result");
    // The tool is denied by the default sandbox policy, so the template has to
    // name the gate that exposes it.
    expect(body).toContain('tools.sandbox.tools.alsoAllow: ["automations"]');
    // Repo instruction rules require a new template rule to cite its incident.
    expect(body).toContain("(#207845)");

    // The proactive guidance the section exists for is unchanged.
    expect(body).toContain("Things to check");
    expect(body).toContain("Stay quiet (`NO_REPLY`)");
  });

  it("names only automations actions and parameters the tool schema accepts", async () => {
    const { loadWorkspaceTemplate } = await import("./workspace-template-load.js");
    const { createCronToolSchema } = await import("./tools/cron-tool-schema.js");
    const { Value } = await import("typebox/value");
    const body = await loadWorkspaceTemplate("AGENTS.md");

    // The template hands the model exact action names. If the schema renames or
    // drops one, the seeded guidance would instruct a call the tool rejects.
    const schema = createCronToolSchema({ selfRemoveOnly: true, activeRun: true });
    const actions = (schema.properties?.action as { enum?: string[] } | undefined)?.enum ?? [];
    for (const action of ["list", "scratch_get", "scratch_set", "record_result"]) {
      expect(actions).toContain(action);
      expect(body).toContain(action);
    }

    // Each documented argument and outcome must validate against the real schema.
    expect(
      Value.Check(schema, { action: "list", includeDisabled: true }),
      "list with includeDisabled must validate",
    ).toBe(true);
    expect(
      Value.Check(schema, { action: "scratch_set", content: "checklist", expectedRevision: 3 }),
      "scratch_set with content and expectedRevision must validate",
    ).toBe(true);
    for (const outcome of ["no_change", "progress", "done", "blocked", "needs_attention"]) {
      expect(body).toContain(outcome);
      expect(
        Value.Check(schema, { action: "record_result", outcome }),
        `record_result outcome ${outcome} must validate`,
      ).toBe(true);
    }
  });
});
