import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { Value } from "typebox/value";
import { expect, it, vi } from "vitest";
import { WorktreeRecordSchema } from "../../packages/gateway-protocol/src/schema/worktrees.js";
import { git, initializeGitFixture } from "../../src/agents/worktrees/git-fixture.test-support.js";
import { requireGit } from "../../src/agents/worktrees/git.js";
import { resolveRepository } from "../../src/agents/worktrees/repository-paths.js";
import { ManagedWorktreeService } from "../../src/agents/worktrees/service.js";
import { readExactRestoreReceipt } from "../../src/agents/worktrees/snapshot-restore-exact.js";
import {
  admitWritableWorktreeSourcePaths,
  WorktreeSourceCaptureRequiredError,
} from "../../src/agents/worktrees/source-access.js";
import {
  registerAuthorizedHostWorktreeSource,
  withManagedWorktreeSource,
  withSessionWorktreeSource,
} from "../../src/agents/worktrees/source-owner.js";
import { readWorktreeSourceMigration } from "../../src/agents/worktrees/source-store.js";
import * as sourceStore from "../../src/agents/worktrees/source-store.js";
import type { ManagedWorktreeRecord } from "../../src/agents/worktrees/types.js";
import { setRuntimeConfigSnapshot } from "../../src/config/runtime-snapshot.js";
import type { OpenClawConfig } from "../../src/config/types.openclaw.js";
import {
  prepareSessionWorktree,
  prepareSessionWorktreeCreation,
} from "../../src/gateway/session-worktree-preparation.js";
import { prepareProjectRegistration } from "../../src/projects/project-registration.js";
import { openOpenClawStateDatabase } from "../../src/state/openclaw-state-db.js";
import { resolveOpenClawStateSqlitePath } from "../../src/state/openclaw-state-db.paths.js";
import { getOpenClawStatePredecessorSchema } from "../../src/state/openclaw-state-schema-runtime.js";
import { withStateMigrationBackupForTest } from "../../src/state/openclaw-state-schema.test-support.js";
import { withOpenClawTestState } from "../../src/test-utils/openclaw-test-state.js";

const exec = promisify(execFile);
const image = process.env.OPENCLAW_SANDBOX_IMAGE ?? "openclaw-sandbox:trixie-slim";
const enabled = process.env.OPENCLAW_WORKTREE_SOURCE_E2E === "1";
const stableCli = process.env.OPENCLAW_WORKTREE_SOURCE_STABLE_CLI;
const sandboxUser = `${process.getuid?.() ?? 1000}:${process.getgid?.() ?? 1000}`;

function config(workspace: string): OpenClawConfig {
  return {
    agents: {
      defaults: {
        workspace,
        sandbox: {
          mode: "all",
          scope: "session",
          workspaceAccess: "rw",
          docker: { image, network: "none", user: sandboxUser },
        },
      },
    },
    worktreeAcceleration: false,
  };
}

it.runIf(enabled)(
  "refuses guest Git redirection through the real deferred worktree entry point",
  () =>
    withOpenClawTestState({ label: "worktree-source-isolation" }, async (state) => {
      const secret = `unmounted-${randomUUID()}`;
      const privateRepo = await initializeGitFixture(state.root, "private", "secret.txt", secret);
      const workspace = await initializeGitFixture(state.root, "public", "public.txt", "public\n");
      const cfg = config(workspace);
      await state.writeConfig(cfg);
      setRuntimeConfigSnapshot(cfg);
      const key = "agent:main:source-isolation";
      const target = {
        agentId: "main",
        key,
        storePath: path.join(state.sessionsDir(), "sessions.sqlite"),
        sandboxRequired: true,
      };
      const accepted = await prepareSessionWorktreeCreation({
        cfg,
        target,
        workspace,
        projectRequester: { kind: "internal" },
        name: "isolated",
        baseRef: "main",
        deferWorktree: true,
        titleSource: "fixture",
        useRequestedTitleSelection: false,
        runSetupScript: false,
        commitGuard() {},
        onTitleError(error) {
          throw error;
        },
        onTitleStateChanged() {},
      });
      assert(accepted.ok, JSON.stringify(accepted));
      assert(accepted.value.pendingWorktree);
      await exec("docker", [
        "run",
        "--rm",
        "--network=none",
        "--read-only",
        "--cap-drop=ALL",
        "--security-opt=no-new-privileges",
        `--user=${sandboxUser}`,
        "--mount",
        `type=bind,src=${workspace},dst=/workspace`,
        image,
        "sh",
        "-ec",
        'test ! -e "$1"; rm -rf /workspace/.git/objects; ln -s "$1/.git/objects" /workspace/.git/objects; rm /workspace/.git/refs/heads/main; ln -s "$1/.git/refs/heads/main" /workspace/.git/refs/heads/main',
        "capture-fixture",
        privateRepo,
      ]);
      const prepared = await prepareSessionWorktree({
        cfg,
        target,
        workspace,
        name: accepted.value.pendingWorktree.name,
        baseRef: accepted.value.pendingWorktree.baseRef,
        checkoutCommit: accepted.value.pendingWorktree.baseCommit,
        acceptedSource: accepted.value.pendingWorktree.source,
        runSetupScript: false,
      });
      if (prepared.ok) {
        await prepared.value.rollback?.();
      }
      expect(JSON.stringify(prepared)).not.toContain(secret);
      expect(prepared.ok).toBe(false);
      expect(await fs.readFile(path.join(privateRepo, "secret.txt"), "utf8")).toBe(secret);
    }),
  300_000,
);

