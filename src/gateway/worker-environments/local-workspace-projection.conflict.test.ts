import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { requireGit } from "../../agents/worktrees/git.js";
import { deleteRegistryWorktree, insertRegistryWorktree } from "../../agents/worktrees/registry.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import { gitNullConfigPath } from "../../infra/git-exec.js";
import { closeOpenClawAgentDatabasesAsync } from "../../state/openclaw-agent-db.js";
import {
  closeOpenClawStateDatabaseAsync,
  closeOpenClawStateDatabaseByPathAsync,
  openOpenClawStateDatabase,
} from "../../state/openclaw-state-db.js";
import { resolveOpenClawStateSqlitePath } from "../../state/openclaw-state-db.paths.js";
import {
  getSessionWorkspaceFile,
  setSessionWorkspaceFile,
} from "../server-methods/workspace-files.js";
import {
  withLocalWorkspaceProjection,
  withSettledLocalWorkspacePath,
} from "./local-workspace-projection.js";
import { readLocalWorkspacePath } from "./local-workspace-read.js";
import { withLocalWorkspaceStore } from "./local-workspace-store.js";
import { readLocalWorkspaceProjection } from "./local-workspace-store.test-support.js";
import type { LocalWorkspaceOwner } from "./local-workspace-types.js";
import { parseWorkerWorkspaceManifest } from "./workspace-manifest.js";

let root: string;
let stateRoot: string;
let repo: string;
let canonical: string;
let owner: LocalWorkspaceOwner;
const git = (cwd: string, ...args: string[]) => requireGit(cwd, args);
const readText = (directory: string, ...parts: string[]) =>
  fs.readFile(path.join(directory, ...parts), "utf8");
const prepare = () => withLocalWorkspaceProjection(owner, (state) => state.prepare());
const synchronize = () =>
  withLocalWorkspaceProjection(owner, (state) => state.synchronize("canonical"));
const settleProjection = () => withLocalWorkspaceProjection(owner, (state) => state.settle());
const readProjection = () => readLocalWorkspaceProjection(owner.worktree.id);
const writeText = (directory: string, relative: string, data: string) =>
  fs.writeFile(path.join(directory, relative), data);
async function expectText(directory: string, relative: string, expected: string) {
  expect(await readText(directory, relative)).toBe(expected);
}
async function review(filePath: string, fileRoot = canonical) {
  const backing = await readLocalWorkspacePath({ cwd: canonical, worktreeId: owner.worktree.id });
  const result = await getSessionWorkspaceFile({
    root: canonical,
    fileRoot,
    readRoot: backing.root,
    readFileConflict: backing.readFileConflict,
    files: [],
    path: filePath,
    assertCurrent: backing.assertCurrent,
  });
  const expectedHash = result.file?.hash;
  if (!expectedHash) {
    throw new Error("Missing Files version");
  }
  return (content: string) =>
    withSettledLocalWorkspacePath({ cwd: canonical, allowFileConflict: true }, (custody) =>
      setSessionWorkspaceFile({
        root: canonical,
        fileRoot,
        path: filePath,
        content,
        expectedHash,
        assertCurrent: custody?.assertCurrent,
        custody,
      }),
    );
}

async function conflict(projection: string, ...paths: string[]) {
  for (const file of paths) {
    await writeText(projection, file, "guest draft\n");
    await writeText(canonical, file, "administrator draft\n");
  }
  await expect(synchronize()).rejects.toThrow("conflict");
  expect((await readProjection())?.pending_ref).toBeTruthy();
}

