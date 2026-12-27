import syncFs from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { captureSkillReadRoot } from "../skills/runtime/resource-root.js";
import { createCanonicalFixtureSkill } from "../skills/test-support/test-helpers.js";
import { createHostWorkspaceEditTool, createHostWorkspaceWriteTool } from "./agent-tools.read.js";
import { resolvePatchFileOps } from "./apply-patch-file-ops.js";
import { createCoreCodingTools } from "./core-coding-tools.js";
import type { HostFileMutationPreparer } from "./host-file-write.js";
import { prepareParticipationTestRun } from "./participation-ceiling.test-support.js";
import { prepareCoreToolPolicy } from "./prepared-tool-surface.js";
import { prepareWorkspaceToolRoot, writeHostWorkspaceFile } from "./workspace-file-ops.js";
import { git, initializeGitFixture } from "./worktrees/git-fixture.test-support.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

const repository = (parent: string, name: string) =>
  initializeGitFixture(parent, name, "seed.txt", "fixture\n");

it("contains participant file tools to the invited worktree and read-only session attachments", async () => {
  const fixture = await fs.realpath(tempDirs.make("openclaw-participant-worktrees-"));
  const repo = await repository(fixture, "repo");
  const invited = path.join(fixture, "invited");
  const unrelated = path.join(fixture, "unrelated");
  await git(repo, "worktree", "add", "--quiet", "--detach", invited);
  await git(repo, "worktree", "add", "--quiet", "--detach", unrelated);
  const attachmentReadRoot = path.join(fixture, "session-attachments");
  await fs.mkdir(attachmentReadRoot);
  const attachment = path.join(attachmentReadRoot, "seed.txt");
  await fs.writeFile(attachment, "fixture\n");
  const foreignAttachments = path.join(fixture, "other-session-attachments");
  await fs.mkdir(foreignAttachments);
  await fs.writeFile(path.join(foreignAttachments, "seed.txt"), "fixture\n");
  const policy = structuredClone(
    prepareCoreToolPolicy({
      ...prepareParticipationTestRun({
        kind: "send",
        profileId: "guest",
        sessionKey: "agent:main:invited",
      }),
      sessionPermissionPolicy: { root: invited, mode: "full" },
    }),
  );
  const tools = createCoreCodingTools({
    ...policy,
    codingRoot: invited,
    containmentRoot: invited,
    attachmentReadRoot,
    includeBaseCodingTools: true,
    shellTools: "patch-only",
    skillReadResources: {
      hostRoots: [captureSkillReadRoot(foreignAttachments)],
      skills: [
        {
          ...createCanonicalFixtureSkill({
            name: "outside",
            description: "Outside the invited session",
            filePath: path.join(foreignAttachments, "seed.txt"),
            baseDir: foreignAttachments,
            source: "test",
          }),
          readContent: "prepared outside content",
        },
      ],
    },
    execDefaults: {},
    processDefaults: {},
  });
  const execute = (name: string, args: Record<string, unknown>) =>
    tools.find((tool) => tool.name === name)!.execute(name, args);
  for (const root of [invited, unrelated, attachmentReadRoot, foreignAttachments]) {
    const target = path.join(root, "seed.txt");
    for (const [name, args] of [
      ["read", { path: target }],
      ["ls", { path: root }],
      ["write", { path: target, content: "changed\n" }],
      ["edit", { path: target, edits: [{ oldText: "fixture", newText: "changed" }] }],
      [
        "apply_patch",
        {
          input: `*** Begin Patch\n*** Update File: ${target}\n@@\n-fixture\n+changed\n*** End Patch`,
        },
      ],
    ] as const) {
      await fs.writeFile(target, "fixture\n");
      const allowed = root === invited || (root === attachmentReadRoot && name === "read");
      if (allowed) {
        const result = await execute(name, args);
        if (name === "read") {
          expect(result.content).toEqual(
            expect.arrayContaining([
              expect.objectContaining({ text: expect.stringContaining("fixture") }),
            ]),
          );
        }
      } else {
        await expect
          .soft(execute(name, args), `${name} outside invited root`)
          .rejects.toThrow(/escapes .*root/);
      }
      await expect
        .soft(fs.readFile(target, "utf8"))
        .resolves.toBe(allowed && name !== "read" && name !== "ls" ? "changed\n" : "fixture\n");
    }
  }
  const target = path.join(unrelated, "seed.txt");
  const added = path.join(unrelated, "nested", "added.txt");
  for (const tool of [
    createHostWorkspaceWriteTool(invited, policy),
    createHostWorkspaceEditTool(invited, policy),
  ]) {
    await expect(
      tool.execute("effect", {
        path: tool.name === "write" ? added : target,
        content: "changed\n",
        edits: [{ oldText: "fixture", newText: "changed" }],
      }),
    ).rejects.toThrow(/escapes .*root/);
  }
  await expect(
    writeHostWorkspaceFile(
      invited,
      prepareWorkspaceToolRoot,
      target,
      "changed\n",
      undefined,
      undefined,
      policy.strictWorkspaceRoot,
    ),
  ).rejects.toThrow(/escapes .*root/);
  const patch = await resolvePatchFileOps({ ...policy, cwd: invited });
  await expect(patch.readFile(target)).rejects.toThrow(/boundary read/);
  await expect(patch.writeFile(target, "changed\n")).rejects.toThrow(/escapes .*root/);
  await expect(patch.createFileExclusive(added, "changed\n")).rejects.toThrow(/escapes .*root/);
  await expect(patch.remove(target)).rejects.toThrow(/escapes .*root/);
  await expect(fs.readFile(target, "utf8")).resolves.toBe("fixture\n");
  expect((await fs.readdir(unrelated)).toSorted()).toEqual([".git", "seed.txt"]);
});

