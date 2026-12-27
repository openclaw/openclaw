import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { beforeEach, expect, it } from "vitest";
import { closeOpenClawStateDatabaseAsync } from "../../state/openclaw-state-db.js";
import {
  getSessionWorkspaceFile,
  setSessionWorkspaceFile,
} from "../server-methods/workspace-files.js";
import {
  withLocalWorkspaceProjection,
  withSettledLocalWorkspacePath,
} from "./local-workspace-projection.js";
import {
  expectText,
  useLocalWorkspaceProjectionFixture,
  writeText,
} from "./local-workspace-projection.test-support.js";
import { readLocalWorkspacePath } from "./local-workspace-read.js";
import type { LocalWorkspaceOwner } from "./local-workspace-types.js";
import { parseWorkerWorkspaceManifest } from "./workspace-manifest.js";

let canonical: string;
let owner: LocalWorkspaceOwner;
const { setup, prepare, synchronize, settleProjection, readProjection } =
  useLocalWorkspaceProjectionFixture("conflict");
beforeEach(async () => {
  ({ canonical, owner } = await setup());
});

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