it.runIf(enabled).each(["directory", "linked", "separate", "separate-owner"])(
  "preserves a selected nested %s checkout inside the admitted workspace",
  (kind) =>
    withOpenClawTestState({ label: "worktree-source-nested" }, async (state) => {
      const boundary = state.path("workspace");
      await fs.mkdir(boundary);
      const workspace = await initializeGitFixture(boundary, "repo", "README.md", "root\n");
      await fs.mkdir(path.join(workspace, "nested"));
      await fs.writeFile(path.join(workspace, "nested", "file.txt"), "nested\n");
      await git(workspace, "add", "nested/file.txt");
      await git(workspace, "commit", "-m", "nested fixture");
      const checkout = kind === "linked" ? path.join(boundary, "linked") : workspace;
      if (kind === "linked") {
        await git(workspace, "worktree", "add", "--detach", checkout, "HEAD");
      }
      const cfg = config(boundary);
      const agentId = kind === "separate-owner" ? "source-owner" : "main";
      if (kind === "separate" || kind === "separate-owner") {
        const metadata = state.path("separate-git");
        await git(workspace, "init", `--separate-git-dir=${metadata}`);
        const docker = {
          binds: [`${metadata}:${metadata}:ro`],
          dangerouslyAllowExternalBindSources: true,
        };
        if (kind === "separate-owner") {
          const otherWorkspace = state.path("default-workspace");
          await fs.mkdir(otherWorkspace);
          cfg.agents!.defaults!.workspace = otherWorkspace;
          cfg.agents!.list = [
            { id: "main", default: true, workspace: otherWorkspace },
            { id: agentId, workspace: boundary, sandbox: { docker } },
          ];
        } else {
          Object.assign(cfg.agents!.defaults!.sandbox!.docker!, docker);
        }
      }
      await state.writeConfig(cfg);
      setRuntimeConfigSnapshot(cfg);
      const key = `agent:${agentId}:source-nested`;
      const prepared = await prepareSessionWorktree({
        cfg,
        target: {
          agentId,
          key,
          storePath: path.join(state.sessionsDir(), "sessions.sqlite"),
          sandboxRequired: true,
        },
        workspace: path.join(checkout, "nested"),
        name: "nested",
        baseRef: "main",
        runSetupScript: false,
      });
      assert(prepared.ok, JSON.stringify(prepared));
      expect(await fs.readFile(path.join(prepared.value.spawnedCwd!, "file.txt"), "utf8")).toBe(
        "nested\n",
      );
      expect(prepared.value.spawnedCwd).toBe(path.join(prepared.value.sessionRoot!, "nested"));
      const service = new ManagedWorktreeService({ env: state.env, getConfig: () => cfg });
      expect((await service.listRepositoryBranches(checkout)).branches).toEqual(
        expect.arrayContaining([expect.objectContaining({ name: "main" })]),
      );
      if (kind === "linked") {
        await git(checkout, "branch", "new-after-capture", "HEAD");
        const deferred = await prepareSessionWorktreeCreation({
          cfg,
          target: {
            agentId: "main",
            key: "agent:main:raw-deferred-source",
            storePath: path.join(state.sessionsDir(), "sessions.sqlite"),
            sandboxRequired: true,
          },
          workspace: checkout,
          baseRef: "new-after-capture",
          projectRequester: { kind: "internal" },
          deferWorktree: true,
          titleSource: "Raw source",
          useRequestedTitleSelection: false,
          runSetupScript: false,
          commitGuard() {},
          onTitleError() {},
          onTitleStateChanged() {},
        });
        assert(deferred.ok, JSON.stringify(deferred));
        expect(deferred.value.pendingWorktree?.baseCommit).toBeUndefined();
        const selected = await service.create({
          repoRoot: checkout,
          name: "new-after-capture",
          baseRef: "new-after-capture",
          ownerKind: "session",
          ownerId: "agent:main:raw-deferred-source",
          runSetupScript: false,
        });
        expect(await git(selected.path, "rev-parse", "HEAD")).toBe(
          await git(checkout, "rev-parse", "new-after-capture"),
        );
      }
      await prepared.value.rollback?.();
    }),
  300_000,
);