function fileTools(
  root: string,
  options: {
    codingRoot?: string;
    strictWorkspaceRoot?: boolean;
    attachmentReadRoot?: string;
    prepareHostFileMutation?: HostFileMutationPreparer;
  } = {},
) {
  const tools = createCoreCodingTools({
    codingRoot: root,
    containmentRoot: root,
    ...options,
    includeBaseCodingTools: true,
    shellTools: "patch-only",
    readOnly: false,
    applyPatchEnabled: true,
    applyPatchWorkspaceOnly: true,
    applyPatchContainmentSource: "config",
    workspaceOnly: true,
    execDefaults: {},
    processDefaults: {},
  });
  return async (name: string, args: Record<string, unknown>) =>
    tools.find((entry) => entry.name === name)!.execute(name, args);
}

it("writes and patches workspace files without inspecting Git metadata on the host", async () => {
  const fixture = await fs.realpath(tempDirs.make("openclaw-workspace-file-effects-"));
  const root = await repository(fixture, "repo");
  const target = path.join(root, "seed.txt");
  const execute = fileTools(root);
  await execute("write", { path: target, content: "warm\n" });
  using metadata = vi.spyOn(syncFs, "lstatSync");
  await execute("write", { path: target, content: "written\n" });
  await execute("apply_patch", {
    input: `*** Begin Patch\n*** Update File: ${target}\n@@\n-written\n+patched\n*** End Patch`,
  });
  expect(await fs.readFile(target, "utf8")).toBe("patched\n");
  expect(metadata.mock.calls.map(([file]) => file)).not.toContain(path.join(root, ".git"));
});

