import fs from "node:fs/promises";
import path from "node:path";
import JSZip from "jszip";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createRemoteShellSandboxSession } from "../../agents/sandbox/remote-shell-transport.js";
import {
  registerAgentWorkspaceAccess,
  type AgentWorkspaceAccess,
} from "../../agents/workspace-access.js";
import { sha256Hex } from "../../infra/crypto-digest.js";
import * as fsSafe from "../../infra/fs-safe.js";
import { withExtractedArchiveRoot } from "../../infra/install-flow.js";
import {
  initializeGlobalHookRunner,
  resetGlobalHookRunner,
} from "../../plugins/hook-runner-global.js";
import type { PluginHookSkillChangedEvent } from "../../plugins/hook-types.js";
import { addTestHook, createMockPluginRegistry } from "../../plugins/hooks.test-fixtures.js";
import { createTrackedTempDirs } from "../../test-utils/tracked-temp-dirs.js";
import { resolveSkillDiscoveryLimits } from "../loading/skill-root-discovery.js";
import { loadWorkspaceSkills } from "../loading/workspace-skill-loader.js";
import {
  CLAWHUB_SKILL_ARCHIVE_ROOT_MARKERS as clawHubMarkers,
  applyExtractedSkillRoot,
  installExtractedSkillRoot,
} from "./archive-install.js";
import { resolveWorkspaceSkillInstallDir } from "./install-paths.js";
import { digestClawHubSkillTree } from "./skill-tree-digest.js";

const tempDirs = createTrackedTempDirs();
const read = (dir: string, name = "SKILL.md") => fs.readFile(path.join(dir, name), "utf8");

async function writeZipArchive(params: {
  archivePath: string;
  entries: Record<string, string>;
}): Promise<void> {
  const zip = new JSZip();
  for (const [entryPath, content] of Object.entries(params.entries)) {
    zip.file(entryPath, content, { createFolders: false });
  }
  await fs.writeFile(
    params.archivePath,
    Buffer.from(await zip.generateAsync({ type: "nodebuffer" })),
  );
}

async function isCaseSensitiveFileSystem(root: string): Promise<boolean> {
  const marker = path.join(root, "case-check");
  await fs.writeFile(marker, "case", "utf8");
  const upperExists = await fs
    .stat(path.join(root, "CASE-CHECK"))
    .then(() => true)
    .catch(() => false);
  return !upperExists;
}

async function expectFlatRootMarkerRejected(params: {
  marker: string;
  root: string;
}): Promise<void> {
  const archivePath = path.join(params.root, `flat-${params.marker}.zip`);
  await writeZipArchive({
    archivePath,
    entries: {
      [params.marker]: skillFileContent("Flat Legacy Marker"),
    },
  });

  const result = await withExtractedArchiveRoot({
    archivePath,
    tempDirPrefix: "openclaw-skill-clawhub-test-",
    timeoutMs: 120_000,
    rootMarkers: ["SKILL.md"],
    onExtracted: async () => ({ ok: true as const }),
  });

  expect(result).toEqual({
    ok: false,
    error: "Error: unexpected archive layout (dirs: )",
  });
}

function skillFileContent(name: string): string {
  return ["---", `name: ${name}`, "description: Test skill", "---", "", "# Test", ""].join("\n");
}

function versionedSkillFileContent(name: string, version: string): string {
  return `---\nname: ${name}\ndescription: Lifecycle test skill\nversion: ${version}\n---\n\n# Test\n`;
}

async function writeSkill(dir: string, content: string) {
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, "SKILL.md"), content);
}

async function fixture(content: string) {
  const root = await tempDirs.make("openclaw-skill-archive-");
  const workspaceDir = path.join(root, "workspace");
  const extractedRoot = path.join(root, "extracted");
  await writeSkill(extractedRoot, content);
  const install = (
    slug: string,
    options: Omit<
      Parameters<typeof installExtractedSkillRoot>[0],
      "workspaceDir" | "extractedRoot" | "slug" | "mode"
    > & { mode?: "install" | "update" } = {},
  ) =>
    installExtractedSkillRoot({ workspaceDir, extractedRoot, slug, mode: "install", ...options });
  return { root, workspaceDir, extractedRoot, install };
}

afterEach(async () => {
  resetGlobalHookRunner();
  await tempDirs.cleanup();
});