it.runIf(enabled).each(stableCli ? ["catalog", "installed-release"] : ["catalog"])(
  "migrates a v42 manual checkout from %s and preserves staged, unstaged, and untracked work",
  (fixture) =>
    withOpenClawTestState({ label: "worktree-source-upgrade" }, async (state) => {
      const repoRoot = await initializeGitFixture(state.root, "repo", "file.txt", "base\n");
      const remote = state.path("approved.git");
      await git(state.root, "clone", "--bare", repoRoot, remote);
      await git(repoRoot, "remote", "add", "origin", remote);
      const repository = await resolveRepository(repoRoot);
      const cfg = config(repoRoot);
      const pathname = resolveOpenClawStateSqlitePath(state.env);
      const stableEnv = { ...state.env, VITEST: undefined, NODE_ENV: undefined };
      let checkout = state.statePath("worktrees", repository.fingerprint, "legacy");
      let releaseRecord: ManagedWorktreeRecord | undefined;
      if (fixture === "installed-release") {
        assert(stableCli);
        await state.writeConfig(cfg);
        const result = await exec(
          "node",
          [
            stableCli,
            "worktrees",
            "create",
            repoRoot,
            "--name",
            "legacy",
            "--base-ref",
            "main",
            "--json",
          ],
          { env: stableEnv, maxBuffer: 8 * 1024 * 1024 },
        );
        assert(result.stdout.trim(), `Stable CLI returned no worktree: ${result.stderr}`);
        const parsed: unknown = JSON.parse(result.stdout);
        assert(Value.Check(WorktreeRecordSchema, parsed));
        assert(parsed.ownerKind === "manual" && parsed.removedAt === undefined);
        releaseRecord = {
          id: parsed.id,
          name: parsed.name,
          repoRoot: parsed.repoRoot,
          repoFingerprint: parsed.repoFingerprint,
          path: parsed.path,
          branch: parsed.branch,
          baseRef: parsed.baseRef,
          ownerKind: "manual",
          createdAt: parsed.createdAt,
          lastActiveAt: parsed.lastActiveAt,
        };
        checkout = parsed.path;
        using db = new DatabaseSync(pathname, { readOnly: true });
        expect(db.prepare("PRAGMA user_version").get()).toEqual({ user_version: 42 });
      } else {
        await fs.mkdir(path.dirname(checkout), { recursive: true });
        await git(repoRoot, "worktree", "add", "-b", "openclaw/legacy", checkout, "HEAD");
      }
      const initialHead = await git(repoRoot, "rev-parse", "HEAD");
      await git(remote, "update-ref", "refs/heads/openclaw/legacy", initialHead);
      await git(repoRoot, "update-ref", "refs/remotes/origin/openclaw/legacy", initialHead);
      await git(repoRoot, "config", "branch.openclaw/legacy.remote", "origin");
      await git(repoRoot, "config", "branch.openclaw/legacy.merge", "refs/heads/openclaw/legacy");
      await git(repoRoot, "config", "branch.main.rebase", "true");
      await fs.writeFile(path.join(checkout, "file.txt"), "staged\n");
      await git(checkout, "add", "file.txt");
      await fs.writeFile(path.join(checkout, "file.txt"), "unstaged\n");
      await fs.writeFile(path.join(checkout, "untracked.txt"), "keep\n");
      await fs.mkdir(path.join(repoRoot, ".git", "info"), { recursive: true });
      await fs.writeFile(path.join(repoRoot, ".git", "info", "exclude"), "private.env\n");
      const localExcludePath = path.join(repoRoot, ".git", "info", "legacy-exclude");
      await fs.writeFile(localExcludePath, "local.env\n");
      await git(repoRoot, "config", "core.excludesFile", localExcludePath);
      await fs.writeFile(path.join(checkout, "private.env"), "keep ignored\n");
      await fs.writeFile(path.join(checkout, "local.env"), "keep local ignored\n");
      const originalGit = await fs.readFile(path.join(checkout, ".git"));
      const indexPath = path.resolve(
        checkout,
        await git(checkout, "rev-parse", "--git-path", "index"),
      );
      const originalIndex = await fs.readFile(indexPath);
      const rollbackEnv = {
        ...stableEnv,
        OPENCLAW_STATE_DIR: state.path("rollback"),
        OPENCLAW_CONFIG_PATH: state.path("rollback", "openclaw.json"),
      };
      const record: ManagedWorktreeRecord = releaseRecord ?? {
        id: randomUUID(),
        name: "legacy",
        repoRoot,
        repoFingerprint: repository.fingerprint,
        path: checkout,
        branch: "openclaw/legacy",
        baseRef: "main",
        ownerKind: "manual",
        createdAt: 1,
        lastActiveAt: 2,
      };
      const sibling: ManagedWorktreeRecord = {
        ...record,
        id: randomUUID(),
        name: "legacy-sibling",
        path: state.statePath("worktrees", repository.fingerprint, "legacy-sibling"),
        branch: "openclaw/legacy-sibling",
      };
      const missing: ManagedWorktreeRecord = {
        ...sibling,
        id: randomUUID(),
        name: "legacy-missing",
        path: state.statePath("worktrees", repository.fingerprint, "legacy-missing"),
        branch: "openclaw/legacy-missing",
        removedAt: 3,
      };
      await git(repoRoot, "branch", missing.branch, "HEAD");
      await git(repoRoot, "worktree", "add", "-b", sibling.branch, sibling.path, "HEAD");
      const siblingExcludePath = path.join(repoRoot, ".git", "info", "sibling-exclude");
      await fs.writeFile(siblingExcludePath, "sibling.env\n");
      await git(repoRoot, "config", "extensions.worktreeConfig", "true");
      await git(sibling.path, "config", "--worktree", "core.excludesFile", siblingExcludePath);
      const snapshot = await git(repoRoot, "rev-parse", "HEAD");
      const inode = await fs.lstat(checkout, { bigint: true });
      const manifest = JSON.stringify({
        version: 1,
        binding: createHash("sha256")
          .update(
            JSON.stringify([
              record.id,
              record.createdAt,
              record.ownerKind,
              record.ownerId,
              record.repoRoot,
              record.path,
              record.branch,
            ]),
          )
          .digest("hex"),
        snapshot,
        nonce: randomUUID(),
        sourceIdentity: { device: inode.dev.toString(), inode: inode.ino.toString() },
      });
      const blob = await requireGit(repoRoot, ["hash-object", "-w", "--stdin"], {
        input: manifest,
      });
      const tree = await requireGit(repoRoot, ["mktree", "-z"], {
        input: `100644 blob ${blob}\tmanifest.json\0`,
      });
      const receiptCommit = await git(
        repoRoot,
        "commit-tree",
        tree,
        "-p",
        snapshot,
        "-m",
        "restore receipt fixture",
      );
      await git(
        repoRoot,
        "update-ref",
        `refs/openclaw/restores/exact-v1/${record.id}`,
        receiptCommit,
      );
      await fs.mkdir(path.dirname(pathname), { recursive: true });
      if (!releaseRecord) {
        using db = new DatabaseSync(pathname);
        db.exec(getOpenClawStatePredecessorSchema(42));
        db.exec(
          "PRAGMA user_version=42; INSERT INTO schema_meta (meta_key,role,schema_version,created_at,updated_at) VALUES ('primary','global',42,1,1)",
        );
        db.prepare(
          "INSERT INTO worktrees (id,repo_fingerprint,repo_root,path,branch,base_ref,owner_kind,created_at,last_active_at) VALUES (?,?,?,?,?,?,?,?,?)",
        ).run(
          record.id,
          record.repoFingerprint,
          repoRoot,
          checkout,
          record.branch,
          record.baseRef,
          record.ownerKind,
          record.createdAt,
          record.lastActiveAt,
        );
      }
      {
        using db = new DatabaseSync(pathname);
        db.prepare(
          "INSERT INTO worktrees (id,repo_fingerprint,repo_root,path,branch,base_ref,owner_kind,created_at,last_active_at,removed_at) VALUES (?,?,?,?,?,?,?,?,?,?)",
        ).run(
          missing.id,
          missing.repoFingerprint,
          missing.repoRoot,
          missing.path,
          missing.branch,
          missing.baseRef,
          missing.ownerKind,
          missing.createdAt,
          missing.lastActiveAt,
          missing.removedAt,
        );
        db.prepare(
          "INSERT INTO worktrees (id,repo_fingerprint,repo_root,path,branch,base_ref,owner_kind,created_at,last_active_at) VALUES (?,?,?,?,?,?,?,?,?)",
        ).run(
          sibling.id,
          sibling.repoFingerprint,
          sibling.repoRoot,
          sibling.path,
          sibling.branch,
          sibling.baseRef,
          sibling.ownerKind,
          sibling.createdAt,
          sibling.lastActiveAt,
        );
        db.prepare(
          "INSERT INTO projects (id,display_name,repo_root,origin_url,source,created_at_ms,updated_at_ms) VALUES (?,?,?,?,?,?,?)",
        ).run("approved-project", "Approved project", repoRoot, remote, "registered", 1, 1);
      }
      await state.writeConfig(cfg);
      setRuntimeConfigSnapshot(cfg);
      if (releaseRecord) {
        const rollbackPath = resolveOpenClawStateSqlitePath(rollbackEnv);
        await fs.mkdir(path.dirname(rollbackPath), { recursive: true });
        using db = new DatabaseSync(pathname, { readOnly: true });
        await backup(db, rollbackPath);
        await fs.writeFile(rollbackEnv.OPENCLAW_CONFIG_PATH, JSON.stringify(cfg));
      }
      await withStateMigrationBackupForTest({ env: state.env, path: pathname }, async () => {
        openOpenClawStateDatabase({ env: state.env, path: pathname });
      });
      await git(repoRoot, "config", "core.autocrlf", "true");
      await git(repoRoot, "config", "core.filemode", "false");
      await fs.writeFile(path.join(repoRoot, "file.txt"), "first legacy stash\n");
      await git(repoRoot, "stash", "push", "-m", "first legacy stash");
      const firstLegacyStash = await git(repoRoot, "rev-parse", "refs/stash");
      const migrated = await withManagedWorktreeSource(
        { env: state.env, cfg, record },
        async (current) => current,
      );
      assert(migrated.source);
      expect(migrated.source.ownership).toBe("captured");
      expect(migrated.repoRoot).toBe(repoRoot);
      expect(migrated.repoFingerprint).toBe(record.repoFingerprint);
      expect(
        await withManagedWorktreeSource({ env: state.env, cfg, record: migrated }, (current) =>
          readExactRestoreReceipt(current, undefined),
        ),
      ).toMatchObject({ snapshot, commit: receiptCommit });
      expect(await fs.readFile(path.join(checkout, "file.txt"), "utf8")).toBe("unstaged\n");
      expect(await fs.readFile(path.join(checkout, "untracked.txt"), "utf8")).toBe("keep\n");
      expect(await git(checkout, "show", ":file.txt")).toBe("staged");
      expect(await git(checkout, "check-ignore", "private.env")).toBe("private.env");
      expect(await git(checkout, "check-ignore", "local.env")).toBe("local.env");
      expect(await fs.readFile(path.join(checkout, "private.env"), "utf8")).toBe("keep ignored\n");
      expect(
        await fs.readFile(
          path.resolve(checkout, await git(checkout, "rev-parse", "--git-path", "index")),
        ),
      ).toEqual(originalIndex);
      expect(await fs.readFile(indexPath)).toEqual(originalIndex);
      expect(await git(checkout, "rev-parse", "refs/stash")).toBe(firstLegacyStash);
      await git(checkout, "stash", "drop");
      expect(await git(checkout, "config", "--get", "core.autocrlf")).toBe("true");
      expect(await git(checkout, "config", "--get", "core.filemode")).toBe("false");
      await fs.writeFile(path.join(checkout, "line-endings-probe.txt"), "first\r\nsecond\r\n");
      await git(checkout, "add", "line-endings-probe.txt");
      expect(await git(checkout, "show", ":line-endings-probe.txt")).toBe("first\nsecond");
      await git(checkout, "reset", "--", "line-endings-probe.txt");
      await fs.rm(path.join(checkout, "line-endings-probe.txt"));
      expect(await git(checkout, "remote", "get-url", "origin")).toBe(remote);
      expect(await git(checkout, "rev-parse", "--abbrev-ref", "@{upstream}")).toBe(
        "origin/openclaw/legacy",
      );
      await git(checkout, "pull", "--ff-only");
      await git(checkout, "push");
      await git(checkout, "config", "--unset", "branch.main.rebase");
      await git(sibling.path, "commit", "--allow-empty", "-m", "legacy sibling advanced");
      const siblingHead = await git(sibling.path, "rev-parse", "HEAD");
      await git(checkout, "remote", "add", "backup", remote);
      await git(checkout, "config", "--unset-all", "remote.backup.fetch");
      const transportInclude = state.path("transport.config");
      const narrowFetch = "+refs/heads/main:refs/remotes/backup/main";
      await fs.writeFile(transportInclude, `[remote "backup"]\n\tfetch = ${narrowFetch}\n`);
      await git(checkout, "config", "include.path", transportInclude);
      await git(checkout, "config", "remote.pushonly.url", remote);
      const remoteHead = await git(
        remote,
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.invalid",
        "commit-tree",
        `${initialHead}^{tree}`,
        "-p",
        initialHead,
        "-m",
        "remote advanced",
      );
      await git(remote, "update-ref", "refs/heads/main", remoteHead);
      await git(checkout, "fetch", "backup");
      await git(repoRoot, "update-ref", "refs/remotes/backup/main", initialHead);
      await git(checkout, "remote", "remove", "origin");
      await git(checkout, "config", "--local", "core.autocrlf", "true");
      await git(
        migrated.source.storagePath,
        "config",
        "--local",
        "extensions.worktreeConfig",
        "true",
      );
      await git(migrated.source.storagePath, "config", "--worktree", "core.autocrlf", "true");
      await git(checkout, "config", "--worktree", "core.autocrlf", "false");
      await git(repoRoot, "config", "--unset", "core.autocrlf");
      await fs.writeFile(path.join(repoRoot, "file.txt"), "new legacy stash\n");
      await git(repoRoot, "stash", "push", "-m", "new legacy stash");
      const newLegacyStash = await git(repoRoot, "rev-parse", "refs/stash");
      await git(repoRoot, "replace", initialHead, siblingHead);
      await git(repoRoot, "config", "extensions.worktreeConfig", "true");
      await git(repoRoot, "config", "remote.backup.url", remote);
      await git(
        sibling.path,
        "config",
        "--worktree",
        "remote.backup.pushurl",
        state.path("legacy-push.git"),
      );
      openOpenClawStateDatabase({ env: state.env })
        .db.prepare("UPDATE worktree_sources SET trusted_transport_json = ? WHERE id = ?")
        .run(
          JSON.stringify([
            ...(migrated.source.trustedTransport ?? []),
            ["remote.retired.url", remote, "worktree", sibling.path],
          ]),
          migrated.source.id,
        );
      const migratedSibling = await withManagedWorktreeSource(
        { env: state.env, cfg, record: sibling },
        async (current) => current,
      );
      expect(migratedSibling.source?.id).toBe(migrated.source.id);
      expect(await git(migratedSibling.path, "check-ignore", "sibling.env")).toBe("sibling.env");
      await expect(git(migratedSibling.path, "check-ignore", "local.env")).rejects.toThrow();
      expect(await git(checkout, "check-ignore", "local.env")).toBe("local.env");
      await expect(git(checkout, "check-ignore", "sibling.env")).rejects.toThrow();
      expect(await git(migratedSibling.path, "stash", "list", "--format=%H")).toBe(newLegacyStash);
      expect(await git(migratedSibling.path, "config", "--get", "core.autocrlf")).toBe("false");
      expect(await git(checkout, "config", "--local", "--get", "core.autocrlf")).toBe("true");
      await expect(
        git(checkout, "show-ref", "--verify", `refs/replace/${initialHead}`),
      ).rejects.toThrow();
      await git(repoRoot, "replace", "-d", initialHead);
      expect(await git(migratedSibling.path, "rev-parse", "HEAD")).toBe(siblingHead);
      expect(await git(checkout, "rev-parse", "refs/remotes/backup/main")).toBe(remoteHead);
      expect(
        await git(checkout, "for-each-ref", "--format=%(refname)", "refs/remotes/origin/"),
      ).toBe("");
      await expect(git(checkout, "remote", "get-url", "origin")).rejects.toThrow();
      await expect(git(migratedSibling.path, "remote", "get-url", "origin")).rejects.toThrow();
      await expect(git(migratedSibling.path, "remote", "get-url", "retired")).rejects.toThrow();
      expect(await git(migratedSibling.path, "remote", "get-url", "backup")).toBe(remote);
      expect(await git(migratedSibling.path, "remote", "get-url", "--push", "backup")).toBe(
        os.devNull,
      );
      expect(await git(checkout, "remote", "get-url", "--push", "backup")).toBe(remote);
      await expect(
        git(migratedSibling.path, "push", "backup", "HEAD:refs/heads/blocked-legacy"),
      ).rejects.toThrow();
      await git(checkout, "push", "backup", "HEAD:refs/heads/allowed-sibling-policy");
      expect(await git(migratedSibling.path, "config", "--get-all", "remote.backup.fetch")).toBe(
        narrowFetch,
      );
      await expect(
        git(migratedSibling.path, "config", "--get", "remote.pushonly.fetch"),
      ).rejects.toThrow();
      await expect(git(checkout, "config", "--get", "branch.main.rebase")).rejects.toThrow();
      expect(
        Buffer.from(
          JSON.parse((await readWorktreeSourceMigration(state.env, record.id))!.receipt_json)
            .originalGit,
          "base64",
        ),
      ).toEqual(originalGit);
      const service = new ManagedWorktreeService({ env: state.env, getConfig: () => cfg });
      await git(repoRoot, "config", "remote.backup.pushurl", state.path("legacy-missing-push.git"));
      await git(repoRoot, "config", "--unset", "core.excludesFile");
      const migratedMissing = await withManagedWorktreeSource(
        { env: state.env, cfg, record: missing },
        async (current) => current,
      );
      expect(migratedMissing.source?.id).toBe(migrated.source.id);
      expect(
        JSON.parse((await readWorktreeSourceMigration(state.env, missing.id))!.receipt_json)
          .restoreTransport,
      ).toBeDefined();
      const restoredMissing = await service.restore({ id: missing.id });
      expect(await git(restoredMissing.path, "config", "--get", "core.autocrlf")).toBe("false");
      await expect(git(restoredMissing.path, "check-ignore", "local.env")).rejects.toThrow();
      expect(await git(restoredMissing.path, "remote", "get-url", "--push", "backup")).toBe(
        os.devNull,
      );
      expect(await git(checkout, "remote", "get-url", "--push", "backup")).toBe(remote);
      const child = await service.create({
        repoRoot,
        source: migrated.source,
        name: "allowed-child",
        baseRef: "main",
        ownerKind: "manual",
        runSetupScript: false,
      });
      expect(await git(child.path, "config", "--get", "core.autocrlf")).toBe("true");
      expect(await fs.readFile(path.join(child.path, "file.txt"), "utf8")).toBe("base\r\n");
      expect(
        (
          await withManagedWorktreeSource(
            { env: state.env, cfg, record: migrated },
            async (current) => current,
          )
        ).source?.id,
      ).toBe(migrated.source.id);
      if (releaseRecord) {
        assert(stableCli);
        await expect(
          exec("node", [stableCli, "worktrees", "list", "--json"], {
            env: stableEnv,
            maxBuffer: 8 * 1024 * 1024,
          }),
        ).rejects.toThrow(/schema[\s\S]*43|43[\s\S]*schema/iu);
        const receipt = JSON.parse(
          (await readWorktreeSourceMigration(state.env, record.id))!.receipt_json,
        );
        await fs.writeFile(path.join(checkout, ".git"), Buffer.from(receipt.originalGit, "base64"));
        const restored = await exec("node", [stableCli, "worktrees", "list", "--json"], {
          env: rollbackEnv,
          maxBuffer: 8 * 1024 * 1024,
        });
        expect(JSON.parse(restored.stdout).worktrees).toEqual(
          expect.arrayContaining([expect.objectContaining({ id: record.id, path: checkout })]),
        );
        expect(await git(checkout, "show", ":file.txt")).toBe("staged");
        expect(await fs.readFile(path.join(checkout, "file.txt"), "utf8")).toBe("unstaged\n");
      }
    }),
  300_000,
);