it("explains how to bind file tools before accessing another repository's linked worktree", async () => {
  const fixture = await fs.realpath(tempDirs.make("openclaw-worker-worktree-"));
  const workspace = await repository(fixture, "coordinator");
  const repo = await repository(fixture, "repo");
  const linked = path.join(fixture, "repo-wt", "worker");
  await git(repo, "worktree", "add", "--quiet", "--detach", linked);
  const target = path.join(linked, "seed.txt");
  const operations = [
    ["read", { path: target }],
    ["write", { path: target, content: "changed\n" }],
    ["edit", { path: target, edits: [{ oldText: "fixture", newText: "changed" }] }],
    [
      "apply_patch",
      {
        input: `*** Begin Patch\n*** Update File: ${target}\n@@\n-fixture\n+changed\n*** End Patch`,
      },
    ],
  ] as const;
  const coordinator = fileTools(workspace);
  const worker = fileTools(repo);
  for (const [name, args] of operations) {
    await fs.writeFile(target, "fixture\n");
    await expect(coordinator(name, args)).rejects.toThrow(
      /Path escapes sandbox root .*worker.*sessions_spawn.*cwd.*repository.*exec.*workdir/s,
    );
    await expect(fs.readFile(target, "utf8")).resolves.toBe("fixture\n");
    const result = await worker(name, args);
    if (name === "read") {
      expect(result.content).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ text: expect.stringContaining("fixture") }),
        ]),
      );
    }
    await expect(fs.readFile(target, "utf8")).resolves.toBe(
      name === "read" ? "fixture\n" : "changed\n",
    );
  }
  await expect(fs.readFile(path.join(workspace, "seed.txt"), "utf8")).resolves.toBe("fixture\n");
});

it("edits a registered checkout by its canonical path through a workspace alias", async () => {
  const fixture = tempDirs.make("openclaw-worktree-alias-");
  const repo = await repository(fixture, "repo");
  const checkout = path.join(fixture, "checkout");
  const alias = path.join(fixture, "workspace");
  await git(repo, "worktree", "add", "--quiet", "--detach", checkout);
  await fs.symlink(checkout, alias, process.platform === "win32" ? "junction" : "dir");
  const target = path.join(checkout, "README.md");
  await writeHostWorkspaceFile(alias, prepareWorkspaceToolRoot, target, "draft\n");
  await fileTools(alias)("edit", { path: target, edits: [{ oldText: "draft", newText: "ready" }] });
  await expect(fs.readFile(target, "utf8")).resolves.toBe("ready\n");
  const admin = await git(checkout, "rev-parse", "--absolute-git-dir");
  await fs.unlink(path.join(admin, "gitdir"));
  await expect(
    writeHostWorkspaceFile(alias, prepareWorkspaceToolRoot, target, "denied\n"),
  ).rejects.toThrow(/escapes workspace root/);
  await expect(fs.readFile(target, "utf8")).resolves.toBe("ready\n");
});

it("uses newly registered linked worktrees for host file tools and observes unregistration", async () => {
  const fixture = await fs.realpath(tempDirs.make("openclaw-linked-worktrees-"));
  const root = await repository(fixture, "repo");
  const attachmentReadRoot = path.join(fixture, "attachments");
  using exists = vi.spyOn(syncFs, "existsSync");
  const execute = fileTools(root, { attachmentReadRoot });
  expect(exists).not.toHaveBeenCalled();
  await fs.mkdir(attachmentReadRoot);
  const attachment = path.join(attachmentReadRoot, "input.txt");
  await fs.writeFile(attachment, "Attached input.");
  expect((await execute("read", { path: attachment })).content).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ text: expect.stringContaining("Attached input.") }),
    ]),
  );
  await expect(execute("write", { path: attachment, content: "denied" })).rejects.toThrow(
    /escapes .*root/,
  );
  const linked = path.join(fixture, "linked");
  await git(root, "worktree", "add", "--quiet", "--detach", linked);
  const target = path.join(linked, "nested", "note.txt");

  await execute("write", { path: target, content: "created\n" });
  await execute("edit", { path: target, edits: [{ oldText: "created", newText: "edited" }] });
  using syncRead = vi.spyOn(syncFs, "readFileSync");
  using syncOpen = vi.spyOn(syncFs, "openSync");
  using asyncOpen = vi.spyOn(fs, "open");
  using syncMetadata = vi.spyOn(syncFs, "lstatSync");
  const read = await execute("read", { path: target });
  expect(read.content).toEqual(
    expect.arrayContaining([expect.objectContaining({ text: expect.stringContaining("edited") })]),
  );
  expect(asyncOpen.mock.calls.map(([file]) => file)).toContain(path.join(linked, ".git"));
  expect(
    [...syncRead.mock.calls, ...syncOpen.mock.calls, ...syncMetadata.mock.calls].some(
      ([file]) => typeof file === "string" && path.basename(file) === ".git",
    ),
  ).toBe(false);
  await execute("apply_patch", {
    input: `*** Begin Patch\n*** Add File: ${path.join(linked, "patch.txt")}\n+created\n*** Update File: ${target}\n@@\n-edited\n+patched\n*** End Patch`,
  });
  await expect(fs.readFile(path.join(linked, "patch.txt"), "utf8")).resolves.toBe("created\n");
  const sibling = path.join(fixture, "sibling");
  await git(root, "worktree", "add", "--quiet", "--detach", sibling);
  await fileTools(linked)("write", { path: path.join(sibling, "note.txt"), content: "created\n" });

  const gitDir = await git(linked, "rev-parse", "--absolute-git-dir");
  let revoked = false;
  const executeWithRevocation = fileTools(root, {
    attachmentReadRoot,
    prepareHostFileMutation: async () => ({
      assertCurrent() {
        if (!revoked) {
          syncFs.rmSync(path.join(gitDir, "gitdir"));
          revoked = true;
        }
      },
    }),
  });
  await expect(
    executeWithRevocation("write", { path: target, content: "denied\n" }),
  ).rejects.toThrow(/escapes .*root/);
  expect(revoked).toBe(true);
  await expect(execute("write", { path: target, content: "still denied\n" })).rejects.toThrow(
    /escapes .*root/,
  );
  await expect(fs.readFile(target, "utf8")).resolves.toBe("patched\n");
});