const suiteDirs = useAutoCleanupTempDirTracker((cleanup) =>
  afterAll(async () => {
    await closeOpenClawAgentDatabasesAsync();
    await closeOpenClawStateDatabaseAsync();
    cleanup();
  }),
);
beforeAll(() => {
  stateRoot = suiteDirs.make("openclaw-local-projection-conflict-state-");
  openOpenClawStateDatabase({ env: { ...process.env, OPENCLAW_STATE_DIR: stateRoot } });
});

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-local-projection-conflict-"));
  vi.stubEnv("OPENCLAW_STATE_DIR", stateRoot);
  vi.stubEnv("GIT_CONFIG_GLOBAL", gitNullConfigPath());
  vi.stubEnv("GIT_CONFIG_SYSTEM", gitNullConfigPath());
  setRuntimeConfigSnapshot({});
  repo = path.join(root, "source");
  canonical = path.join(root, "canonical");
  await fs.mkdir(repo);
  await git(repo, "init", "--quiet", "-b", "main");
  await git(repo, "config", "user.name", "Test");
  await git(repo, "config", "user.email", "test@example.invalid");
  await writeText(repo, "source.txt", "original\n");
  await writeText(repo, "other.txt", "original other\n");
  await fs.mkdir(path.join(repo, "sub"));
  await writeText(repo, "sub/handover.md", "initial handover\n");
  await writeText(repo, ".gitignore", ".env.local\n");
  await git(repo, "add", ".");
  await git(repo, "commit", "--quiet", "-m", "base");
  await git(repo, "worktree", "add", "--quiet", "-b", "openclaw/guest", canonical);
  await writeText(canonical, ".env.local", "host-only-secret\n");
  const sessionKey = `agent:main:dashboard:guest-${randomUUID()}`;
  owner = {
    agentId: "main",
    sessionKey,
    sessionId: randomUUID(),
    lifecycleRevision: null,
    assertCurrent: () => {},
    worktree: {
      id: randomUUID(),
      name: "guest",
      repoFingerprint: "test",
      repoRoot: repo,
      path: canonical,
      branch: "openclaw/guest",
      baseRef: "main",
      ownerKind: "session",
      ownerId: sessionKey,
      createdAt: 0,
      lastActiveAt: 0,
    },
  };
  await insertRegistryWorktree(process.env, owner.worktree);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await withLocalWorkspaceStore({ worktreeId: owner.worktree.id }, async (store) => {
    let row = store.get();
    if (row) {
      if (row.pending_ref || row.journal_json) {
        row = await store.update(row, { pending_ref: null, journal_json: null });
      }
      await store.delete(row);
      await fs.rm(path.dirname(row.projection_path), { recursive: true, force: true });
    }
  });
  await deleteRegistryWorktree(process.env, owner.worktree.id);
  if (process.env.OPENCLAW_STATE_DIR !== stateRoot) {
    await closeOpenClawStateDatabaseByPathAsync(resolveOpenClawStateSqlitePath());
  }
  clearRuntimeConfigSnapshot();
  vi.unstubAllEnvs();
  await fs.rm(root, { recursive: true, force: true });
});