it.runIf(enabled)(
  "keeps the accepted commit through first capture and recapture",
  () =>
    withOpenClawTestState({ label: "worktree-source-pinned" }, async (state) => {
      const repoRoot = await initializeGitFixture(state.root, "repo", "file.txt", "base\n");
      const checkoutCommit = await git(repoRoot, "rev-parse", "HEAD");
      await git(repoRoot, "commit", "--allow-empty", "-m", "advanced main");
      await fs.writeFile(path.join(repoRoot, "file.txt"), "legacy stash\n");
      await git(repoRoot, "stash", "push", "-m", "legacy stash");
      const cfg = config(repoRoot);
      await state.writeConfig(cfg);
      setRuntimeConfigSnapshot(cfg);
      const request = {
        env: state.env,
        cfg,
        agentId: "main",
        sessionKey: "agent:main:pinned",
        repoRoot,
        baseRef: "main",
        checkoutCommit,
        assertCurrent() {},
      };
      const captured = await withSessionWorktreeSource(request, async (current) => current);
      expect(captured.commit).toBe(checkoutCommit);
      const selectedOrigin = "https://github.com/example/selected.git";
      await git(captured.source.storagePath, "remote", "add", "origin", selectedOrigin);
      expect(
        await new ManagedWorktreeService({
          env: state.env,
          getConfig: () => cfg,
        }).resolveRepositoryIdentity(captured.source.storagePath),
      ).toMatchObject({
        repoRoot: captured.source.repoRoot,
        fingerprint: captured.source.repoFingerprint,
        originUrl: selectedOrigin,
      });
      expect(
        (
          await prepareProjectRegistration(
            { path: captured.source.storagePath, source: "registered" },
            { env: state.env },
          )
        ).project.originUrl,
      ).toBe(selectedOrigin);
      await git(captured.source.storagePath, "remote", "remove", "origin");
      await git(captured.source.storagePath, "stash", "clear");
      const protectedHead = await git(
        captured.source.storagePath,
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.invalid",
        "commit-tree",
        "refs/heads/main^{tree}",
        "-p",
        "refs/heads/main",
        "-m",
        "protected main advanced",
      );
      await git(captured.source.storagePath, "update-ref", "refs/heads/main", protectedHead);
      const protectedBase = await withSessionWorktreeSource(
        { ...request, source: captured.source, checkoutCommit: undefined },
        async (current) => current,
      );
      expect(protectedBase.commit).toBe(protectedHead);
      expect(await git(captured.source.storagePath, "stash", "list")).toBe("");
      await git(repoRoot, "commit", "--allow-empty", "-m", "workspace main advanced");
      const workspaceHead = await git(repoRoot, "rev-parse", "HEAD");
      const workspaceBase = await withSessionWorktreeSource(
        { ...request, checkoutCommit: undefined },
        async (current) => current,
      );
      expect(workspaceBase.commit).toBe(workspaceHead);
      expect(await git(captured.source.storagePath, "rev-parse", "refs/heads/main")).toBe(
        protectedHead,
      );
      expect(await git(captured.source.storagePath, "stash", "list")).toBe("");
      await git(repoRoot, "branch", "later-branch");
      const laterBranch = await git(repoRoot, "rev-parse", "later-branch");
      const branchService = new ManagedWorktreeService({ env: state.env, getConfig: () => cfg });
      expect((await branchService.listRepositoryBranches(repoRoot)).branches).toContainEqual({
        name: "later-branch",
        kind: "local",
      });
      expect(
        (await branchService.listRepositoryBranches(captured.source.storagePath)).branches,
      ).not.toContainEqual({
        name: "later-branch",
        kind: "local",
      });
      const missingBase = await withSessionWorktreeSource(
        { ...request, source: captured.source, checkoutCommit: undefined, baseRef: "later-branch" },
        async (current) => current,
      );
      expect(missingBase.commit).toBe(laterBranch);
      expect(await git(captured.source.storagePath, "rev-parse", "later-branch")).toBe(laterBranch);
      expect(await git(captured.source.storagePath, "stash", "list")).toBe("");
      const newerPin = await git(
        repoRoot,
        "commit-tree",
        "HEAD^{tree}",
        "-m",
        "later unreferenced pin",
      );
      const refreshed = await withSessionWorktreeSource(
        { ...request, source: captured.source, checkoutCommit: newerPin },
        async (current) => current,
      );
      expect(refreshed.commit).toBe(newerPin);
      expect(refreshed.source.id).toBe(captured.source.id);
      const outside = await initializeGitFixture(
        state.root,
        "outside-source",
        "private.txt",
        "private\n",
      );
      await git(outside, "branch", "outside-only");
      await fs.rename(repoRoot, `${repoRoot}-preserved`);
      await fs.symlink(outside, repoRoot, "dir");
      try {
        await expect(
          withSessionWorktreeSource(
            {
              ...request,
              source: captured.source,
              checkoutCommit: undefined,
              baseRef: "outside-only",
            },
            async (current) => current,
          ),
        ).rejects.toThrow("path was redirected");
      } finally {
        await fs.unlink(repoRoot);
        await fs.rename(`${repoRoot}-preserved`, repoRoot);
      }
      await expect(
        registerAuthorizedHostWorktreeSource({ env: state.env, repoRoot, assertCurrent() {} }),
      ).rejects.toBeInstanceOf(WorktreeSourceCaptureRequiredError);
      await admitWritableWorktreeSourcePaths({
        env: state.env,
        paths: [captured.source.storagePath],
      });
      const recaptured = await withSessionWorktreeSource(
        { ...request, source: captured.source },
        async (current) => current,
      );
      expect(recaptured.commit).toBe(checkoutCommit);
      expect(recaptured.source.id).not.toBe(captured.source.id);
    }),
  300_000,
);