async function expectMutationsDenied(
  execute: ReturnType<typeof fileTools>,
  target: string,
  reason: RegExp,
) {
  const before = await fs.readFile(target);
  const operations = [
    ["write", { path: target, content: "denied\n" }],
    ["edit", { path: target, edits: [{ oldText: "created", newText: "denied" }] }],
    [
      "apply_patch",
      {
        input: `*** Begin Patch\n*** Update File: ${target}\n@@\n-created\n+denied\n*** End Patch`,
      },
    ],
  ] as const;
  for (const [name, args] of operations) {
    await expect(execute(name, args), name).rejects.toThrow(reason);
    await expect(fs.readFile(target)).resolves.toEqual(before);
  }
}

it.each(["directory", "broken symlink", "looping symlink"])(
  "allows README edits under a stale Git pointer when objects is a %s",
  async (layout) => {
    const root = tempDirs.make("openclaw-workspace-stale-marker-");
    const project = path.join(root, "project");
    const objects = path.join(project, "objects");
    await fs.mkdir(project);
    if (layout === "directory") {
      await fs.mkdir(objects);
    } else if (layout === "looping symlink") {
      await fs.symlink(objects, objects, "dir");
    } else {
      await fs.writeFile(path.join(project, "cache"), "project data\n");
      await fs.symlink(path.join(project, "cache", "objects"), objects, "dir");
    }
    await fs.writeFile(path.join(project, "HEAD"), "project data\n");
    await fs.writeFile(path.join(root, ".git"), "gitdir: project\n");
    const target = path.join(project, "README.md");
    await fs.writeFile(target, "draft\n");
    await fileTools(root)("edit", {
      path: target,
      edits: [{ oldText: "draft", newText: "ready" }],
    });
    await expect(fs.readFile(target, "utf8")).resolves.toBe("ready\n");
  },
);

it("edits the README but protects Git files when a stale commondir names the workspace", async () => {
  const root = tempDirs.make("openclaw-workspace-stale-common-");
  const admin = path.join(root, "admin", "old");
  const marker = path.join(root, ".git");
  await fs.mkdir(admin, { recursive: true });
  await fs.symlink(admin, marker, "dir");
  await fs.writeFile(path.join(admin, "commondir"), "../..\n");
  await fs.writeFile(path.join(admin, "gitdir"), `${marker}\n`);
  const description = path.join(admin, "description");
  const readme = path.join(root, "README.md");
  await fs.writeFile(description, "created\n");
  await fs.writeFile(readme, "draft\n");
  const execute = fileTools(root);
  await expectMutationsDenied(execute, description, /Git metadata/);
  await execute("edit", { path: readme, edits: [{ oldText: "draft", newText: "ready" }] });
  await expect(fs.readFile(readme, "utf8")).resolves.toBe("ready\n");
});

