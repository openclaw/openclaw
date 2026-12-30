import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { registerAgentWorkspaceAccess } from "../../agents/workspace-access.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { withUserPathBaseDirectory } from "../../infra/home-dir.js";
import { runCommandWithTimeout } from "../../process/exec.js";
import { resolveSkillCommandInvocation } from "../discovery/chat-command-invocation.js";
import { buildWorkspaceSkillCommandSpecs } from "../discovery/command-specs.js";
import { buildWorkspaceSkillStatus, prepareWorkspaceSkillStatus } from "../discovery/status.js";
import { resolveExplicitSkillResource } from "../runtime/resources.js";
import { installSkill } from "./install.js";
import { installSkillFromSource, isSkillSourceInstallSpec } from "./source-install.js";

async function writeSkill(
  dir: string,
  params: { name?: string; description?: string; skillKey?: string } = {},
) {
  await fs.mkdir(dir, { recursive: true });
  const metadata = params.skillKey
    ? `metadata: ${JSON.stringify({ openclaw: { skillKey: params.skillKey } })}\n`
    : "";
  await fs.writeFile(
    path.join(dir, "SKILL.md"),
    `---
name: ${params.name ?? path.basename(dir)}
description: ${params.description ?? "A local skill"}
${metadata}---
`,
  );
}

async function initGitSkillRepo(repoDir: string, name = "git-skill") {
  await writeSkill(repoDir, { name });
  await runGitOk(repoDir, ["init"]);
  await commitGitSkill(repoDir, "add skill");
}

async function commitGitSkill(repoDir: string, message: string) {
  await runGitOk(repoDir, ["add", "SKILL.md"]);
  await runGitOk(repoDir, ["commit", "-m", message]);
}

async function runGitOk(repoDir: string, args: string[]) {
  const result = await runCommandWithTimeout(
    ["git", "-c", "user.email=test@example.com", "-c", "user.name=Test User", ...args],
    { cwd: repoDir, timeoutMs: 30_000 },
  );
  if (result.code !== 0) {
    throw new Error(result.stderr || result.stdout || `git ${args.join(" ")} failed`);
  }
  return result.stdout.trim();
}

async function capturePolicyConfig(capturePath: string) {
  await fs.chmod(root, 0o700);
  const scriptPath = path.join(root, "capture-policy.cjs");
  await fs.writeFile(
    scriptPath,
    [
      `#!${process.execPath}`,
      "const fs = require('node:fs');",
      "let input = '';",
      "process.stdin.on('data', (chunk) => { input += chunk; });",
      "process.stdin.on('end', () => {",
      "  fs.writeFileSync(process.env.CAPTURE_PATH, input);",
      "  process.stdout.write(JSON.stringify({ protocolVersion: 1, decision: 'allow' }));",
      "});",
      "",
    ].join("\n"),
    { mode: 0o700 },
  );
  return {
    security: {
      installPolicy: {
        enabled: true,
        exec: {
          source: "exec" as const,
          command: scriptPath,
          env: { CAPTURE_PATH: capturePath },
          trustedDirs: [root],
        },
      },
    },
  };
}

const tempDirs = createTempDirTracker();
let root: string, workspaceDir: string, sourceDir: string;
beforeEach(() => {
  root = tempDirs.make("openclaw-skill-source-");
  workspaceDir = path.join(root, "workspace");
  sourceDir = path.join(root, "source");
});
afterEach(() => {
  vi.unstubAllEnvs();
  tempDirs.cleanup();
});
function install(overrides: Partial<Parameters<typeof installSkillFromSource>[0]> = {}) {
  return installSkillFromSource({ workspaceDir, spec: sourceDir, ...overrides });
}

async function prepareOrigin() {
  await writeSkill(sourceDir, { name: "frontmatter-skill" });
  const skillDir = path.join(workspaceDir, "skills", "custom-name");
  expect(await install({ slug: "custom-name" })).toMatchObject({
    slug: "custom-name",
    source: "path",
    targetDir: skillDir,
  });
  const metadataDir = path.join(skillDir, ".openclaw");
  return { skillDir, metadataDir, marker: path.join(metadataDir, "source-origin.json") };
}

function skillStatus() {
  return buildWorkspaceSkillStatus(workspaceDir, {
    managedSkillsDir: path.join(root, "managed-skills"),
  });
}

function mutateAfterStat(marker: string, mutate: () => void) {
  let changed = false;
  const lstat = fsSync.lstatSync.bind(fsSync);
  const observation = vi.spyOn(fsSync, "lstatSync").mockImplementation((...args) => {
    const stat = lstat(...args);
    if (!changed && String(args[0]) === marker) {
      changed = true;
      mutate();
    }
    return stat;
  });
  return { changed: () => changed, restore: () => observation.mockRestore() };
}