it.runIf(enabled)(
  "restores a retained exact-state checkout after source migration",
  () =>
    withOpenClawTestState({ label: "worktree-source-exact" }, async (state) => {
      const repoRoot = await initializeGitFixture(state.root, "repo", "file.txt", "base\n");
      const cfg = config(repoRoot);
      await state.writeConfig(cfg);
      setRuntimeConfigSnapshot(cfg);
      const service = new ManagedWorktreeService({ env: state.env, getConfig: () => cfg });
      const record = await service.create({
        repoRoot,
        name: "exact",
        baseRef: "HEAD",
        ownerKind: "manual",
        runSetupScript: false,
      });
      const branchHead = await git(record.path, "rev-parse", "HEAD");
      await git(record.path, "checkout", "--detach", "HEAD");
      await fs.writeFile(path.join(record.path, "file.txt"), "staged\n");
      await git(record.path, "add", "file.txt");
      await fs.writeFile(path.join(record.path, "file.txt"), "working\n");
      const index = await fs.readFile(
        path.resolve(record.path, await git(record.path, "rev-parse", "--git-path", "index")),
      );
      const inode = await fs.lstat(record.path, { bigint: true });
      const removed = await service.remove({
        id: record.id,
        reason: "fixture retirement",
        exactState: {
          ownerKind: record.ownerKind,
          ownerId: record.ownerId,
          createdAt: record.createdAt,
          lastActiveAt: record.lastActiveAt,
          head: branchHead,
          branchHead,
          indexSha256: createHash("sha256").update(index).digest("hex"),
        },
      });
      assert(removed.removed && removed.recoveryPath);
      await admitWritableWorktreeSourcePaths({ env: state.env, paths: [repoRoot] });
      const restored = await service.restore({ id: record.id });
      expect(restored.source?.ownership).toBe("captured");
      expect((await fs.lstat(restored.path, { bigint: true })).ino).toBe(inode.ino);
      expect(await git(restored.path, "show", ":file.txt")).toBe("staged");
      expect(await fs.readFile(path.join(restored.path, "file.txt"), "utf8")).toBe("working\n");
    }),
  300_000,
);