async function createEnclosingWorkspace() {
  const parent = await fs.realpath(tempDirs.make("openclaw-enclosing-worktree-"));
  const root = path.join(parent, "workspace");
  const storage = path.join(root, "repo.git");
  const checkout = path.join(storage, "checkout");
  const source = await repository(parent, "source");
  await git(source, "clone", "--quiet", "--bare", "--template=", source, storage);
  await git(storage, "worktree", "add", "--quiet", "--detach", checkout);
  await fs.symlink(
    storage,
    path.join(root, ".git"),
    process.platform === "win32" ? "junction" : "dir",
  );
  return { parent, root, checkout, source };
}

it("deletes a final directory symlink in a registered checkout without changing its repository destination", async () => {
  const { root, checkout, source } = await createEnclosingWorkspace();
  const link = path.join(checkout, "dependency");
  await fs.symlink(source, link, process.platform === "win32" ? "junction" : "dir");
  const head = path.join(source, ".git", "HEAD");
  const before = await fs.readFile(head);
  const execute = fileTools(root);
  const remove = () =>
    execute("apply_patch", {
      input: `*** Begin Patch\n*** Delete File: ${link}\n*** End Patch`,
    });
  const backlink = path.join(await git(checkout, "rev-parse", "--absolute-git-dir"), "gitdir");
  await fs.rename(backlink, `${backlink}.hold`);
  await expect(remove()).rejects.toThrow(/Git metadata/);
  expect((await fs.lstat(link)).isSymbolicLink()).toBe(true);
  await fs.rename(`${backlink}.hold`, backlink);
  await remove();
  await expect(fs.lstat(link)).rejects.toMatchObject({ code: "ENOENT" });
  await expect(fs.readFile(path.join(source, "seed.txt"), "utf8")).resolves.toBe("fixture\n");
  await expect(fs.readFile(head)).resolves.toEqual(before);
});

it.skipIf(process.platform === "win32")(
  "edits a nested checkout from a trusted cwd alias but refuses unrelated aliases",
  async () => {
    const { parent, root, checkout } = await createEnclosingWorkspace();
    const alias = path.join(parent, "alias");
    const unrelated = path.join(parent, "unrelated");
    await fs.symlink(root, alias, "dir");
    await fs.symlink(root, unrelated, "dir");
    const readme = path.join(checkout, "README.md");
    await fs.writeFile(readme, "draft\n");
    const execute = fileTools(root, { codingRoot: path.join(alias, "repo.git", "checkout") });
    await execute("edit", { path: "README.md", edits: [{ oldText: "draft", newText: "created" }] });
    await expect(fs.readFile(readme, "utf8")).resolves.toBe("created\n");
    await expectMutationsDenied(
      execute,
      path.join(unrelated, "repo.git", "checkout", "README.md"),
      /escapes sandbox root/i,
    );
  },
);