describe("installSkillFromSource", () => {
  it.each(["", "Display name with spaces"])(
    "uses the source label for display name %j",
    async (name) => {
      sourceDir = path.join(root, "source-label");
      await writeSkill(sourceDir, { name });
      const result = await install();
      expect(result.slug).toBe("source-label");
      await expect(fs.readFile(path.join(result.targetDir, "SKILL.md"), "utf8")).resolves.toContain(
        "A local skill",
      );
    },
  );

  it("rejects a workspace-root source before creating the skills directory", async () => {
    await writeSkill(workspaceDir, { name: "workspace-demo" });
    await expect(install({ spec: workspaceDir })).rejects.toThrow(
      "Put the skill in its own folder and install from there.",
    );
    expect(await fs.readdir(workspaceDir)).toEqual(["SKILL.md"]);
  });

  it.each([
    "relative",
    "file URL",
    "file URL with an encoded slash",
    "nested",
    ...(process.platform === "win32"
      ? []
      : [
          "colon",
          "symlink before ..",
          "insteadOf",
          "repository suffix",
          "regular file before suffix",
          "implicit bundle",
          ...(process.platform === "linux" ? ["non-UTF-8 alias", "non-UTF-8 suffix"] : []),
        ]),
  ])("preserves a %s Git checkout that a forced install would replace", async (kind) => {
    const nested = kind === "nested" || kind === "colon";
    const relative = nested
      ? `./skills/demo/${kind === "colon" ? "@team:repo" : "repo"}`
      : "./skills/demo";
    const repo = path.join(workspaceDir, relative);
    await initGitSkillRepo(repo, nested ? "other" : "demo");
    const commit = await runGitOk(repo, ["rev-parse", "HEAD"]);
    await fs.appendFile(path.join(repo, "SKILL.md"), "local edits");
    await fs.writeFile(path.join(repo, "notes.txt"), "untracked");
    let input = relative;
    if (kind === "file URL") {
      input = pathToFileURL(repo).href;
    } else if (kind === "file URL with an encoded slash") {
      input = pathToFileURL(repo).href.replace("/skills/demo", "/skills%2Fdemo");
    } else if (kind === "symlink before ..") {
      const child = path.join(workspaceDir, "skills", "child");
      await fs.mkdir(child);
      await fs.symlink(child, sourceDir);
      input = `${pathToFileURL(sourceDir).href}%2F..%2Fdemo`;
    } else if (kind === "non-UTF-8 suffix") {
      const base = Buffer.concat([Buffer.from(sourceDir), Buffer.from([0xff])]);
      await fs.mkdir(base);
      await fs.writeFile(Buffer.concat([base, Buffer.from("/HEAD")]), "ordinary text");
      await fs.symlink(repo, Buffer.concat([base, Buffer.from(".git")]));
      input = `${pathToFileURL(sourceDir).href}%FF`;
    } else if (kind === "non-UTF-8 alias") {
      const alias = Buffer.concat([Buffer.from(sourceDir), Buffer.from([0xff])]);
      await fs.symlink(repo, alias);
      input = `${pathToFileURL(sourceDir).href}%FF`;
    } else if (kind === "implicit bundle") {
      await runGitOk(repo, ["bundle", "create", "release.bundle", "--all"]);
      input = "./skills/demo/release";
    } else if (kind === "regular file before suffix") {
      await fs.writeFile(sourceDir, "ordinary text");
      await fs.symlink(repo, `${sourceDir}.git`);
      input = "../source";
    } else if (kind === "repository suffix") {
      await fs.symlink(repo, `${sourceDir}.git`);
      input = pathToFileURL(sourceDir).href;
    } else if (kind === "insteadOf") {
      input = "https://example.invalid/demo.git";
      vi.stubEnv("HOME", root);
      await runGitOk(repo, [
        "config",
        "--file",
        path.join(root, ".gitconfig"),
        `url.${pathToFileURL(repo).href}.insteadOf`,
        input,
      ]);
    }
    const spec = `git:${input}`;

    await expect(
      withUserPathBaseDirectory(workspaceDir, () =>
        install({ spec, force: true, slug: nested ? "demo" : undefined }),
      ),
    ).rejects.toThrow("overlaps the install directory");
    if (kind === "implicit bundle") {
      await runGitOk(repo, ["bundle", "verify", "release.bundle"]);
    }
    expect(await runGitOk(repo, ["rev-parse", "HEAD"])).toBe(commit);
    expect(await fs.readFile(path.join(repo, "SKILL.md"), "utf8")).toContain("local edits");
    expect(await fs.readFile(path.join(repo, "notes.txt"), "utf8")).toBe("untracked");
  });

  it.each(
    process.platform === "linux"
      ? ["external", "non-UTF-8", "pointer file", "byte metadata"]
      : ["external"],
  )(
    "keeps the Git metadata of a separate %s worktree inside the skill being replaced",
    async (kind) => {
      const target = path.join(workspaceDir, "skills", "demo");
      await writeSkill(target, { name: "existing" });
      await initGitSkillRepo(sourceDir, "demo");
      const gitDir = path.join(target, "git-data");
      await runGitOk(sourceDir, ["init", "--separate-git-dir", gitDir]);
      const head = await runGitOk(sourceDir, ["rev-parse", "HEAD"]);
      let spec = `git:${pathToFileURL(sourceDir).href}`;
      if (kind === "pointer file") {
        spec += "/.git";
      } else if (kind === "byte metadata") {
        const storage = Buffer.concat([Buffer.from(gitDir), Buffer.from([0xff])]);
        await fs.rename(gitDir, storage);
        await fs.writeFile(
          path.join(sourceDir, ".git"),
          Buffer.concat([Buffer.from("gitdir: "), storage, Buffer.from("\n")]),
        );
      }
      const native = Buffer.concat([Buffer.from(sourceDir), Buffer.from([0xff])]);
      if (kind === "non-UTF-8") {
        await fs.rename(sourceDir, native);
        spec += "%FF";
      }
      try {
        await expect(install({ spec, force: true })).rejects.toThrow(
          "overlaps the install directory",
        );
      } finally {
        if (kind === "non-UTF-8") {
          await fs.rename(native, sourceDir);
        }
      }
      expect(await runGitOk(sourceDir, ["rev-parse", "HEAD"])).toBe(head);
      expect(await fs.readFile(path.join(target, "SKILL.md"), "utf8")).toContain("name: existing");
    },
  );

  it("keeps the object store used by an external shared clone", async () => {
    const target = path.join(workspaceDir, "skills", "demo");
    await initGitSkillRepo(target, "demo");
    await runGitOk(root, ["clone", "--shared", target, sourceDir]);
    const head = await runGitOk(sourceDir, ["rev-parse", "HEAD"]);
    await expect(
      install({ spec: `git:${pathToFileURL(sourceDir).href}`, force: true }),
    ).rejects.toThrow("overlaps the install directory");
    expect(await runGitOk(sourceDir, ["cat-file", "-t", head])).toBe("commit");
    expect(await runGitOk(target, ["rev-parse", "HEAD"])).toBe(head);
  });

  it.runIf(process.platform === "linux").each(["file://", ""])(
    "installs an external checkout after a non-UTF-8 Git rewrite (%s)",
    async (prefix) => {
      await initGitSkillRepo(sourceDir, "demo");
      const head = await runGitOk(sourceDir, ["rev-parse", "HEAD"]);
      const checkout = Buffer.concat([Buffer.from(sourceDir), Buffer.from([0xff])]);
      await fs.rename(sourceDir, checkout);
      const url = "https://example.invalid/demo.git";
      vi.stubEnv("HOME", root);
      await fs.writeFile(
        path.join(root, ".gitconfig"),
        Buffer.concat([
          Buffer.from(`[url "${prefix}`),
          checkout,
          Buffer.from(`"]\n\tinsteadOf = ${url}\n`),
        ]),
      );

      const result = await install({ spec: `git:${url}`, force: true });
      expect(result.git?.commit).toBe(head);
      expect(await fs.readFile(path.join(result.targetDir, "SKILL.md"), "utf8")).toContain(
        "name: demo",
      );
    },
  );

  it.skipIf(process.platform === "win32")(
    "preserves intermediate links to a bare Git source",
    async () => {
      const target = path.join(workspaceDir, "skills", "demo");
      await writeSkill(target, { name: "existing" });
      await initGitSkillRepo(sourceDir, "demo");
      const bare = path.join(root, "bare.git");
      await runGitOk(root, ["clone", "--bare", sourceDir, bare]);
      const link = path.join(target, "link");
      const alias = path.join(root, "alias");
      await fs.symlink(bare, link);
      await fs.symlink(link, alias);
      const head = await runGitOk(alias, ["rev-parse", "HEAD"]);

      await expect(
        install({ spec: `git:${pathToFileURL(alias).href}`, force: true }),
      ).rejects.toThrow("overlaps the install directory");
      expect(await runGitOk(alias, ["rev-parse", "HEAD"])).toBe(head);
      expect(await fs.readFile(path.join(target, "SKILL.md"), "utf8")).toContain("name: existing");
    },
  );

  it.skipIf(process.platform === "win32").each(["bare", "worktree"])(
    "installs an external %s repository reached through a symlink before ..",
    async (kind) => {
      const target = path.join(workspaceDir, "skills", "demo");
      await writeSkill(target, { name: "existing" });
      const child = path.join(root, "child");
      await fs.mkdir(child);
      const alias = path.join(workspaceDir, "skills", "alias");
      await fs.symlink(child, alias);
      const repo = path.join(root, "demo");
      if (kind === "bare") {
        await initGitSkillRepo(sourceDir, "demo");
        await runGitOk(root, ["clone", "--bare", sourceDir, repo]);
      } else {
        await initGitSkillRepo(repo, "demo");
      }
      const head = await runGitOk(repo, ["rev-parse", "HEAD"]);

      const result = await install({
        spec: `git:${pathToFileURL(alias).href}/../demo`,
        force: true,
      });
      expect(result.git?.commit).toBe(head);
      expect(await fs.readFile(path.join(target, "SKILL.md"), "utf8")).toContain("name: demo");
      expect(await runGitOk(repo, ["rev-parse", "HEAD"])).toBe(head);
    },
  );

  it.runIf(process.platform === "linux")(
    "protects the relative target of a byte-named Gitfile ahead of a .git sibling",
    async () => {
      const target = path.join(workspaceDir, "skills", "demo");
      await initGitSkillRepo(target, "demo");
      const head = await runGitOk(target, ["rev-parse", "HEAD"]);
      const file = Buffer.concat([Buffer.from(sourceDir), Buffer.from([0xff])]);
      const pointer = `gitdir: ${path.relative(root, path.join(target, ".git"))}\n`;
      await fs.writeFile(file, pointer);
      await initGitSkillRepo(sourceDir, "sibling");
      await fs.rename(sourceDir, Buffer.concat([file, Buffer.from(".git")]));
      const url = `${pathToFileURL(sourceDir).href}%FF`;

      await expect(install({ spec: `git:${url}`, force: true })).rejects.toThrow(
        "overlaps the install directory",
      );
      expect(await fs.readFile(file, "utf8")).toBe(pointer);
      expect(await runGitOk(target, ["rev-parse", "HEAD"])).toBe(head);
      expect(await runGitOk(target, ["cat-file", "-t", head])).toBe("commit");
    },
  );

  it.skipIf(process.platform === "win32")(
    "protects every plausible source when initial-branch rewrites disagree",
    async () => {
      const target = path.join(workspaceDir, "skills", "demo");
      await initGitSkillRepo(target, "demo");
      await runGitOk(target, ["branch", "-M", "main"]);
      const head = await runGitOk(target, ["rev-parse", "HEAD"]);
      await fs.writeFile(path.join(target, "notes.txt"), "local edits");
      await initGitSkillRepo(sourceDir, "external");
      vi.stubEnv("HOME", root);
      await fs.writeFile(
        path.join(root, ".gitconfig"),
        '[init]\n  defaultBranch = staging\n[includeIf "onbranch:staging"]\n  path = before-checkout\n',
      );
      const url = pathToFileURL(sourceDir).href;
      await fs.writeFile(
        path.join(root, "before-checkout"),
        `[url "${pathToFileURL(target).href}"]\n  insteadOf = ${url}\n`,
      );

      await expect(install({ spec: `git:${url}`, slug: "demo", force: true })).rejects.toThrow(
        "overlaps the install directory",
      );
      expect(await runGitOk(target, ["rev-parse", "HEAD"])).toBe(head);
      expect(await fs.readFile(path.join(target, "notes.txt"), "utf8")).toBe("local edits");
    },
  );

  it("checks a bare shared repository's own alternates even when an empty .git directory exists", async () => {
    const target = path.join(workspaceDir, "skills", "demo");
    await writeSkill(target, { name: "existing" });
    const donor = path.join(target, "donor");
    await initGitSkillRepo(donor, "demo");
    await runGitOk(root, ["clone", "--bare", "--shared", donor, sourceDir]);
    await fs.mkdir(path.join(sourceDir, ".git"));
    const head = await runGitOk(sourceDir, ["rev-parse", "HEAD"]);
    await expect(
      install({ spec: `git:${pathToFileURL(sourceDir).href}`, force: true }),
    ).rejects.toThrow("overlaps the install directory");
    expect(await runGitOk(sourceDir, ["cat-file", "-t", head])).toBe("commit");
    expect(await fs.readFile(path.join(target, "SKILL.md"), "utf8")).toContain("name: existing");
  });

  it.runIf(process.platform === "linux").each(["plain", "byte", "alias", "outside"])(
    "checks non-UTF-8 borrowed Git objects (%s)",
    async (kind) => {
      const target = path.join(workspaceDir, "skills", "demo");
      await writeSkill(target, { name: "existing" });
      const donor = path.join(kind === "outside" ? root : target, "donor");
      await initGitSkillRepo(donor, "demo");
      await runGitOk(root, ["clone", "--shared", donor, sourceDir]);
      const head = await runGitOk(sourceDir, ["rev-parse", "HEAD"]);
      const byteName = (name: string) => Buffer.concat([Buffer.from(name), Buffer.from([0xff])]);
      const storage = byteName(kind === "alias" ? path.join(root, "link") : donor);
      if (kind === "alias") {
        await fs.symlink(donor, storage);
      } else {
        await fs.rename(donor, storage);
      }
      await fs.writeFile(
        path.join(sourceDir, ".git/objects/info/alternates"),
        Buffer.concat([storage, Buffer.from("/.git/objects\n")]),
      );
      expect(await runGitOk(sourceDir, ["cat-file", "-t", head])).toBe("commit");
      if (kind === "byte") {
        await fs.rename(sourceDir, byteName(sourceDir));
      }
      try {
        const spec = `git:${pathToFileURL(sourceDir).href}${kind === "byte" ? "%FF" : ""}`;
        const result = install({ spec, force: true });
        if (kind === "outside") {
          expect((await result).targetDir).toBe(target);
        } else {
          await expect(result).rejects.toThrow("overlaps the install directory");
        }
      } finally {
        if (kind === "byte") {
          await fs.rename(byteName(sourceDir), sourceDir);
        }
      }
      expect(await runGitOk(sourceDir, ["cat-file", "-t", head])).toBe("commit");
      expect(await fs.readFile(path.join(target, "SKILL.md"), "utf8")).toContain(
        kind === "outside" ? "name: demo" : "name: existing",
      );
    },
  );

  it.each(["demo.bundle", "demo"])("installs an external Git bundle via %s", async (input) => {
    await initGitSkillRepo(sourceDir, "demo");
    const bundle = path.join(root, "demo.bundle");
    await runGitOk(sourceDir, ["bundle", "create", bundle, "--all"]);
    const target = path.join(workspaceDir, "skills", "demo");
    await writeSkill(target, { name: "existing" });
    const result = await withUserPathBaseDirectory(root, () =>
      install({ spec: `git:./${input}`, force: true }),
    );
    expect(result.targetDir).toBe(target);
    expect(await fs.readFile(path.join(target, "SKILL.md"), "utf8")).toContain("name: demo");
    await runGitOk(sourceDir, ["bundle", "verify", bundle]);
  });

  it("installs a Git export when the checkout contains the workspace skills directory", async () => {
    await initGitSkillRepo(workspaceDir, "demo");
    const commit = await runGitOk(workspaceDir, ["rev-parse", "HEAD"]);
    const result = await withUserPathBaseDirectory(workspaceDir, () =>
      install({ spec: "git:./", force: true }),
    );
    expect(result.targetDir).toBe(path.join(workspaceDir, "skills", "demo"));
    expect(await fs.readFile(path.join(result.targetDir, "SKILL.md"), "utf8")).toContain(
      "name: demo",
    );
    expect(await runGitOk(workspaceDir, ["rev-parse", "HEAD"])).toBe(commit);
  });

  it("installs only the committed files from an external Git checkout", async () => {
    await initGitSkillRepo(sourceDir, "demo");
    const targetDir = path.join(workspaceDir, "skills", "demo");
    await writeSkill(targetDir, { name: "old" });
    const result = await withUserPathBaseDirectory(workspaceDir, () =>
      install({ spec: "git:../source", force: true }),
    );
    expect(result.targetDir).toBe(targetDir);
    expect(await fs.readFile(path.join(targetDir, "SKILL.md"), "utf8")).toContain("name: demo");
    await expect(fs.stat(path.join(targetDir, ".git"))).rejects.toHaveProperty("code", "ENOENT");
  });

  it
    .skipIf(process.platform === "win32")
    .each(process.platform === "linux" ? ["plain", "non-UTF-8"] : ["plain"])(
    "prefers an exact %s Git checkout over a sibling with a .git suffix",
    async (kind) => {
      await initGitSkillRepo(sourceDir, "demo");
      const targetDir = path.join(workspaceDir, "skills", "demo");
      await initGitSkillRepo(targetDir, "old");
      let spec = `git:${pathToFileURL(sourceDir).href}`;
      if (kind === "non-UTF-8") {
        const base = Buffer.concat([Buffer.from(sourceDir), Buffer.from([0xff])]);
        await fs.rename(sourceDir, base);
        await fs.symlink(targetDir, Buffer.concat([base, Buffer.from(".git")]));
        spec += "%FF";
      } else {
        await fs.symlink(targetDir, `${sourceDir}.git`);
      }
      const result = await install({ spec, force: true });
      expect(result.targetDir).toBe(targetDir);
      expect(await fs.readFile(path.join(targetDir, "SKILL.md"), "utf8")).toContain("name: demo");
    },
  );

  it("rejects an invalid explicit slug before inspecting malformed source content", async () => {
    await fs.mkdir(sourceDir);
    await fs.writeFile(path.join(sourceDir, "SKILL.md"), "description: unfenced\n");
    await expect(install({ slug: "../invalid" })).rejects.toThrow("Invalid skill slug: ../invalid");
    await expect(fs.access(path.join(workspaceDir, "skills"))).rejects.toThrow();
  });

  it.each(["active", "stopped"])(
    "installs local sources with a %s document-only adapter",
    async (state) => {
      await writeSkill(sourceDir, { name: "local-guide" });
      const release = registerAgentWorkspaceAccess(workspaceDir, {
        bridge: { readFile: vi.fn(), writeFile: vi.fn(), stat: vi.fn() },
      });
      if (state === "stopped") {
        release();
      }
      try {
        expect(await install()).toMatchObject({ slug: "local-guide", source: "path" });
        await expect(
          fs.readFile(path.join(workspaceDir, "skills/local-guide/SKILL.md"), "utf8"),
        ).resolves.toContain("local-guide");
        expect((await prepareWorkspaceSkillStatus(workspaceDir)).report.skills).toEqual(
          expect.arrayContaining([expect.objectContaining({ name: "local-guide" })]),
        );
        expect(
          await installSkill({ workspaceDir, skillName: "local-guide", installId: "missing" }),
        ).toMatchObject({ ok: false, message: "Installer not found: missing" });
      } finally {
        release();
      }
    },
  );

  it.each(["unfenced", "oversized", "comment-only", "indented-comment-only"] as const)(
    "rejects %s SKILL.md before copying it",
    async (kind) => {
      const slug = kind === "unfenced" ? "probe-x" : "oversized-skill";
      if (kind === "unfenced") {
        await fs.mkdir(sourceDir, { recursive: true });
        await fs.writeFile(
          path.join(sourceDir, "SKILL.md"),
          "name: probe-x\nversion: 1.0.0\ndescription: probe\n\n---\n\nUse when testing.\n",
        );
      } else if (kind === "comment-only" || kind === "indented-comment-only") {
        await writeSkill(sourceDir, {
          name: slug,
          description:
            kind === "comment-only" ? "# Add a description here" : "\n  # Add a description here",
        });
      } else {
        await writeSkill(sourceDir, { name: slug, description: "x".repeat(80) });
      }
      const result = install(
        kind === "oversized"
          ? { config: { skills: { limits: { maxSkillFileBytes: 64 } } } }
          : { slug },
      );
      await expect(result).rejects.toThrow(
        kind === "oversized" ? "File exceeds 64 bytes" : "description is required",
      );
      if (kind === "oversized") {
        await expect(result).rejects.not.toThrow("invalid frontmatter");
      }
      await expect(fs.access(path.join(workspaceDir, "skills", slug))).rejects.toThrow();
    },
  );

  it("copies a skill installed through a directory symlink", async () => {
    await writeSkill(sourceDir);
    const alias = path.join(root, "skill-alias");
    await fs.symlink(sourceDir, alias, "junction");

    const { targetDir } = await install({ spec: alias });

    expect((await fs.lstat(targetDir)).isDirectory()).toBe(true);
    expect(await fs.readFile(path.join(targetDir, "SKILL.md"), "utf8")).toBe(
      await fs.readFile(path.join(sourceDir, "SKILL.md"), "utf8"),
    );
  });

  it("installs a valid SKILL.md that is hardlinked to another file", async () => {
    await writeSkill(sourceDir, { name: "linked-skill" });
    const alias = path.join(root, "linked-alias.md");
    await fs.link(path.join(sourceDir, "SKILL.md"), alias);

    const result = await install();

    const installed = path.join(workspaceDir, "skills", "linked-skill", "SKILL.md");
    expect(result).toMatchObject({
      slug: "linked-skill",
      source: "path",
      targetDir: path.dirname(installed),
    });
    const [installedStat, aliasStat] = await Promise.all([fs.lstat(installed), fs.lstat(alias)]);
    expect(installedStat.nlink).toBe(1);
    expect(installedStat.ino).not.toBe(aliasStat.ino);
    await expect(fs.readFile(installed, "utf8")).resolves.toContain("linked-skill");
  });

  function runnableSkill(name: string) {
    return resolveSkillCommandInvocation({
      commandBodyNormalized: `/skill ${name}`,
      skillCommands: buildWorkspaceSkillCommandSpecs(workspaceDir, {
        managedSkillsDir: path.join(root, "managed-skills"),
      }),
    })?.command;
  }

  it("runs same-named skills separately when one is installed under --as", async () => {
    await writeSkill(sourceDir, { name: "release-notes", description: "App" });
    await install();
    await writeSkill(sourceDir, { name: "release-notes", description: "SDK" });
    await install({ slug: "sdk-notes" });

    expect(runnableSkill("release-notes")?.description).toBe("App");
    const sdk = runnableSkill("sdk-notes");
    expect(sdk).toMatchObject({
      skillName: "sdk-notes",
      displayName: "sdk-notes",
      description: "SDK",
    });
    await expect(
      resolveExplicitSkillResource({ name: "sdk-notes", path: sdk!.skillFile! }),
    ).resolves.toMatchObject({ name: "sdk-notes" });
  });

  it("keeps the --as name when a later reinstall omits --as", async () => {
    await writeSkill(sourceDir, { name: "Release Notes", description: "SDK" });
    const { slug } = await install({ slug: path.basename(sourceDir) });

    await install({ force: true });

    expect(runnableSkill(slug)).toMatchObject({ skillName: slug, description: "SDK" });
  });

  it("keeps the --as name when the reinstalled SKILL.md has a new name", async () => {
    await writeSkill(sourceDir, { name: "weekly-report", description: "Old" });
    await install();
    await writeSkill(sourceDir, { name: "team-report", description: "New" });

    await install({ slug: "weekly-report", force: true });

    expect(runnableSkill("weekly-report")).toMatchObject({
      skillName: "weekly-report",
      description: "New",
    });
  });

  it.each([
    { sibling: false, name: "release-notes" },
    { sibling: true, name: "sdk-notes" },
  ])("reinstalls an older --as skill as $name when sibling=$sibling", async ({ sibling, name }) => {
    await writeSkill(sourceDir, { name: "release-notes", description: "SDK" });
    const { targetDir } = await install({ slug: "sdk-notes" });
    const marker = path.join(targetDir, ".openclaw", "source-origin.json");
    const { name: _name, ...olderOrigin } = JSON.parse(await fs.readFile(marker, "utf8"));
    await fs.writeFile(marker, JSON.stringify(olderOrigin));
    if (sibling) {
      await writeSkill(path.join(workspaceDir, "skills", "team", "sdk-notes"), {
        name: "release-notes",
        description: "App",
      });
    } else {
      expect(runnableSkill("release-notes")?.description).toBe("SDK");
    }

    await install({ slug: "sdk-notes", force: true });

    expect(runnableSkill(name)?.description).toBe("SDK");
    expect(runnableSkill("release-notes")?.description).toBe(sibling ? "App" : "SDK");
  });

  it.each(["hardlink", "frontmatter"])(
    "resolves source-installed skill keys with %s metadata",
    async (kind) => {
      const { skillDir } = await prepareOrigin();
      if (kind === "hardlink") {
        await fs.link(
          path.join(skillDir, ".openclaw", "source-origin.json"),
          path.join(root, "origin-hardlink.json"),
        );
      } else if (kind === "frontmatter") {
        await writeSkill(skillDir, { name: "frontmatter-skill", skillKey: "declared-key" });
      }
      const skillKey = kind === "frontmatter" ? "declared-key" : "custom-name";
      expect(skillStatus().skills.find((entry) => entry.skillKey === skillKey)).toMatchObject({
        name: "custom-name",
        skillKey,
      });
    },
  );

  it.each(["before-read", "during-admission"])(
    "ignores source-origin metadata that becomes oversized %s",
    async (when) => {
      const { marker } = await prepareOrigin();
      if (when === "before-read") {
        await fs.appendFile(marker, " ".repeat(20 * 1024));
      }
      const observation =
        when === "during-admission"
          ? mutateAfterStat(marker, () => fsSync.appendFileSync(marker, " ".repeat(20 * 1024)))
          : undefined;

      try {
        const status = skillStatus();
        expect(status.skills.find((entry) => entry.skillKey === "custom-name")).toBeUndefined();
        expect(status.skills.find((entry) => entry.skillKey === "frontmatter-skill")).toBeDefined();
        if (when === "during-admission") {
          expect(observation?.changed()).toBe(true);
        }
      } finally {
        observation?.restore();
      }
    },
  );

  it
    .runIf(process.platform !== "win32")
    .each(["contained-parent", "escaping-parent", "final-symlink", "swapped-final-symlink"])(
    "preserves source-origin link policy for %s",
    async (kind) => {
      const { skillDir, metadataDir, marker } = await prepareOrigin();
      const replacement = path.join(metadataDir, "origin-copy.json");
      if (kind.endsWith("parent")) {
        const target = path.join(kind === "contained-parent" ? skillDir : root, "origin");
        await fs.rename(metadataDir, target);
        await fs.symlink(target, metadataDir, "dir");
      } else if (kind === "final-symlink") {
        await fs.rename(marker, replacement);
        await fs.symlink(replacement, marker);
      }
      const observation =
        kind === "swapped-final-symlink"
          ? mutateAfterStat(marker, () => {
              fsSync.renameSync(marker, replacement);
              fsSync.symlinkSync(replacement, marker);
            })
          : undefined;
      try {
        const status = skillStatus();
        const expected = kind === "contained-parent" ? "custom-name" : "frontmatter-skill";
        expect(status.skills.find((entry) => entry.baseDir === skillDir)).toMatchObject({
          name: expected,
          skillKey: expected,
        });
        if (kind === "swapped-final-symlink") {
          expect(observation?.changed()).toBe(true);
        }
      } finally {
        observation?.restore();
      }
    },
  );

  it.each(["GIT_DIR", "GIT_CONFIG_SYSTEM"] as const)(
    "isolates git commands from inherited %s",
    async (variable) => {
      const repoDir = path.join(root, "repo");
      const poisonRepoDir = path.join(root, "poison");
      await initGitSkillRepo(repoDir, "good-skill");
      await initGitSkillRepo(poisonRepoDir, "poison-skill");
      const expectedCommit = await runGitOk(repoDir, ["rev-parse", "HEAD"]);
      let poisonPath = path.join(poisonRepoDir, ".git");
      if (variable === "GIT_CONFIG_SYSTEM") {
        poisonPath = path.join(root, "system.gitconfig");
        await fs.writeFile(
          poisonPath,
          `[url "file://${poisonRepoDir}/"]\n\tinsteadOf = file://${repoDir}\n`,
        );
      }
      vi.stubEnv(variable, poisonPath);
      const result = await install({ spec: `git:file://${repoDir}` });
      expect(result).toMatchObject({
        slug: "good-skill",
        source: "git",
        git: { commit: expectedCommit },
      });
    },
  );

  it.each([
    ["default branch", undefined, true],
    ["full commit", "commit", false],
    ["slash-containing branch", "feature/skill", true],
  ] as const)(
    "reports %s git skill sources with expected mutability to policy",
    async (_name, sourceRef, expectedMutable) => {
      const repoDir = path.join(root, "repo");
      await initGitSkillRepo(repoDir);
      if (sourceRef === "feature/skill") {
        await runGitOk(repoDir, ["branch", "-M", "main"]);
        await runGitOk(repoDir, ["checkout", "-b", sourceRef]);
        await writeSkill(repoDir, { name: "feature-skill", description: "Feature branch skill" });
        await commitGitSkill(repoDir, "update skill on branch");
        await runGitOk(repoDir, ["checkout", "main"]);
      }
      const commit = await runGitOk(repoDir, ["rev-parse", "HEAD"]);
      const capturePath = path.join(root, "policy-stdin.json");
      const ref = sourceRef === "commit" ? commit : sourceRef;

      const result = await install({
        spec: `git:file://${repoDir}${ref ? `@${ref}` : ""}`,
        config: await capturePolicyConfig(capturePath),
      });

      const slug = sourceRef === "feature/skill" ? "feature-skill" : "git-skill";
      const targetDir = path.join(workspaceDir, "skills", slug);
      expect(result).toMatchObject({ slug, source: "git", targetDir });
      expect(result.git?.commit).toMatch(/^[0-9a-f]{40}$/);
      await expect(fs.readFile(path.join(targetDir, "SKILL.md"), "utf8")).resolves.toContain(
        sourceRef === "feature/skill" ? "Feature branch skill" : "git-skill",
      );
      await expect(fs.access(path.join(targetDir, ".git"))).rejects.toThrow();
      const payload = JSON.parse(await fs.readFile(capturePath, "utf8")) as {
        source?: { kind?: string; mutable?: boolean };
      };
      expect(payload.source).toMatchObject({ kind: "git", mutable: expectedMutable });
    },
  );

  it("removes stale ClawHub lock tracking after source installs", async () => {
    await writeSkill(sourceDir, { name: "frontmatter-skill" });
    await fs.mkdir(path.join(workspaceDir, ".clawhub"), { recursive: true });
    await fs.mkdir(path.join(sourceDir, ".clawhub"), { recursive: true });
    await fs.writeFile(
      path.join(sourceDir, ".clawhub", "origin.json"),
      JSON.stringify({
        version: 1,
        registry: "https://clawhub.example",
        slug: "frontmatter-skill",
        installedVersion: "1.0.0",
        installedAt: 1,
      }),
    );
    await fs.writeFile(
      path.join(workspaceDir, ".clawhub", "lock.json"),
      JSON.stringify({
        version: 1,
        skills: { "frontmatter-skill": { version: "1.0.0", installedAt: 1 } },
      }),
    );

    expect(await install()).toMatchObject({ slug: "frontmatter-skill" });
    const lock = JSON.parse(
      await fs.readFile(path.join(workspaceDir, ".clawhub", "lock.json"), "utf8"),
    ) as { skills: Record<string, unknown> };
    expect(lock.skills["frontmatter-skill"]).toBeUndefined();
    await expect(
      fs.access(path.join(workspaceDir, "skills", "frontmatter-skill", ".clawhub")),
    ).rejects.toThrow();
  });

  it("reports a missing path without the raw system error", async () => {
    const spec = path.join(root, "missing-skill");
    const error: unknown = await install({ spec }).catch((caught: unknown) => caught);
    expect(formatErrorMessage(error)).toBe(`Skill path not found: ${spec}`);
  });

  it.skipIf(process.platform === "win32")(
    "keeps ENOTDIR when a parent of the skill path is a file",
    async () => {
      await fs.writeFile(sourceDir, "not a directory");
      const spec = path.join(sourceDir, "child");
      const error: unknown = await install({ spec }).catch((caught: unknown) => caught);
      expect(formatErrorMessage(error)).toContain("ENOTDIR");
    },
  );

  it.skipIf(process.platform === "win32")(
    "keeps the system error when a path cannot be read for another reason",
    async () => {
      const spec = path.join(root, "x".repeat(300));
      const error: unknown = await install({ spec }).catch((caught: unknown) => caught);
      expect(formatErrorMessage(error)).toContain("ENAMETOOLONG");
    },
  );

  it.each(["missing path", "git option injection"] as const)(
    "rejects a source spec containing %s",
    async (kind) => {
      const result = install({
        spec:
          kind === "missing path"
            ? "./missing-skill"
            : `git:--upload-pack=${path.join(root, "payload.git")}`,
      });
      await expect(result).rejects.toThrow(
        kind === "missing path" ? "Skill path not found" : "Unsupported git skill spec",
      );
    },
  );

  it.each([
    [".\\demo", true],
    ["..\\package-probe\\demo", true],
    ["~\\skills\\demo", true],
    ["./demo", true],
    ["../demo", true],
    ["~/demo", true],
    [".", true],
    ["..", true],
    ["demo", false],
    ["@scope/demo", false],
  ])("recognizes Windows and POSIX relative source install specs: %s -> %s", (spec, expected) => {
    expect(isSkillSourceInstallSpec(spec)).toBe(expected);
  });
});