it.runIf(enabled).each(["snapshot", "base"])(
  "restores a missing v42 checkout from its retained %s",
  (restoreFrom) =>
    withOpenClawTestState({ label: "worktree-source-missing" }, async (state) => {
      const repoRoot = await initializeGitFixture(state.root, "repo", "file.txt", "base\n");
      const repository = await resolveRepository(repoRoot);
      const id = randomUUID();
      const checkout = state.statePath("worktrees", repository.fingerprint, "missing");
      const snapshotRef =
        restoreFrom === "snapshot" ? `refs/openclaw/snapshots/clean-v1/${id}` : undefined;
      await fs.mkdir(path.dirname(checkout), { recursive: true });
      await git(repoRoot, "worktree", "add", "-b", "openclaw/missing", checkout, "HEAD");
      if (snapshotRef) {
        await git(repoRoot, "update-ref", snapshotRef, "HEAD");
      }
      await fs.rm(checkout, { recursive: true });
      if (!snapshotRef) {
        await git(repoRoot, "worktree", "prune", "--expire", "now");
        await git(repoRoot, "branch", "-D", "openclaw/missing");
      }
      const pathname = resolveOpenClawStateSqlitePath(state.env);
      await fs.mkdir(path.dirname(pathname), { recursive: true });
      {
        using db = new DatabaseSync(pathname);
        db.exec(getOpenClawStatePredecessorSchema(42));
        db.exec(
          "PRAGMA user_version=42; INSERT INTO schema_meta (meta_key,role,schema_version,created_at,updated_at) VALUES ('primary','global',42,1,1)",
        );
        db.prepare(
          "INSERT INTO worktrees (id,repo_fingerprint,repo_root,path,branch,base_ref,owner_kind,created_at,last_active_at,snapshot_ref,provisioned_paths_json) VALUES (?,?,?,?,?,?,?,?,?,?,'[]')",
        ).run(
          id,
          repository.fingerprint,
          repoRoot,
          checkout,
          "openclaw/missing",
          "main",
          "manual",
          1,
          2,
          snapshotRef ?? null,
        );
      }
      const cfg = config(repoRoot);
      await state.writeConfig(cfg);
      setRuntimeConfigSnapshot(cfg);
      await withStateMigrationBackupForTest({ env: state.env, path: pathname }, async () => {
        openOpenClawStateDatabase({ env: state.env, path: pathname });
      });
      const service = new ManagedWorktreeService({ env: state.env, getConfig: () => cfg });
      const restored = await service.restore({ id });
      expect(restored.source?.ownership).toBe("captured");
      expect(await fs.readFile(path.join(restored.path, "file.txt"), "utf8")).toBe("base\n");
    }),
  300_000,
);