async function createNestedCheckout(layout: string) {
  const parent = await fs.realpath(tempDirs.make("openclaw-workspace-enclosing-storage-"));
  const fixture = path.join(parent, "workspace");
  await fs.mkdir(fixture);
  const storage = path.join(fixture, "repo.git");
  const checkout = path.join(storage, "checkout");
  const privateMarker = layout === "marker pointing to private storage";
  const adminAboveCheckout = privateMarker || layout === "private directory above the checkout";
  const relocateAdmin = adminAboveCheckout || layout === "relocated administration directory";
  const relocated = path.join(adminAboveCheckout ? storage : checkout, "administration");
  const root = adminAboveCheckout ? path.join(relocated, "topic") : checkout;
  const project = layout === "nested empty marker" ? path.join(root, "docs") : root;
  if (layout === "separate directory") {
    await git(fixture, "init", "--template=", `--separate-git-dir=${storage}`, root);
  } else {
    const source = await repository(fixture, "source");
    await git(source, "clone", "--quiet", "--bare", "--template=", source, storage);
    await git(storage, "worktree", "add", "--quiet", "--detach", checkout);
    if (layout === "symlinked worktree marker") {
      const marker = path.join(root, ".git");
      const pointer = path.join(root, "pointer");
      await fs.rename(marker, pointer);
      await fs.symlink(pointer, marker, "file");
    } else if (relocateAdmin) {
      const admin = await git(checkout, "rev-parse", "--absolute-git-dir");
      await fs.rename(admin, relocated);
      if (adminAboveCheckout) {
        await fs.rename(checkout, root);
        await fs.writeFile(path.join(relocated, "gitdir"), `${path.join(root, ".git")}\n`);
      }
      await fs.symlink(relocated, admin, process.platform === "win32" ? "junction" : "dir");
      await fs.writeFile(path.join(relocated, "commondir"), `${storage}\n`);
      await fs.writeFile(path.join(root, ".git"), `gitdir: ${relocated}\n`);
      await fs.writeFile(path.join(relocated, "description"), "created\n");
    } else if (layout === "nested empty marker") {
      await fs.mkdir(path.join(project, ".git"), { recursive: true });
    }
  }
  const readme = path.join(project, "README.md");
  const alias = path.join(root, "storage");
  await fs.symlink(storage, alias, "dir");
  await fs.writeFile(path.join(storage, "description"), "created\n");
  const bindings = [root];
  if (layout !== "separate directory") {
    await fs.symlink(privateMarker ? relocated : storage, path.join(fixture, ".git"), "dir");
    bindings.unshift(fixture);
    if (process.platform !== "win32") {
      const workspaceAlias = path.join(parent, "workspace-alias");
      await fs.symlink(fixture, workspaceAlias, "dir");
      bindings.unshift(workspaceAlias);
    }
  }
  return {
    root,
    readme,
    alias,
    storage,
    bindings,
    relocated: relocateAdmin ? relocated : undefined,
  };
}

it("preserves both files when a strict patch would delete Git metadata after a README", async () => {
  const { root, readme } = await createNestedCheckout("relocated administration directory");
  const description = path.join(root, "administration", "description");
  await fs.writeFile(readme, "draft\n");
  const execute = fileTools(root, { strictWorkspaceRoot: true });
  await expect(
    execute("apply_patch", {
      input: `*** Begin Patch\n*** Delete File: ${readme}\n*** Delete File: ${description}\n*** End Patch`,
    }),
  ).rejects.toThrow(/Git metadata/);
  await expect.soft(fs.readFile(readme, "utf8")).resolves.toBe("draft\n");
  await expect.soft(fs.readFile(description, "utf8")).resolves.toBe("created\n");
  await execute("apply_patch", {
    input: `*** Begin Patch\n*** Delete File: ${readme}\n*** Add File: ${readme}\n+replaced\n*** End Patch`,
  });
  await expect(fs.readFile(readme, "utf8")).resolves.toBe("replaced\n");
});

it.each(["ordinary", "strict"])(
  "preserves the original file when a replacement would add a Git marker in %s workspace mode",
  async (mode) => {
    const { root } = await createNestedCheckout("regular worktree marker");
    const original = path.join(root, "fixture");
    await fs.writeFile(original, "original\n");
    const execute =
      mode === "strict" ? fileTools(root, { strictWorkspaceRoot: true }) : fileTools(root);
    const replace = (child: string) =>
      execute("apply_patch", {
        input: `*** Begin Patch\n*** Delete File: fixture\n*** Add File: fixture/${child}\n+new\n*** End Patch`,
      });
    await expect(replace(".git")).rejects.toThrow(/Git metadata/);
    await expect(fs.readFile(original, "utf8")).resolves.toBe("original\n");
    await replace("note.txt");
    await expect(fs.readFile(path.join(original, "note.txt"), "utf8")).resolves.toBe("new\n");
  },
);