describe("skill archive install", () => {
  it.runIf(process.platform !== "win32")(
    "preserves native local links and confines remote upload links",
    async () => {
      const root = await fs.realpath(await tempDirs.make("openclaw-skill-links-"));
      const source = path.join(root, "source");
      await fs.mkdir(source);
      await fs.writeFile(path.join(source, "SKILL.md"), "native links");
      const links = {
        absolute: "/opt/shared-assets",
        relative: "../shared-assets",
        dangling: "missing",
      };
      for (const [name, target] of Object.entries(links)) {
        await fs.symlink(target, path.join(source, name));
      }
      const local = await applyExtractedSkillRoot({
        workspaceDir: path.join(root, "local"),
        slug: "links",
        extractedRoot: source,
        mode: "install",
      });
      expect(local.ok).toBe(true);
      for (const [name, target] of Object.entries(links)) {
        expect(await fs.readlink(path.join(root, "local/skills/links", name))).toBe(target);
      }
      const session = createRemoteShellSandboxSession({
        buildCommand: ({ remoteCommand }) => ({
          argv: ["/bin/sh", "-c", remoteCommand],
          env: process.env,
        }),
      });
      const uploaded = path.join(root, "uploaded");
      try {
        await expect(
          session.uploadDirectory({ localDir: source, remoteDir: uploaded, remoteRootDir: root }),
        ).rejects.toThrow("refuses symlink");
        for (const name of Object.keys(links)) {
          await fs.unlink(path.join(source, name));
        }
        await fs.writeFile(path.join(source, "asset.txt"), "contained asset");
        await fs.symlink("asset.txt", path.join(source, "relative"));
        await session.uploadDirectory({
          localDir: source,
          remoteDir: uploaded,
          remoteRootDir: root,
        });
        const remote = await applyExtractedSkillRoot({
          workspaceDir: path.join(root, "host"),
          slug: "links",
          extractedRoot: uploaded,
          mode: "install",
        });
        expect(remote.ok).toBe(true);
        expect(await fs.readlink(path.join(root, "host/skills/links/relative"))).toBe("asset.txt");
        expect(await read(root, "host/skills/links/relative")).toBe("contained asset");
      } finally {
        await session.dispose();
      }
    },
  );

  it.runIf(process.platform !== "win32")(
    "installs a streamed native tree without Skill Library import limits",
    async () => {
      const root = await fs.realpath(await tempDirs.make("openclaw-skill-native-apply-"));
      const extractedRoot = path.join(root, "extracted");
      const assetsDir = path.join(extractedRoot, "assets");
      await fs.mkdir(path.join(extractedRoot, "empty"), { recursive: true });
      await fs.mkdir(assetsDir);
      await fs.writeFile(path.join(extractedRoot, "SKILL.md"), skillFileContent("Native Tree"));
      const binary = Buffer.alloc(9 * 1024 * 1024, 0xa5);
      await fs.writeFile(path.join(extractedRoot, "model.bin"), binary);
      const names = Array.from({ length: 257 }, (_, index) => `asset-${index}.txt`);
      await Promise.all(names.map((name) => fs.writeFile(path.join(assetsDir, name), name)));

      const remoteDir = path.join(root, "received");
      const transport = createRemoteShellSandboxSession({
        buildCommand: ({ remoteCommand }) => ({
          argv: ["/bin/sh", "-c", remoteCommand],
          env: { PATH: process.env.PATH },
        }),
      });
      try {
        await transport.uploadDirectory({
          localDir: extractedRoot,
          remoteDir,
          remoteRootDir: root,
        });
      } finally {
        await transport.dispose();
      }
      await fs.rm(extractedRoot, { recursive: true });
      const result = await applyExtractedSkillRoot({
        workspaceDir: path.join(root, "workspace"),
        slug: "native-tree",
        extractedRoot: remoteDir,
        mode: "install",
      });

      expect(result.ok).toBe(true);
      if (!result.ok) {
        return;
      }
      expect(await fs.readdir(path.join(result.targetDir, "assets"))).toHaveLength(names.length);
      for (const name of names) {
        expect(await fs.readFile(path.join(result.targetDir, "assets", name), "utf8")).toBe(name);
      }
      expect(await fs.readdir(path.join(result.targetDir, "empty"))).toEqual([]);
      expect((await fs.readFile(path.join(result.targetDir, "model.bin"))).equals(binary)).toBe(
        true,
      );
    },
  );

  async function installClawHubZip(entries: Record<string, string>) {
    const root = await tempDirs.make("openclaw-skill-archive-install-");
    const archivePath = path.join(root, "legacy.zip");
    await writeZipArchive({ archivePath, entries });
    const result = await withExtractedArchiveRoot({
      archivePath,
      tempDirPrefix: "openclaw-skill-clawhub-test-",
      timeoutMs: 120_000,
      rootMarkers: clawHubMarkers,
      onExtracted: (extractedRoot) =>
        installExtractedSkillRoot({
          workspaceDir: path.join(root, "workspace"),
          slug: "legacy",
          extractedRoot,
          mode: "install",
          rootMarkers: clawHubMarkers,
        }),
    });
    if (!result.ok) {
      throw new Error(result.error);
    }
    return result.targetDir;
  }

  it("keeps a canonical skill beside an implicit case-variant resource folder", async (context) => {
    if (!(await isCaseSensitiveFileSystem(await tempDirs.make("skill-case-")))) {
      context.skip();
      return;
    }
    const dir = await installClawHubZip({
      "mydir/SKILL.md": skillFileContent("Canonical"),
      "mydir/SKILL.MD/resource.txt": "resource",
    });
    await expect(read(dir)).resolves.toBe(skillFileContent("Canonical"));
    await expect(read(dir, "SKILL.MD/resource.txt")).resolves.toBe("resource");
    await expect(
      installClawHubZip({
        "mydir/SKILL.MD": skillFileContent("Legacy"),
        "mydir/skill.md/resource.txt": "resource",
      }),
    ).rejects.toThrow("would conflict with SKILL.md in backups");
  });

  it("uses destination casing when a source marker aliases SKILL.md", async (context) => {
    const { root, workspaceDir, extractedRoot, install } = await fixture(
      skillFileContent("Parent"),
    );
    if (!(await isCaseSensitiveFileSystem(root))) {
      context.skip();
      return;
    }
    const canonical = path.join(extractedRoot, "SKILL.md");
    await fs.rename(canonical, path.join(extractedRoot, "skill.md"));
    await writeSkill(path.join(extractedRoot, "child"), skillFileContent("Child"));
    const exists = fsSafe.pathExists;
    const alias = vi
      .spyOn(fsSafe, "pathExists")
      .mockImplementation(async (file) => (file === canonical ? true : exists(file)));
    context.onTestFinished(() => alias.mockRestore());
    expect((await install("mixed", { rootMarkers: clawHubMarkers })).ok).toBe(true);
    const skills = loadWorkspaceSkills(workspaceDir, { workspaceOnly: true });
    expect(skills.map((entry) => entry.skill.name)).toEqual(["Child"]);
  });

  it("keeps grouped skills discoverable beneath a plural marker", async () => {
    const dir = await installClawHubZip({
      "mydir/skills.md": skillFileContent("Parent"),
      "mydir/child/SKILL.md": skillFileContent("Child"),
    });
    await expect(fs.stat(path.join(dir, "SKILL.md"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(read(dir, "child/SKILL.md")).resolves.toBe(skillFileContent("Child"));
    await expect(read(dir, "skills.md")).resolves.toBe(skillFileContent("Parent"));
  });

  it.each([
    ["alpha", "a/b/c/d/e", true],
    ["skills", "a/b/c/d/e/f", false],
    ["Skills", "a/b/c/d/e/f", false],
  ] as const)("respects the installed depth of %s", async (slug, child, sibling) => {
    const { root, workspaceDir, extractedRoot } = await fixture(skillFileContent("Parent"));
    await fs.rename(path.join(extractedRoot, "SKILL.md"), path.join(extractedRoot, "skills.md"));
    if (sibling) {
      await fs.mkdir(path.join(workspaceDir, "skills/skills"), { recursive: true });
      await fs.mkdir(path.join(extractedRoot, "z-assets"));
    }
    await writeSkill(path.join(extractedRoot, child), skillFileContent("Child"));
    const result = await applyExtractedSkillRoot({
      workspaceDir,
      extractedRoot,
      slug,
      mode: "install",
      rootMarkers: clawHubMarkers,
      discoveryLimits: { maxCandidatesPerRoot: 1 },
    });
    expect(result.ok).toBe(true);
    const skills = loadWorkspaceSkills(workspaceDir, { workspaceOnly: true });
    const expected =
      slug === "Skills" && (await isCaseSensitiveFileSystem(root)) ? "Parent" : "Child";
    expect(skills.map((entry) => entry.skill.name)).toEqual([expected]);
  });

  it.each([
    [false, undefined, ["Parent"]],
    [true, undefined, ["Child"]],
    [true, "other", ["Other", "Parent"]],
    [true, "z-other", ["Child"]],
  ] as const)(
    "checks a second skills folder (marker=%s, sibling=%s)",
    async (marker, sibling, expected) => {
      const { workspaceDir, extractedRoot, install } = await fixture(skillFileContent("Parent"));
      await fs.rename(path.join(extractedRoot, "SKILL.md"), path.join(extractedRoot, "skills.md"));
      await writeSkill(path.join(extractedRoot, "skills/a/b/c/d/e/f"), skillFileContent("Child"));
      if (marker) {
        await writeSkill(path.join(extractedRoot, "notes"), "# Notes");
      }
      if (sibling) {
        await writeSkill(path.join(workspaceDir, "skills", sibling), skillFileContent("Other"));
      }
      if (sibling === "z-other") {
        await fs.mkdir(path.join(workspaceDir, "skills/y-assets"));
      }
      const config =
        sibling === "z-other" ? { skills: { limits: { maxCandidatesPerRoot: 2 } } } : {};
      const result = await install("skills", {
        rootMarkers: clawHubMarkers,
        policy: { config, origin: { type: "clawhub", slug: "skills" } },
      });
      expect(result.ok).toBe(true);
      const skills = loadWorkspaceSkills(workspaceDir, { workspaceOnly: true, config });
      expect(
        skills.map((entry) => entry.skill.name).toSorted((a, b) => a.localeCompare(b)),
      ).toEqual(expected);
    },
  );

  it("discovers an oversized child when the file limit is raised after install", async () => {
    const maxSkillFileBytes = resolveSkillDiscoveryLimits().maxSkillFileBytes + 1;
    const dir = await installClawHubZip({
      "mydir/skills.md": skillFileContent("Parent"),
      "mydir/child/SKILL.md": skillFileContent("Child").padEnd(maxSkillFileBytes),
    });
    const skills = loadWorkspaceSkills(path.dirname(path.dirname(dir)), {
      workspaceOnly: true,
      config: { skills: { limits: { maxSkillFileBytes } } },
    });
    expect(skills.map((entry) => entry.skill.name)).toEqual(["Child"]);
  });

  it.each([
    ["siblings", 6, 300, 302],
    ["resources", 7, 260, 400],
  ] as const)("keeps a child when %s exhaust discovery", async (kind, buckets, width, limit) => {
    const { workspaceDir, extractedRoot, install } = await fixture(skillFileContent("Parent"));
    await fs.rename(path.join(extractedRoot, "SKILL.md"), path.join(extractedRoot, "skills.md"));
    const root = kind === "siblings" ? path.join(workspaceDir, "skills") : extractedRoot;
    for (let i = 0; i < buckets; i++) {
      const bucket = path.join(root, `a${i}`);
      await fs.mkdir(bucket, { recursive: true });
      await Promise.all(
        Array.from({ length: width }, (_, j) =>
          fs.mkdir(path.join(bucket, `d${String(j).padStart(3, "0")}`)),
        ),
      );
    }
    const parent = kind === "siblings" ? "deep" : `a${buckets - 1}/d${width - 1}`;
    await writeSkill(path.join(extractedRoot, parent, "child"), skillFileContent("Child"));
    expect((await install("z-group", { rootMarkers: clawHubMarkers })).ok).toBe(true);
    const skills = loadWorkspaceSkills(workspaceDir, {
      workspaceOnly: true,
      config: { skills: { limits: { maxCandidatesPerRoot: limit } } },
    });
    expect(skills.map((entry) => entry.skill.name)).toEqual(["Child"]);
  });

  it("keeps an updated group when a narrower scan selects a sibling skills root", async () => {
    const { workspaceDir, extractedRoot, install } = await fixture(skillFileContent("Parent"));
    await fs.rename(path.join(extractedRoot, "SKILL.md"), path.join(extractedRoot, "skills.md"));
    await writeSkill(path.join(extractedRoot, "child"), skillFileContent("Child"));
    expect((await install("z-group", { rootMarkers: clawHubMarkers })).ok).toBe(true);
    const root = path.join(workspaceDir, "skills");
    await writeSkill(path.join(root, "skills/other"), skillFileContent("Other"));
    await Promise.all(
      Array.from({ length: resolveSkillDiscoveryLimits().maxCandidatesPerRoot }, (_, i) =>
        fs.mkdir(path.join(root, `a${i}`)),
      ),
    );
    const result = await applyExtractedSkillRoot({
      workspaceDir,
      extractedRoot,
      slug: "z-group",
      mode: "update",
      rootMarkers: clawHubMarkers,
      discoveryLimits: { maxCandidatesPerRoot: 1 },
    });
    expect(result.ok).toBe(true);
    expect(await fs.readdir(path.join(root, "z-group"))).not.toContain("SKILL.md");
  });

  it.each([
    ["excluded group", { maxCandidatesPerRoot: 1 }, "aardvark", "child", 1],
    ["excluded single skill", { maxCandidatesPerRoot: 1 }, "aardvark", undefined, 1],
    ["child after assets", { maxCandidatesPerRoot: 1 }, undefined, "zz-child", 1_000],
    ["source limit", { maxSkillsLoadedPerSource: 1 }, "aardvark", "child", 1],
    ["size limit", { maxSkillFileBytes: 1024 }, undefined, "child", 1],
  ] as const)("preserves the staged layout for %s", async (_, limits, sibling, child, assets) => {
    const { workspaceDir, extractedRoot } = await fixture(skillFileContent("Parent"));
    await fs.rename(path.join(extractedRoot, "SKILL.md"), path.join(extractedRoot, "skills.md"));
    await Promise.all(
      Array.from({ length: assets }, (_el, i) => fs.mkdir(path.join(extractedRoot, `assets-${i}`))),
    );
    if (sibling) {
      await writeSkill(path.join(workspaceDir, "skills", sibling), skillFileContent("First"));
    }
    if (child) {
      await writeSkill(path.join(extractedRoot, child), skillFileContent("Child").padEnd(2048));
    }
    const result = await applyExtractedSkillRoot({
      workspaceDir,
      extractedRoot,
      slug: "alpha",
      mode: "install",
      rootMarkers: clawHubMarkers,
      discoveryLimits: limits,
    });
    expect(result.ok).toBe(true);
    const dir = path.join(workspaceDir, "skills/alpha");
    if (child) {
      const skills = loadWorkspaceSkills(workspaceDir, {
        workspaceOnly: true,
        config: { skills: { limits: { maxCandidatesPerRoot: 1_200 } } },
      });
      expect(skills.map((entry) => entry.skill.name)).toContain("Child");
    } else {
      await expect(read(dir)).resolves.toBe(skillFileContent("Parent"));
    }
  });

  it.each([
    ["examples/SKILL.md", "# Example without a description"],
    ["notes/SKILL.md", "# Notes".padEnd(resolveSkillDiscoveryLimits().maxSkillFileBytes + 1)],
    [
      "child/SKILL.md",
      "---\n- not a mapping\n---\n".padEnd(resolveSkillDiscoveryLimits().maxSkillFileBytes + 1),
    ],
    ["a/b/c/d/e/f/SKILL.md", skillFileContent("Too deep")],
  ])("keeps the parent usable when discovery skips %s", async (child, content) => {
    const dir = await installClawHubZip({
      "mydir/skills.md": skillFileContent("Parent"),
      [`mydir/${child}`]: content,
    });
    await expect(read(dir)).resolves.toBe(skillFileContent("Parent"));
  });

  it.each(["SKILL.md", "skill.md", "skills.md", "SKILL.MD"])(
    "installs a single-root ClawHub archive with marker %s",
    async (marker) => {
      const dir = await installClawHubZip({
        [`mydir/${marker}`]: skillFileContent("Legacy Marker"),
      });
      const files = await fs.readdir(dir);
      expect(files.filter((name) => name.toLowerCase() === "skill.md")).toEqual(["SKILL.md"]);
      await expect(read(dir)).resolves.toBe(skillFileContent("Legacy Marker"));
      if (marker === "skills.md") {
        await expect(read(dir, marker)).resolves.toBe(skillFileContent("Legacy Marker"));
      }
    },
  );

  it("reports a missing ClawHub directory without its extraction path", async () => {
    const { extractedRoot, install } = await fixture("Missing");
    await fs.rm(extractedRoot, { recursive: true });
    expect(await install("missing", { rootMarkers: clawHubMarkers })).toMatchObject({
      ok: false,
      error:
        "ClawHub skill source directory is missing. Check the skill reference or choose another version.",
    });
  });

  it.each(["Skill.md", "SKILLS.md"])(
    "accepts %s only when a supported marker resolves to it",
    async (name) => {
      const { root, workspaceDir, extractedRoot, install } = await fixture("Legacy");
      await fs.unlink(path.join(extractedRoot, "SKILL.md"));
      await fs.writeFile(path.join(extractedRoot, name), "Legacy");
      const result = await install("legacy", { rootMarkers: clawHubMarkers });
      if (await isCaseSensitiveFileSystem(root)) {
        expect(result).toMatchObject({ ok: false, error: "archive is missing SKILL.md" });
        return;
      }
      expect(result.ok).toBe(true);
      const dir = path.join(workspaceDir, "skills/legacy");
      const files = await fs.readdir(dir);
      expect(files).toContain("SKILL.md");
      if (name === "SKILLS.md") {
        expect(files).toContain(name);
      }
      await expect(read(dir)).resolves.toBe("Legacy");
    },
  );

  it.each(["SKILL.MD", "skill.md", "Skill.md"])(
    "uses %s beside skills.md without creating a second singular file",
    async (alias) => {
      const { workspaceDir, extractedRoot, install } = await fixture("Singular");
      await fs.unlink(path.join(extractedRoot, "SKILL.md"));
      await fs.writeFile(path.join(extractedRoot, alias), "Singular");
      await fs.writeFile(path.join(extractedRoot, "skills.md"), "Plural");
      const result = await install("mixed", { rootMarkers: clawHubMarkers });
      expect(result.ok).toBe(true);
      const dir = path.join(workspaceDir, "skills/mixed");
      const files = await fs.readdir(dir);
      expect(files.filter((name) => name.toLowerCase() === "skill.md")).toEqual(["SKILL.md"]);
      await expect(read(dir)).resolves.toBe("Singular");
      await expect(read(dir, "skills.md")).resolves.toBe("Plural");
    },
  );

  it("leaves a resource folder intact when it would collide with SKILL.md", async () => {
    const { workspaceDir, extractedRoot, install } = await fixture("Plural");
    await fs.rename(path.join(extractedRoot, "SKILL.md"), path.join(extractedRoot, "skills.md"));
    await fs.mkdir(path.join(extractedRoot, "SKILL.MD"));
    await fs.writeFile(path.join(extractedRoot, "SKILL.MD/resource.txt"), "resource");
    expect(await install("files", { rootMarkers: clawHubMarkers })).toMatchObject({
      ok: false,
      error: expect.stringContaining(
        "A folder named SKILL.MD would conflict with SKILL.md in backups. Choose another version.",
      ),
    });
    await expect(fs.stat(path.join(workspaceDir, "skills/files"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    await expect(read(extractedRoot, "skills.md")).resolves.toBe("Plural");
    await expect(read(extractedRoot, "SKILL.MD/resource.txt")).resolves.toBe("resource");
  });

  it.each(["skills.md", "skill.md"])(
    "rejects flat-root %s with strict packed-root resolution",
    async (marker) => {
      const root = await tempDirs.make("openclaw-skill-archive-install-");
      if (marker === "skill.md") {
        const caseSensitive = await isCaseSensitiveFileSystem(root);
        if (!caseSensitive) {
          expect(caseSensitive).toBe(false);
          return;
        }
      }
      await expectFlatRootMarkerRejected({ marker, root });
    },
  );

  it.each([
    {
      label: "ClawHub",
      mode: "install",
      policy: {
        config: {},
        installId: "clawhub",
        origin: { type: "clawhub", slug: "hook-clawhub", version: "1.2.3" },
        source: { kind: "clawhub", authority: "openclaw", mutable: false, network: true },
        requestedSpecifier: "clawhub:hook-clawhub@1.2.3",
      },
      expectedSource: "clawhub",
      expectedSourceVersion: "1.2.3",
    },
    {
      label: "upload",
      mode: "install",
      policy: {
        config: {},
        installId: "upload",
        origin: { type: "upload", uploadId: "upload-123", sha256: "0".repeat(64) },
        source: { kind: "upload", authority: "user", mutable: false, network: false },
        requestedSpecifier: "upload:upload-123",
      },
      expectedSource: "upload",
      expectedSourceVersion: undefined,
    },
    {
      label: "path",
      mode: "install",
      policy: { origin: { type: "path", spec: "./skill" } },
      expectedSource: "source-install",
      expectedSourceVersion: undefined,
    },
    {
      label: "forced missing",
      mode: "update",
      policy: {
        config: {},
        installId: "archive",
        origin: { type: "upload", uploadId: "upload-456", sha256: "1".repeat(64) },
        source: { kind: "upload", authority: "user", mutable: false, network: false },
        requestedSpecifier: "upload:upload-456",
      },
      expectedSource: "upload",
      expectedSourceVersion: undefined,
    },
  ] as const)("applies $label policy before attributing a committed install", async (testCase) => {
    const { extractedRoot, install } = await fixture(
      versionedSkillFileContent("Hook Create", "4.5.6"),
    );
    await fs.writeFile(path.join(extractedRoot, "binary.bin"), Buffer.from([0, 255, 1, 254]));
    if (testCase.label === "ClawHub") {
      await fs.writeFile(path.join(extractedRoot, "payload.js"), "eval('danger');\n");
    }
    const handler = vi.fn((payload: unknown, _context?: unknown) => {
      const event = payload as { request?: { mode?: string } };
      if (testCase.mode === "update" && event.request?.mode === "install") {
        return { block: true, blockReason: "fresh skill installs are disabled by policy" };
      }
      return {};
    });
    const committed = vi.fn();
    initializeGlobalHookRunner(
      createMockPluginRegistry([
        { hookName: "before_install", handler },
        { hookName: "skill_changed", handler: committed },
      ]),
    );

    const result = await install("hook-create", {
      mode: testCase.mode,
      policy: testCase.policy,
      ...(testCase.label === "ClawHub" ? { rootMarkers: clawHubMarkers } : {}),
    });
    expect(handler).toHaveBeenCalledTimes(1);
    if (testCase.mode === "update") {
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error).toContain("fresh skill installs are disabled by policy");
      }
      expect(handler.mock.calls[0]?.[0]).toMatchObject({ request: { mode: "install" } });
      expect(committed).not.toHaveBeenCalled();
      return;
    }
    expect(result.ok).toBe(true);
    if (testCase.label === "ClawHub") {
      expect(handler.mock.calls[0]?.[0]).toMatchObject({
        builtinScan: { status: "ok", scannedFiles: 0, findings: [] },
      });
    } else if (testCase.label === "upload") {
      expect(handler.mock.calls[0]?.[0]).toMatchObject({ origin: "skill-upload" });
      expect(handler.mock.calls[0]?.[1]).toMatchObject({ origin: "skill-upload" });
    }
    expect(committed).toHaveBeenCalledTimes(1);
    expect(committed.mock.calls[0]?.[0]).toMatchObject({
      action: "created",
      source: testCase.expectedSource,
      after: {
        name: "Hook Create",
        skillKey: "hook-create",
        description: "Lifecycle test skill",
        source: testCase.expectedSource,
        revision: {
          declaredVersion: "4.5.6",
          contentSha256: expect.stringMatching(/^sha256:[a-f0-9]{64}$/),
          treeSha256: expect.stringMatching(/^sha256:[a-f0-9]{64}$/),
          ...(testCase.expectedSourceVersion
            ? { sourceVersion: testCase.expectedSourceVersion }
            : {}),
        },
      },
    });
  });

  it.each([false, true])(
    "keeps Gateway policy and host installation separate (blocked=%s)",
    async (blocked) => {
      const root = await tempDirs.make("openclaw-skill-host-install-");
      const workspaceDir = path.join(root, "gateway");
      const hostWorkspace = path.join(root, "host");
      const extractedRoot = path.join(root, "source");
      await fs.mkdir(extractedRoot, { recursive: true });
      await fs.writeFile(path.join(extractedRoot, "SKILL.md"), skillFileContent("Host Skill"));
      const staleDir = resolveWorkspaceSkillInstallDir(workspaceDir, "host-skill");
      await fs.mkdir(staleDir, { recursive: true });
      await fs.writeFile(path.join(staleDir, "SKILL.md"), "stale Gateway file");
      const handler = vi.fn((_payload: unknown) =>
        blocked ? { block: true, blockReason: "blocked on Gateway" } : {},
      );
      const committed = vi.fn();
      initializeGlobalHookRunner(
        createMockPluginRegistry([
          { hookName: "before_install", handler },
          { hookName: "skill_changed", handler: committed },
        ]),
      );
      const applySkillRoot: NonNullable<AgentWorkspaceAccess["applySkillRoot"]> = async (
        request,
      ) => {
        expect(request).not.toHaveProperty("policy");
        return await applyExtractedSkillRoot({
          slug: request.slug,
          extractedRoot: request.extractedRoot,
          mode: request.mode,
          rootMarkers: request.rootMarkers,
          changes: request.changes,
          workspaceDir: hostWorkspace,
          beforeInstall: async (mode) => request.beforeInstall?.(mode),
        });
      };
      const unavailable = async (): Promise<never> => {
        throw new Error("file bridge must not install Skills");
      };
      const release = registerAgentWorkspaceAccess(workspaceDir, {
        loadSkills: vi.fn(),
        applySkillRoot,
        bridge: { readFile: unavailable, writeFile: unavailable, stat: unavailable },
      });
      try {
        const result = await installExtractedSkillRoot({
          workspaceDir,
          slug: "host-skill",
          extractedRoot,
          mode: "update",
          policy: {
            config: {},
            installId: "archive",
            origin: { type: "upload", uploadId: "host-install", sha256: "1".repeat(64) },
            source: { kind: "upload", authority: "user", mutable: false, network: false },
          },
        });
        expect(handler).toHaveBeenCalledTimes(1);
        expect(handler.mock.calls[0]?.[0]).toMatchObject({
          request: { mode: "install" },
          sourcePath: extractedRoot,
        });
        expect(await read(staleDir)).toBe("stale Gateway file");
        const targetDir = resolveWorkspaceSkillInstallDir(hostWorkspace, "host-skill");
        if (blocked) {
          expect(result).toMatchObject({
            ok: false,
            error: expect.stringContaining("blocked on Gateway"),
          });
          await expect(fs.stat(targetDir)).rejects.toMatchObject({ code: "ENOENT" });
          expect(committed).not.toHaveBeenCalled();
        } else {
          expect(result).toEqual({ ok: true, targetDir });
          expect(await read(targetDir)).toContain("Host Skill");
          expect(committed).toHaveBeenCalledTimes(1);
          expect(committed.mock.calls[0]?.[0]).toMatchObject({ action: "created" });
          expect(committed.mock.calls[0]?.[1]).toEqual({ workspaceDir });
        }
      } finally {
        release();
      }
    },
  );

  it.each(["unchanged", "absent", "appeared", "force"] as const)(
    "preserves native replacement behavior when the installed skill is %s",
    async (state) => {
      const { workspaceDir, install } = await fixture("replacement");
      const targetDir = resolveWorkspaceSkillInstallDir(workspaceDir, "weather");
      if (state !== "absent") {
        await writeSkill(targetDir, "original");
      }
      const expectedClawHubState =
        state === "unchanged"
          ? {
              slug: "weather",
              skillFilePath: "SKILL.md",
              skillFileSha256: sha256Hex("original"),
              fileTreeSha256: await digestClawHubSkillTree(targetDir),
            }
          : state === "force"
            ? undefined
            : null;
      const result = await install("weather", {
        mode: "update",
        expectedClawHubState,
      });
      if (state === "appeared") {
        expect(result).toMatchObject({
          ok: false,
          failureKind: "invalid-request",
          replacementBlocked:
            'Skill "weather" appeared during update. Updating replaces the installed skill directory.',
        });
      } else {
        expect(result).toEqual({ ok: true, targetDir });
      }
      expect(await read(targetDir)).toBe(state === "appeared" ? "original" : "replacement");
    },
  );

  it("restores a skill when backup validation blocks replacement", async () => {
    const { workspaceDir, extractedRoot } = await fixture(skillFileContent("Staged Update"));
    const targetDir = resolveWorkspaceSkillInstallDir(workspaceDir, "staged-update");
    await writeSkill(targetDir, skillFileContent("Installed Skill"));
    const skillsDir = path.dirname(targetDir);
    const expectedClawHubState = {
      slug: "staged-update",
      skillFilePath: "SKILL.md",
      skillFileSha256: sha256Hex(await fs.readFile(path.join(targetDir, "SKILL.md"))),
      fileTreeSha256: await digestClawHubSkillTree(targetDir),
    };

    const result = await applyExtractedSkillRoot({
      workspaceDir,
      slug: "staged-update",
      extractedRoot,
      mode: "update",
      rootMarkers: clawHubMarkers,
      expectedClawHubState,
      beforeInstall: async () => {
        await fs.writeFile(path.join(targetDir, "notes.md"), "edited before backup", "utf8");
        return undefined;
      },
    });

    expect(result).toMatchObject({
      ok: false,
      error:
        'Skill "staged-update" changed during update. Updating replaces the installed skill directory.',
      replacementBlocked:
        'Skill "staged-update" changed during update. Updating replaces the installed skill directory.',
      failureKind: "invalid-request",
    });
    await expect(read(targetDir, "notes.md")).resolves.toBe("edited before backup");
    await expect(read(targetDir)).resolves.toContain("Installed Skill");
    await expect(
      fs.readdir(path.join(skillsDir, ".openclaw-install-backups")),
    ).resolves.toHaveLength(0);
  });

  it.each(["update", "install"] as const)(
    "emits artifacts only when %s of an existing skill commits",
    async (mode) => {
      const { workspaceDir, extractedRoot, install } = await fixture(
        versionedSkillFileContent("Before Update", "1.0.0"),
      );
      const handler = vi.fn<(event: PluginHookSkillChangedEvent) => void>();
      const registry = createMockPluginRegistry([]);
      addTestHook({ registry, pluginId: "test-plugin", hookName: "skill_changed", handler });
      initializeGlobalHookRunner(registry);
      if (mode === "update") {
        await install("hook-update", {
          mode: "install",
          policy: { origin: { type: "path", spec: "./skill" } },
        });
        handler.mockClear();
      } else {
        await fs.mkdir(path.join(workspaceDir, "skills", "hook-update"), { recursive: true });
      }
      await fs.writeFile(
        path.join(extractedRoot, "SKILL.md"),
        versionedSkillFileContent("After Update", "2.0.0"),
      );
      await fs.writeFile(path.join(extractedRoot, "payload.bin"), Buffer.from([0, 128, 255]));

      const result = await install("hook-update", {
        mode,
        policy: {
          origin:
            mode === "update"
              ? { type: "git", spec: "git:https://example.test/skill.git", commit: "abc123" }
              : { type: "upload" },
        },
      });

      if (mode === "install") {
        expect(result.ok).toBe(false);
        expect(handler).not.toHaveBeenCalled();
        return;
      }
      expect(result.ok).toBe(true);
      expect(handler).toHaveBeenCalledTimes(1);
      const event = handler.mock.calls[0]![0];
      expect(event).toMatchObject({
        action: "updated",
        source: "source-install",
        before: { name: "Before Update" },
        after: {
          name: "After Update",
          revision: { sourceVersion: "abc123" },
        },
      });
      expect(event.before!.revision.contentSha256).not.toBe(event.after!.revision.contentSha256);
      expect(event.before!.revision.treeSha256).not.toBe(event.after!.revision.treeSha256);
    },
  );

  it.each(["before apply", "after target check"] as const)(
    "refuses a guarded deferred update when the old skill disappears %s",
    async (when) => {
      const { workspaceDir, extractedRoot } = await fixture("new skill");
      const targetDir = resolveWorkspaceSkillInstallDir(workspaceDir, "weather");
      await writeSkill(targetDir, "old skill");
      const expectedClawHubState = {
        slug: "weather",
        skillFilePath: "SKILL.md",
        skillFileSha256: sha256Hex("old skill"),
        fileTreeSha256: await digestClawHubSkillTree(targetDir),
      };
      if (when === "before apply") {
        await fs.rm(targetDir, { recursive: true });
      }

      const result = await applyExtractedSkillRoot({
        workspaceDir,
        slug: "weather",
        extractedRoot,
        mode: "update",
        expectedClawHubState,
        deferCommit: true,
        assertOwned: () => undefined,
        beforeInstall: async () => {
          if (when === "after target check") {
            await fs.rm(targetDir, { recursive: true });
          }
          return undefined;
        },
      });

      expect(result).toMatchObject({ ok: false });
      await expect(fs.stat(targetDir)).rejects.toMatchObject({ code: "ENOENT" });
    },
  );

  it("emits a deferred update hook only after the owning transaction commits", async () => {
    const { extractedRoot, install } = await fixture(
      versionedSkillFileContent("Before Update", "1.0.0"),
    );
    const handler = vi.fn();
    initializeGlobalHookRunner(createMockPluginRegistry([{ hookName: "skill_changed", handler }]));
    await install("hook-update", {
      mode: "install",
      policy: { origin: { type: "path", spec: "./skill" } },
    });
    handler.mockClear();
    await fs.writeFile(
      path.join(extractedRoot, "SKILL.md"),
      versionedSkillFileContent("After Update", "2.0.0"),
    );

    const defer = () =>
      install("hook-update", {
        mode: "update",
        deferCommit: true,
        assertOwned: () => undefined,
        policy: { origin: { type: "path", spec: "./skill" } },
      });
    const rolledBack = await defer();
    expect(rolledBack.ok).toBe(true);
    if (!rolledBack.ok || !rolledBack.transaction) {
      throw new Error("expected deferred skill transaction");
    }
    expect(handler).not.toHaveBeenCalled();
    await rolledBack.transaction.rollback();
    expect(handler).not.toHaveBeenCalled();

    const committed = await defer();
    expect(committed.ok).toBe(true);
    if (!committed.ok || !committed.transaction) {
      throw new Error("expected deferred skill transaction");
    }
    expect(handler).not.toHaveBeenCalled();
    await committed.transaction.commit();
    expect(handler).toHaveBeenCalledTimes(1);
    expect(handler.mock.calls[0]?.[0]).toMatchObject({ action: "updated" });
  });

  it("refuses a deferred replacement without a live owner guard", async () => {
    const root = await tempDirs.make("openclaw-skill-deferred-owner-");
    const workspaceDir = path.join(root, "workspace");
    const extractedRoot = path.join(root, "extracted");
    const targetDir = path.join(workspaceDir, "skills", "guarded");
    await fs.mkdir(targetDir, { recursive: true });
    await fs.mkdir(extractedRoot, { recursive: true });
    await fs.writeFile(path.join(targetDir, "SKILL.md"), skillFileContent("Before"));
    await fs.writeFile(path.join(extractedRoot, "SKILL.md"), skillFileContent("After"));

    const result = await installExtractedSkillRoot({
      workspaceDir,
      slug: "guarded",
      extractedRoot,
      mode: "update",
      deferCommit: true,
      policy: { origin: { type: "path", spec: "./skill" } },
    });

    expect(result).toMatchObject({
      ok: false,
      error: "Deferred skill replacement requires a live owner guard.",
    });
    expect(await read(targetDir)).toBe(skillFileContent("Before"));
  });
});