it.runIf(enabled).each(["staging", "stash"])(
  "recaptures %s changed after an interrupted ready migration",
  (changed) =>
    withOpenClawTestState({ label: "worktree-source-recapture" }, async (state) => {
      const repoRoot = await initializeGitFixture(state.root, "repo", "file.txt", "base\n");
      const cfg = config(repoRoot);
      await state.writeConfig(cfg);
      setRuntimeConfigSnapshot(cfg);
      const service = new ManagedWorktreeService({ env: state.env, getConfig: () => cfg });
      const record = await service.create({
        repoRoot,
        name: "interrupted",
        baseRef: "HEAD",
        ownerKind: "manual",
        runSetupScript: false,
      });
      await fs.writeFile(path.join(record.path, "file.txt"), "first staged\n");
      await git(record.path, "add", "file.txt");
      assert(record.source);
      const sourceRoot = record.source.storagePath;
      const pointer = await fs.readFile(path.join(record.path, ".git"));
      await admitWritableWorktreeSourcePaths({ env: state.env, paths: [record.path] });
      const writeReceipt = sourceStore.writeWorktreeSourceMigration;
      let interrupted = false;
      {
        using write = vi
          .spyOn(sourceStore, "writeWorktreeSourceMigration")
          .mockImplementation(async (...args) => {
            const result = await writeReceipt(...args);
            if (!interrupted && JSON.parse(args[1].receipt).phase === "ready") {
              interrupted = true;
              throw new Error("fixture stopped after ready");
            }
            return result;
          });
        await expect(
          withManagedWorktreeSource({ env: state.env, cfg, record }, async () => {}),
        ).rejects.toThrow("fixture stopped after ready");
        expect(write).toHaveBeenCalled();
      }
      expect(interrupted).toBe(true);
      expect(await fs.readFile(path.join(record.path, ".git"))).toEqual(pointer);
      if (changed === "staging") {
        await fs.writeFile(path.join(record.path, "file.txt"), "second staged\n");
        await git(record.path, "add", "file.txt");
        await fs.writeFile(path.join(record.path, "file.txt"), "second unstaged\n");
      } else {
        await fs.writeFile(path.join(sourceRoot, "file.txt"), "new stash\n");
        await git(sourceRoot, "stash", "push", "-m", "after interrupted capture");
      }
      const expectedIndex = await git(record.path, "show", ":file.txt");
      const expectedFile = await fs.readFile(path.join(record.path, "file.txt"), "utf8");
      const expectedStashes = await git(sourceRoot, "stash", "list", "--format=%H%x00%gs");
      const index = await fs.readFile(
        path.resolve(record.path, await git(record.path, "rev-parse", "--git-path", "index")),
      );
      const migrated = await withManagedWorktreeSource(
        { env: state.env, cfg, record },
        async (current) => current,
      );
      expect(migrated.source?.ownership).toBe("captured");
      expect(await git(record.path, "show", ":file.txt")).toBe(expectedIndex);
      expect(await fs.readFile(path.join(record.path, "file.txt"), "utf8")).toBe(expectedFile);
      expect(await git(record.path, "stash", "list", "--format=%H%x00%gs")).toBe(expectedStashes);
      expect(
        await fs.readFile(
          path.resolve(record.path, await git(record.path, "rev-parse", "--git-path", "index")),
        ),
      ).toEqual(index);
    }),
  300_000,
);
