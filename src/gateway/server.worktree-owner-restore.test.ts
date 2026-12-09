import fs from "node:fs/promises";
import { expect, it } from "vitest";
import { git } from "../agents/worktrees/git-fixture.test-support.js";
import { deleteRegistryWorktree } from "../agents/worktrees/registry.js";
import { withMatrixGateway } from "./server.invite-scope-matrix.test-support.js";

const memberScopes = ["operator.read", "operator.sessions.write"] as const;

it("lets the session owner restore its removed worktree and refuses other members", async ({
  signal,
}) => {
  await withMatrixGateway(signal, true, async ({ admin, connect }) => {
    const owner = (await connect("creator", [...memberScopes])).client;
    // A member whose role may write other people's sessions is still not this session's owner.
    const other = (await connect("team-write", [...memberScopes])).client;
    const created = await owner.request<{ key: string; worktree: { id: string; path: string } }>(
      "sessions.create",
      { worktree: true, worktreeSource: "empty" },
    );
    const { id, path } = created.worktree;
    const removeByCleanup = async () => {
      expect(await admin.request("worktrees.remove", { id })).toMatchObject({ removed: true });
      await expect(fs.access(path)).rejects.toMatchObject({ code: "ENOENT" });
    };

    await removeByCleanup();
    await expect(other.request("worktrees.restore", { id })).rejects.toThrow(
      "Ask an administrator to restore this workspace, or start a new conversation.",
    );
    await expect(fs.access(path)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await owner.request("worktrees.restore", { id })).toMatchObject({ id, path });
    await fs.access(path);

    await removeByCleanup();
    expect(await admin.request("worktrees.restore", { id })).toMatchObject({ id, path });
    await fs.access(path);

    // Missing registry row: the owner can still restore a fresh checkout via sessionKey,
    // while another member is refused with the same next-step guidance.
    const repo = await git(path, "rev-parse", "--path-format=absolute", "--git-common-dir");
    await git(repo, "worktree", "remove", "--", path);
    // Earlier ordinary restores may retain their prior snapshot. Simulate a checkout
    // without a recovery point by removing the fixture's own ref, not user state.
    const saved = await git(
      repo,
      "for-each-ref",
      "--format=%(refname)",
      "refs/openclaw/snapshots/" + id,
      "refs/openclaw/snapshots/*/" + id,
    );
    for (const ref of saved.split("\n").filter(Boolean)) {
      await git(repo, "update-ref", "-d", ref);
    }
    await deleteRegistryWorktree(process.env, id);
    await expect(
      other.request("worktrees.restore", { id, sessionKey: created.key }),
    ).rejects.toThrow(
      "Ask an administrator to restore this workspace, or start a new conversation.",
    );
    await expect(fs.access(path)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await owner.request("worktrees.restore", { id, sessionKey: created.key })).toMatchObject(
      {
        id,
        path,
      },
    );
    await fs.access(path);

    await removeByCleanup();
    await admin.request("sessions.delete", { key: created.key });
    for (const caller of [other, owner]) {
      await expect(caller.request("worktrees.restore", { id })).rejects.toThrow(
        "Ask an administrator to restore this workspace, or start a new conversation.",
      );
    }
    await expect(other.request("worktrees.restore", { id: "unknown-worktree" })).rejects.toThrow();
    await expect(fs.access(path)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await admin.request("worktrees.restore", { id })).toMatchObject({ id, path });
    await fs.access(path);
  });
});