it.each([
  "separate directory",
  "regular worktree marker",
  "symlinked worktree marker",
  "relocated administration directory",
  "private directory above the checkout",
  "marker pointing to private storage",
  "nested empty marker",
])("edits a nested checkout README and protects Git storage with a %s", async (layout) => {
  const { root, readme, alias, storage, bindings, relocated } = await createNestedCheckout(layout);
  for (const workspace of bindings) {
    await fs.writeFile(readme, "draft\n");
    const execute = fileTools(workspace);
    await execute("edit", { path: readme, edits: [{ oldText: "draft", newText: "ready" }] });
    await expect(fs.readFile(readme, "utf8")).resolves.toBe("ready\n");
    const description = path.join(workspace === root ? alias : storage, "description");
    await expectMutationsDenied(execute, description, /Git metadata/);
    if (relocated) {
      await expectMutationsDenied(execute, path.join(relocated, "description"), /Git metadata/);
    }
  }
});

it.each(["separate directory", "directory symlink", "gitfile symlink"])(
  "keeps Git metadata read-only through a %s while ordinary workspace names stay writable",
  async (layout) => {
    const root = tempDirs.make("openclaw-workspace-metadata-");
    const metadata = path.join(root, "storage");
    const execute = fileTools(root);
    if (layout === "separate directory") {
      await git(root, "init", "--template=", `--separate-git-dir=${metadata}`, root);
    } else {
      await git(root, "init", "--template=", "--bare", metadata);
      const marker = path.join(root, ".git");
      if (layout === "directory symlink") {
        await fs.symlink(metadata, marker, "dir");
      } else {
        const pointer = path.join(root, "checkout");
        await fs.writeFile(pointer, "gitdir: storage\n");
        await fs.symlink(pointer, marker, "file");
        await expect(execute("write", { path: pointer, content: "denied\n" })).rejects.toThrow(
          /Git metadata/,
        );
        await expect(fs.readFile(pointer, "utf8")).resolves.toBe("gitdir: storage\n");
      }
    }
    const target = path.join(metadata, "description");
    await fs.writeFile(target, "created\n");
    await expectMutationsDenied(execute, target, /Git metadata/);
    const pending = path.join(metadata, "pending");
    await expect(
      execute("write", { path: path.join(pending, "note"), content: "denied\n" }),
    ).rejects.toThrow(/Git metadata/);
    await expect(fs.stat(pending)).rejects.toMatchObject({ code: "ENOENT" });
    for (const name of ["HEAD", "config", "objects"]) {
      const file = path.join(root, name);
      await execute("write", { path: file, content: "created\n" });
      await expect(fs.readFile(file, "utf8")).resolves.toBe("created\n");
    }
  },
);

it("refuses forged registrations, foreign worktrees, Git metadata, and linked-worktree escapes", async () => {
  const fixture = await fs.realpath(tempDirs.make("openclaw-linked-worktree-denials-"));
  const root = await repository(fixture, "repo");
  const linked = path.join(fixture, "linked");
  await git(root, "worktree", "add", "--quiet", "--detach", linked);
  const forged = path.join(fixture, "forged");
  await fs.mkdir(forged);
  await fs.copyFile(path.join(linked, ".git"), path.join(forged, ".git"));
  const foreign = await repository(fixture, "foreign");
  const foreignLinked = path.join(fixture, "foreign-linked");
  await git(foreign, "worktree", "add", "--quiet", "--detach", foreignLinked);
  const outside = path.join(fixture, "outside");
  await fs.mkdir(outside);
  await fs.symlink(outside, path.join(linked, "escape"), "dir");
  await fs.symlink(path.join(root, ".git"), path.join(linked, "metadata"), "dir");
  const execute = fileTools(root);

  for (const target of [
    path.join(forged, "note.txt"),
    path.join(foreignLinked, "note.txt"),
    path.join(linked, ".git"),
    path.join(root, ".git", "config"),
    path.join(linked, "escape", "note.txt"),
    path.join(linked, "metadata", "config"),
  ]) {
    if (!target.endsWith(".git") && !target.endsWith("config")) {
      await fs.writeFile(target, "created\n");
    }
    await expectMutationsDenied(execute, target, /escapes .*root|Git metadata/);
  }
});