it.each(["relative", "absolute", "nested"])(
  "settles a %s Files edit against the full accepted baseline",
  async (kind) => {
    const projection = await prepare();
    const file = kind === "nested" ? "sub/handover.md" : "source.txt";
    await conflict(projection, file);
    const save = await review(
      kind === "absolute" ? path.join(canonical, file) : file,
      kind === "nested" ? path.join(canonical, "sub") : canonical,
    );
    const merged = "administrator draft\n---\nguest draft\n";
    await expect(save(merged)).resolves.toMatchObject({
      status: "updated",
      file: { workspacePath: file },
    });
    await expectText(canonical, file, merged);
    await expectText(projection, file, merged);
    expect((await readProjection())?.pending_ref).toBeNull();
    // Read the committed tree before prepare can rescan and conceal stale guest bytes.
    const baseline = await withLocalWorkspaceProjection(owner, (state) => state.baselineDocument());
    const manifest = parseWorkerWorkspaceManifest(baseline.rawManifest, baseline.manifestRef);
    expect(manifest.entries.find((entry) => entry.path === file)).toMatchObject({
      sha256: createHash("sha256").update(merged).digest("hex"),
    });
    expect(manifest.entries.some((entry) => entry.path === "other.txt")).toBe(true);
    await expect(fs.stat(path.join(projection, ".env.local"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    await prepare();
    await expectText(projection, file, merged);
  },
);

it("keeps a partial merge across restart and requires review of later guest edits", async () => {
  const projection = await prepare();
  await conflict(projection, "source.txt", "other.txt");
  const pending = (await readProjection())?.pending_ref;
  const first = await review("source.txt");
  await writeText(canonical, "other.txt", "original other\n");
  await expect(first("merged source\n")).resolves.toMatchObject({ status: "updated" });
  await expectText(projection, "source.txt", "merged source\n");
  await expectText(canonical, "other.txt", "original other\n");
  await expectText(projection, "other.txt", "guest draft\n");
  await expect(review("source.txt")).rejects.toThrow("Missing Files version");
  await expect(review("sub/handover.md")).rejects.toThrow("Missing Files version");
  await closeOpenClawStateDatabaseAsync();
  await expect(settleProjection()).rejects.toThrow("conflict");
  expect((await readProjection())?.pending_ref).toBe(pending);
  await expectText(canonical, "other.txt", "original other\n");
  await writeText(projection, "source.txt", "newer guest\n");
  const second = await review("other.txt");
  await expect(second("merged other\n")).resolves.toMatchObject({ status: "updated" });
  await expect(settleProjection()).rejects.toThrow("conflict");
  await expectText(projection, "source.txt", "newer guest\n");
  await expectText(canonical, "source.txt", "merged source\n");
  const refreshed = await review("source.txt");
  await expect(refreshed("merged newer guest\n")).resolves.toMatchObject({ status: "updated" });
  expect((await readProjection())?.pending_ref).toBeNull();
  await prepare();
  await expectText(projection, "source.txt", "merged newer guest\n");
  await expectText(projection, "other.txt", "merged other\n");
});

it("keeps an interrupted save pending even when the selected text equals the old base", async () => {
  const projection = await prepare();
  await conflict(projection, "source.txt");
  await withLocalWorkspaceProjection(owner, async (state) => {
    const pending = await state.pendingFileConflict();
    if (!pending) {
      throw new Error("Missing Files conflict");
    }
    await pending.reserve(
      "source.txt",
      createHash("sha256").update("original\n").digest("hex"),
      0o644,
    );
  });
  await writeText(canonical, "source.txt", "original\n");
  await expect(settleProjection()).rejects.toThrow("conflict");
  await expectText(canonical, "source.txt", "original\n");
  await expectText(projection, "source.txt", "guest draft\n");
  const save = await review("source.txt");
  await expect(save("original\n")).resolves.toMatchObject({ status: "updated" });
  await expectText(projection, "source.txt", "original\n");
});

it("keeps a restored neighbor through a partial save until its deletion is resolved", async () => {
  const projection = await prepare();
  await fs.unlink(path.join(projection, "other.txt"));
  await writeText(canonical, "other.txt", "administrator draft\n");
  await conflict(projection, "source.txt");
  const pending = (await readProjection())?.pending_ref;
  const save = await review("source.txt");
  await writeText(canonical, "other.txt", "original other\n");
  await expect(save("merged\n")).resolves.toMatchObject({ status: "updated" });
  await expectText(canonical, "other.txt", "original other\n");
  await closeOpenClawStateDatabaseAsync();
  await expect(settleProjection()).rejects.toThrow("conflict");
  expect((await readProjection())?.pending_ref).toBe(pending);
  await expectText(canonical, "other.txt", "original other\n");
  await writeText(projection, "other.txt", "new guest file\n");
  await expect(review("other.txt")).rejects.toThrow("Missing Files version");
  await fs.unlink(path.join(projection, "other.txt"));
  await fs.unlink(path.join(canonical, "other.txt"));
  const ordinary = await review("sub/handover.md");
  await expect(ordinary("next\n")).resolves.toMatchObject({ status: "updated" });
  expect((await readProjection())?.pending_ref).toBeNull();
  await expectText(canonical, "sub/handover.md", "next\n");
  await expectText(projection, "source.txt", "merged\n");
});

it("offers no text merge when the administrator copy is not UTF-8", async () => {
  const projection = await prepare();
  const bytes = Buffer.from([0xff, 0xfe]);
  await fs.writeFile(path.join(canonical, "source.txt"), bytes);
  await writeText(projection, "source.txt", "guest draft\n");
  await expect(synchronize()).rejects.toThrow("conflict");
  await expect(review("source.txt")).rejects.toThrow("Missing Files version");
  expect(await fs.readFile(path.join(canonical, "source.txt"))).toEqual(bytes);
  await expectText(projection, "source.txt", "guest draft\n");
});

it.each(["unchanged", "restored", "matched", "deletion pending"])(
  "uses the first preview after reopening a 2026.12.12 pending scan (host %s)",
  async (host) => {
    const projection = await prepare();
    if (host === "deletion pending") {
      await fs.unlink(path.join(projection, "other.txt"));
      await writeText(canonical, "other.txt", "administrator draft\n");
    }
    await conflict(projection, "source.txt");
    const retained = await readProjection();
    if (!retained?.checkpoint_json) {
      throw new Error("Missing scan");
    }
    // The first failed settlement preserves the same scan as the tagged writer.
    const scan: unknown = JSON.parse(retained.checkpoint_json);
    expect(scan).toMatchObject({ version: 1, kind: "scan" });
    expect(scan).not.toHaveProperty("fileResolutions");
    if (host === "matched" || host === "deletion pending") {
      await writeText(canonical, "source.txt", "guest draft\n");
    }
    await closeOpenClawStateDatabaseAsync();
    if (host === "deletion pending") {
      await expect(review("sub/handover.md")).rejects.toThrow("Missing Files version");
      await expectText(canonical, "other.txt", "administrator draft\n");
      expect((await readProjection())?.pending_ref).toBe(retained.pending_ref);
      return;
    }
    const file = host === "matched" ? "sub/handover.md" : "source.txt";
    const first = await review(file);
    expect((await readProjection())?.checkpoint_json).toBe(retained.checkpoint_json);
    if (host === "restored") {
      await writeText(canonical, "source.txt", "original\n");
      await expect(first("merged\n")).resolves.toMatchObject({ status: "conflict" });
      await expectText(canonical, "source.txt", "original\n");
      await expectText(projection, "source.txt", "guest draft\n");
      expect((await readProjection())?.pending_ref).toBe(retained.pending_ref);
      return;
    }
    await expect(first("merged\n")).resolves.toMatchObject({ status: "updated" });
    expect((await readProjection())?.pending_ref).toBeNull();
    await prepare();
    await expectText(canonical, file, "merged\n");
    await expectText(projection, file, "merged\n");
  },
);

it.each(["directory", "symlink", "mode", "deletion"])(
  "preserves a guest %s change after preview",
  async (change) => {
    const projection = await prepare();
    await conflict(projection, "source.txt");
    const save = await review("source.txt");
    const file = path.join(projection, "source.txt");
    if (change === "deletion") {
      await writeText(canonical, "source.txt", "guest draft\n");
    }
    if (change === "mode") {
      await fs.chmod(file, 0o755);
    } else {
      await fs.unlink(file);
      if (change === "directory") {
        await fs.mkdir(file);
        await writeText(file, "child", "unreviewed\n");
      } else if (change === "symlink") {
        await fs.symlink("other.txt", file);
      }
    }
    await expect(save("merged\n")).resolves.toMatchObject({ status: "unsafe" });
    await expectText(
      canonical,
      "source.txt",
      change === "deletion" ? "guest draft\n" : "administrator draft\n",
    );
    if (change === "directory") {
      await expectText(file, "child", "unreviewed\n");
    } else if (change === "deletion") {
      await expect(fs.lstat(file)).rejects.toMatchObject({ code: "ENOENT" });
    } else if (change === "symlink") {
      expect(await fs.readlink(file)).toBe("other.txt");
    } else {
      expect((await fs.stat(file)).mode & 0o777).toBe(0o755);
    }
    expect((await readProjection())?.pending_ref).toBeTruthy();
  },
);
