import { createHash, randomUUID } from "node:crypto";
import { createReadStream, existsSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, vi } from "vitest";
import { requireGit } from "../../agents/worktrees/git.js";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import { stagedInputDirectory, STAGED_INPUT_GITIGNORE } from "../../media/staged-inputs.js";
import { closeOpenClawStateDatabaseAsync } from "../../state/openclaw-state-db.js";
import { resolveOpenClawStateSqlitePath } from "../../state/openclaw-state-db.paths.js";
import { decodeLocalWorkspaceTree, localWorkspaceDigestBytes } from "./local-workspace-cas.js";
import { readLocalWorkspaceTree } from "./local-workspace-cas.kernel.js";
import {
  checkpointLocalWorkspace,
  withLocalWorkspaceProjection,
  withSettledLocalWorkspacePath,
} from "./local-workspace-projection.js";
import { withLocalWorkspaceStore } from "./local-workspace-store.js";
import { readLocalWorkspaceProjection } from "./local-workspace-store.test-support.js";
import type { LocalWorkspaceOwner } from "./local-workspace-types.js";
import { WORKSPACE_HISTORY_NOTE_TRANSCRIPT_TYPE } from "./workspace-conflicts.js";
import { workerWorkspaceResultRef } from "./workspace-result-staging.js";

async function fileDigest(file: string) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) {
    hash.update(chunk);
  }
  return hash.digest("hex");
}

const writeText = (root: string, relative: string, data: string) =>
  fs.writeFile(path.join(root, relative), data);
const expectText = async (root: string, relative: string, expected: string) => {
  expect(await fs.readFile(path.join(root, relative), "utf8")).toBe(expected);
};
const expectMissing = async (root: string, relative: string) => {
  await expect(fs.stat(path.join(root, relative))).rejects.toMatchObject({ code: "ENOENT" });
};

export async function proveRejectedWorkspaceCheckpoint(
  owner: LocalWorkspaceOwner,
  target: "canonical" | "projection",
) {
  const prepare = () => withLocalWorkspaceProjection(owner, (state) => state.prepare());
  const settle = () => withLocalWorkspaceProjection(owner, (state) => state.settle());
  const readProjection = () => readLocalWorkspaceProjection(owner.worktree.id);
  const projection = await prepare();
  const source = target === "canonical" ? projection : owner.worktree.path;
  const destination = target === "canonical" ? owner.worktree.path : projection;
  const resultPath = target === "canonical" ? "result.txt" : "source.txt";
  const retry = () => (target === "canonical" ? checkpointLocalWorkspace(owner) : prepare());
  await writeText(source, resultPath, "retained rejected result\n");
  const { workerWorkspaceResultStaging: staging, hasWorkerWorkspaceResultRef } =
    await import("./workspace-result-staging.js");
  const stage = staging.stageWorkerWorkspaceResult;
  // Model an old, already-staged result refused by reconciliation admission.
  const admission = vi
    .spyOn(staging, "stageWorkerWorkspaceResult")
    .mockImplementation(async (params) => {
      const result = await stage(params);
      if (params.blobsOnly) {
        return result;
      }
      throw Object.assign(
        new Error("Result changes too many files; add build outputs to .gitignore"),
        {
          code: "WORKSPACE_RESULT_LIMIT",
        },
      );
    });
  await expect(retry()).rejects.toThrow("add build outputs to .gitignore");
  admission.mockRestore();
  const pending = (await readProjection())!;
  expect(pending.rejectedResult).toMatchObject({
    ref: pending.pending_ref,
    reason: expect.stringContaining(".openclaw/tmp/"),
  });
  expect(JSON.parse(pending.checkpoint_json!)).toMatchObject({ kind: "scan" });
  expect(pending.journal_json).toBeNull();
  expect(
    await hasWorkerWorkspaceResultRef({
      root: owner.worktree.repoRoot,
      stagedResultRef: pending.pending_ref!,
    }),
  ).toBe(true);
  if (target === "canonical") {
    await expectMissing(destination, resultPath);
  } else {
    await expectText(destination, resultPath, "original\n");
  }
  if (target === "projection") {
    await writeText(projection, "guest-only.txt", "guest work while host result is parked\n");
  }
  // A fresh owner consumes durable rejection instead of reapplying the staged
  // payload. Preparation preserves guest bytes for agent repair.
  for (let attempt = 0; attempt < 2; attempt++) {
    await expect(settle()).rejects.toThrow("add build outputs to .gitignore");
    if (target === "canonical") {
      expect(await prepare()).toBe(projection);
    } else {
      await expect(prepare()).rejects.toThrow("add build outputs to .gitignore");
    }
    expect((await readProjection())!.pending_ref).toBe(pending.pending_ref);
  }
  await expect(retry()).rejects.toThrow("add build outputs to .gitignore");
  expect((await readProjection())!.pending_ref).toBe(pending.pending_ref);
  await expectText(source, resultPath, "retained rejected result\n");
  await writeText(source, resultPath, "corrected result\n");
  await retry();
  await expectText(destination, resultPath, "corrected result\n");
  if (target === "projection") {
    await expectText(projection, "guest-only.txt", "guest work while host result is parked\n");
    await checkpointLocalWorkspace(owner);
    await expectText(
      owner.worktree.path,
      "guest-only.txt",
      "guest work while host result is parked\n",
    );
  }
  expect(await readProjection()).toMatchObject({ pending_ref: null, pending_target: null });
  expect(
    await hasWorkerWorkspaceResultRef({
      root: owner.worktree.repoRoot,
      stagedResultRef: pending.pending_ref!,
    }),
  ).toBe(true);
}

async function prepareRecoverySandbox({
  owner,
  canonical,
  stateRoot,
}: {
  owner: LocalWorkspaceOwner;
  canonical: string;
  stateRoot: string;
}) {
  const { prepareLocalSandboxWorkspace } = await import("../../agents/sandbox/local-workspace.js");
  const { resolveSandboxConfigForAgent } = await import("../../agents/sandbox/config.js");
  const { replaceSessionEntry } = await import("../../config/sessions/session-accessor.js");
  const cfg = {
    worktreeAcceleration: false,
    session: { store: path.join(stateRoot, "sessions.json") },
  };
  setRuntimeConfigSnapshot(cfg);
  await replaceSessionEntry(
    { agentId: owner.agentId, sessionKey: owner.sessionKey, storePath: cfg.session.store },
    {
      sessionId: owner.sessionId,
      updatedAt: 1,
      worktree: {
        id: owner.worktree.id,
        branch: owner.worktree.branch,
        repoRoot: owner.worktree.repoRoot,
      },
    },
  );
  const prepareSandbox = () =>
    prepareLocalSandboxWorkspace({
      cfg,
      agentId: owner.agentId,
      sessionKey: owner.sessionKey,
      workspaceDir: canonical,
      sandbox: resolveSandboxConfigForAgent(cfg, owner.agentId),
    });
  return { cfg, prepareSandbox };
}

export async function proveOversizedWorkspaceOmission({
  owner,
  canonical,
  stateRoot,
}: {
  owner: LocalWorkspaceOwner;
  canonical: string;
  stateRoot: string;
}) {
  const { cfg, prepareSandbox } = await prepareRecoverySandbox({ owner, canonical, stateRoot });
  const { readLatestSessionTranscriptReport } =
    await import("../../config/sessions/session-accessor.js");
  const first = await prepareSandbox();
  expect(first).toBeDefined();
  const projection = first!.workspaceDir;
  const sourceText = "guest source remains recoverable\n";
  const oversizedBytes = 64 * 1024 * 1024 + 1;
  const readProjection = () => readLocalWorkspaceProjection(owner.worktree.id);
  const relativePath = ".artifacts/beta's build/package.tgz";
  const artifact = path.join(projection, relativePath);
  await fs.mkdir(path.dirname(artifact), { recursive: true });
  await fs.writeFile(artifact, "retained binary contents\n");
  await fs.truncate(artifact, oversizedBytes);
  const originalHash = await fileDigest(artifact);
  await first!.checkpoint();
  expect(await readProjection()).toMatchObject({ pending_ref: null, pending_target: null });
  const onlyFileNotice = await readLatestSessionTranscriptReport(
    {
      agentId: owner.agentId,
      sessionKey: owner.sessionKey,
      sessionId: owner.sessionId,
      storePath: cfg.session.store,
    },
    [WORKSPACE_HISTORY_NOTE_TRANSCRIPT_TYPE],
  );
  expect(onlyFileNotice.ok && onlyFileNotice.value?.content).toContain(relativePath);
  expect(onlyFileNotice.ok && onlyFileNotice.value?.content).toContain("64 MiB");
  const retire = vi.fn();
  await expect(
    withLocalWorkspaceProjection(owner, (state) => state.expire(retire)),
  ).rejects.toThrow("unaccepted edits");
  expect(retire).not.toHaveBeenCalled();
  await expect(
    withLocalWorkspaceProjection(owner, (state) => state.archiveSnapshot("HEAD")),
  ).rejects.toThrow("changed before archive");
  expect(await fileDigest(artifact)).toBe(originalHash);
  await fs.writeFile(path.join(projection, "source.txt"), sourceText);
  const baseline = await withLocalWorkspaceProjection(owner, (state) => state.baselineDocument());
  await withLocalWorkspaceStore({ worktreeId: owner.worktree.id }, (store) =>
    store.update(store.get()!, {
      baseline_json: baseline.rawManifest,
      baseline_ref: baseline.manifestRef,
      tree_root_digest: null,
      pending_ref: workerWorkspaceResultRef(randomUUID()),
      pending_target: "canonical",
    }),
  );
  first![Symbol.dispose]();
  using resumed = await prepareSandbox();
  expect(resumed).toBeDefined();
  expect(await fs.readFile(path.join(canonical, "source.txt"), "utf8")).toBe(sourceText);
  expect((await fs.stat(artifact)).size).toBe(oversizedBytes);
  await expect(fs.stat(path.join(canonical, relativePath))).rejects.toMatchObject({
    code: "ENOENT",
  });
  expect(await readProjection()).toMatchObject({ pending_ref: null, pending_target: null });
  const source = path.join(projection, "source.txt");
  await fs.truncate(source, oversizedBytes);
  const sourceHash = await fileDigest(source);
  await fs.writeFile(path.join(projection, "next.txt"), "next command\n");
  await resumed!.checkpoint();
  expect(await fs.readFile(path.join(canonical, "source.txt"), "utf8")).toBe(sourceText);
  expect(await fs.readFile(path.join(canonical, "next.txt"), "utf8")).toBe("next command\n");
  expect(await fileDigest(source)).toBe(sourceHash);
  expect(await fileDigest(artifact)).toBe(originalHash);
  const notice = await readLatestSessionTranscriptReport(
    {
      agentId: owner.agentId,
      sessionKey: owner.sessionKey,
      sessionId: owner.sessionId,
      storePath: cfg.session.store,
    },
    [WORKSPACE_HISTORY_NOTE_TRANSCRIPT_TYPE],
  );
  expect(notice.ok && notice.value?.content).toContain(relativePath);
  expect(notice.ok && notice.value?.content).toContain("64 MiB");
  await fs.writeFile(source, "small again\n");
  await fs.writeFile(artifact, "small artifact\n");
  await resumed!.checkpoint();
  expect(await fs.readFile(path.join(canonical, "source.txt"), "utf8")).toBe("small again\n");
  expect(await fs.readFile(path.join(canonical, relativePath), "utf8")).toBe("small artifact\n");
  expect(await readProjection()).toMatchObject({ pending_ref: null, pending_target: null });
  await fs.truncate(source, oversizedBytes);
  await resumed!.checkpoint();
  await fs.writeFile(path.join(canonical, "source.txt"), "concurrent canonical edit\n");
  await expect(prepareSandbox()).rejects.toThrow("conflict");
  expect((await fs.stat(source)).size).toBe(oversizedBytes);
  expect(await fs.readFile(path.join(canonical, "source.txt"), "utf8")).toBe(
    "concurrent canonical edit\n",
  );
  await fs.writeFile(source, "concurrent canonical edit\n");
  using resolved = await prepareSandbox();
  expect(resolved).toBeDefined();
  expect(await readProjection()).toMatchObject({ pending_ref: null, pending_target: null });
}

export async function provePublicationWorkspaceOmission({
  owner,
  canonical,
  stateRoot,
}: {
  owner: LocalWorkspaceOwner;
  canonical: string;
  stateRoot: string;
}) {
  const { cfg, prepareSandbox } = await prepareRecoverySandbox({ owner, canonical, stateRoot });
  const { readLatestSessionTranscriptReport, loadTranscriptEvents, upsertSessionEntryCore } =
    await import("../../config/sessions/session-accessor.js");
  using prepared = await prepareSandbox();
  const projection = prepared!.workspaceDir;
  const relativePath = "publication-artifact.bin";
  const artifact = path.join(projection, relativePath);
  await fs.writeFile(artifact, "retained publication output");
  await fs.truncate(artifact, 64 * 1024 * 1024 + 1);
  const digest = await fileDigest(artifact);
  await writeText(projection, "source.txt", "publication sibling\n");
  const captured = await withSettledLocalWorkspacePath(
    { cwd: canonical, assertCurrent: owner.assertCurrent },
    async (custody) => {
      expect(custody?.projectionPath).toBe(projection);
      await expectText(canonical, "source.txt", "publication sibling\n");
      await expectMissing(canonical, relativePath);
      expect(await custody!.canonicalPaths!()).not.toContain(relativePath);
      return true;
    },
  );
  expect(captured).toBe(true);
  expect(await fileDigest(artifact)).toBe(digest);
  const target = {
    agentId: owner.agentId,
    sessionKey: owner.sessionKey,
    sessionId: owner.sessionId,
    storePath: cfg.session.store,
  };
  const notice = await readLatestSessionTranscriptReport(target, [
    WORKSPACE_HISTORY_NOTE_TRANSCRIPT_TYPE,
  ]);
  expect(notice.ok && notice.value?.content).toContain(relativePath);
  expect(notice.ok && notice.value?.content).toContain("64 MiB");
  expect(notice.ok && notice.value?.content).toContain("still in the original folder");
  const transcript = await loadTranscriptEvents(target);
  await upsertSessionEntryCore(target, {
    sessionId: owner.sessionId,
    updatedAt: 2,
    lifecycleRevision: "publication-reset",
  });
  const publish = vi.fn(async () => true);
  await expect(
    withSettledLocalWorkspacePath({ cwd: canonical, assertCurrent: owner.assertCurrent }, publish),
  ).rejects.toThrow("writer claim changed");
  expect(publish).not.toHaveBeenCalled();
  expect(await loadTranscriptEvents(target)).toEqual(transcript);
}

export async function proveUnchangedWorkspaceOmissionClear({
  owner,
  canonical,
  stateRoot,
}: {
  owner: LocalWorkspaceOwner;
  canonical: string;
  stateRoot: string;
}) {
  const { cfg, prepareSandbox } = await prepareRecoverySandbox({ owner, canonical, stateRoot });
  const reports = await import("../../config/sessions/session-accessor.js");
  const { closeOpenClawAgentDatabasesAsync } = await import("../../state/openclaw-agent-db.js");
  const { isRecord } = await import("@openclaw/normalization-core/record-coerce");
  const readNotices = async () =>
    (
      await reports.loadTranscriptEvents({
        agentId: owner.agentId,
        sessionKey: owner.sessionKey,
        sessionId: owner.sessionId,
        storePath: cfg.session.store,
      })
    ).filter(
      (event) =>
        isRecord(event) &&
        event.type === "custom_message" &&
        event.customType === WORKSPACE_HISTORY_NOTE_TRANSCRIPT_TYPE &&
        event.display === true,
    );
  const initial = await prepareSandbox();
  const projection = initial!.workspaceDir;
  initial![Symbol.dispose]();
  const writes = vi.spyOn(reports, "appendSessionTranscriptReport");
  const healthy = await prepareSandbox();
  expect.soft(writes.mock.calls.length).toBeLessThanOrEqual(1);
  expect(await readNotices()).toEqual([]);
  const artifact = path.join(projection, "new-artifact.bin");
  await fs.writeFile(artifact, "retained new output");
  await fs.truncate(artifact, 64 * 1024 * 1024 + 1);
  await healthy!.checkpoint();
  const firstNotices = await readNotices();
  expect(firstNotices).toMatchObject([{ content: expect.stringContaining("new-artifact.bin") }]);
  healthy![Symbol.dispose]();
  const repeated = await prepareSandbox();
  await repeated!.checkpoint();
  expect(await readNotices()).toEqual(firstNotices);
  const baseline = await withLocalWorkspaceProjection(owner, (state) => state.baselineDocument());
  await fs.rm(artifact);
  repeated![Symbol.dispose]();
  await closeOpenClawAgentDatabasesAsync();
  writes.mockClear();
  using recovered = await prepareSandbox();
  expect.soft(writes.mock.calls.length).toBeLessThanOrEqual(1);
  expect(await withLocalWorkspaceProjection(owner, (state) => state.baselineDocument())).toEqual(
    baseline,
  );
  expect(await readNotices()).toEqual(firstNotices);
  await fs.writeFile(artifact, "retained new output");
  await fs.truncate(artifact, 64 * 1024 * 1024 + 1);
  await recovered!.checkpoint();
  const recurrentNotices = await readNotices();
  expect(recurrentNotices).toMatchObject([
    ...firstNotices,
    { content: expect.stringContaining("new-artifact.bin") },
  ]);
  await recovered!.checkpoint();
  expect(await readNotices()).toEqual(recurrentNotices);
}

export async function proveRecurrentWorkspaceOmission({
  owner,
  canonical,
  stateRoot,
}: {
  owner: LocalWorkspaceOwner;
  canonical: string;
  stateRoot: string;
}) {
  const { cfg, prepareSandbox } = await prepareRecoverySandbox({ owner, canonical, stateRoot });
  const { loadTranscriptEvents } = await import("../../config/sessions/session-accessor.js");
  const { isRecord } = await import("@openclaw/normalization-core/record-coerce");
  const readNotices = async () =>
    (
      await loadTranscriptEvents({
        agentId: owner.agentId,
        sessionKey: owner.sessionKey,
        sessionId: owner.sessionId,
        storePath: cfg.session.store,
      })
    ).filter(
      (event) =>
        isRecord(event) &&
        event.type === "custom_message" &&
        event.customType === WORKSPACE_HISTORY_NOTE_TRANSCRIPT_TYPE &&
        event.display === true,
    );
  const first = await prepareSandbox();
  const projection = first!.workspaceDir;
  const source = path.join(projection, "source.txt");
  const original = await fs.readFile(source);
  const baseline = await withLocalWorkspaceProjection(owner, (state) => state.baselineDocument());
  await fs.truncate(source, 64 * 1024 * 1024 + 1);
  await first!.checkpoint();
  const firstNotices = await readNotices();
  expect(firstNotices).toMatchObject([{ content: expect.stringContaining("source.txt") }]);
  await first!.checkpoint();
  first![Symbol.dispose]();
  using prepared = await prepareSandbox();
  await prepared!.checkpoint();
  expect(await readNotices()).toEqual(firstNotices);
  expect(await fs.readFile(path.join(canonical, "source.txt"))).toEqual(original);
  await fs.writeFile(source, original);
  await prepared!.checkpoint();
  expect(await fs.readFile(path.join(canonical, "source.txt"))).toEqual(original);
  expect(await withLocalWorkspaceProjection(owner, (state) => state.baselineDocument())).toEqual(
    baseline,
  );
  expect(await readNotices()).toEqual(firstNotices);
  await fs.truncate(source, 64 * 1024 * 1024 + 1);
  await prepared!.checkpoint();
  const recurrentNotices = await readNotices();
  expect(recurrentNotices).toMatchObject([
    ...firstNotices,
    { content: expect.stringContaining("source.txt") },
  ]);
  await prepared!.checkpoint();
  expect(await readNotices()).toEqual(recurrentNotices);
  await fs.writeFile(source, original);
  await prepared!.checkpoint();
}

export async function proveHostWorkspaceOmission({
  owner,
  canonical,
  stateRoot,
}: {
  owner: LocalWorkspaceOwner;
  canonical: string;
  stateRoot: string;
}) {
  const { cfg, prepareSandbox } = await prepareRecoverySandbox({ owner, canonical, stateRoot });
  const { readLatestSessionTranscriptReport } =
    await import("../../config/sessions/session-accessor.js");
  await fs.writeFile(path.join(canonical, "out"), "accepted ancestor");
  await requireGit(canonical, ["add", "out"]);
  const initial = await prepareSandbox();
  const projection = initial!.workspaceDir;
  expect(await fs.readFile(path.join(projection, "out"), "utf8")).toBe("accepted ancestor");
  initial![Symbol.dispose]();
  await fs.rm(path.join(canonical, "out"));
  await fs.mkdir(path.join(canonical, "out"));
  await fs.writeFile(path.join(canonical, "out/image.bin"), "host retained");
  await fs.truncate(path.join(canonical, "out/image.bin"), 64 * 1024 * 1024 + 1);
  await requireGit(canonical, ["add", "out"]);
  await fs.writeFile(path.join(canonical, "source.txt"), "eligible host edit");
  await requireGit(canonical, ["add", "source.txt"]);
  const transcript = {
    agentId: owner.agentId,
    sessionKey: owner.sessionKey,
    sessionId: owner.sessionId,
    storePath: cfg.session.store,
  };
  const { workerWorkspaceResultStaging } = await import("./workspace-result-staging.js");
  const failedStage = vi
    .spyOn(workerWorkspaceResultStaging, "stageWorkerWorkspaceResult")
    .mockRejectedValueOnce(new Error("fixture checkpoint rejected"));
  await expect(prepareSandbox()).rejects.toThrow("fixture checkpoint rejected");
  failedStage.mockRestore();
  const failedNotice = await readLatestSessionTranscriptReport(transcript, [
    WORKSPACE_HISTORY_NOTE_TRANSCRIPT_TYPE,
  ]);
  expect(failedNotice.ok && failedNotice.value?.content).toBeUndefined();
  using prepared = await prepareSandbox();
  expect(prepared!.workspaceDir).toBe(projection);
  expect(await fs.readFile(path.join(projection, "out"), "utf8")).toBe("accepted ancestor");
  expect(await fs.readFile(path.join(projection, "source.txt"), "utf8")).toBe("eligible host edit");
  expect((await fs.stat(path.join(canonical, "out/image.bin"))).size).toBe(64 * 1024 * 1024 + 1);
  expect(await readLocalWorkspaceProjection(owner.worktree.id)).toMatchObject({
    pending_ref: null,
    pending_target: null,
  });
  const notice = await readLatestSessionTranscriptReport(transcript, [
    WORKSPACE_HISTORY_NOTE_TRANSCRIPT_TYPE,
  ]);
  expect(notice.ok && notice.value?.content).toContain("out/image.bin");
  expect(notice.ok && notice.value?.content).toContain("original folder");
  await fs.rm(path.join(canonical, "out"), { recursive: true });
  await fs.writeFile(path.join(canonical, "out"), "accepted ancestor");
  await fs.rm(path.join(projection, "out"));
  await fs.mkdir(path.join(projection, "out"));
  await fs.writeFile(path.join(projection, "out/image.bin"), "guest retained");
  await fs.truncate(path.join(projection, "out/image.bin"), 64 * 1024 * 1024 + 1);
  await fs.mkdir(path.join(projection, "empty-sibling"), { recursive: true });
  await fs.writeFile(path.join(projection, "eligible-sibling.txt"), "independent guest change");
  await prepared!.checkpoint();
  expect(await fs.readFile(path.join(canonical, "out"), "utf8")).toBe("accepted ancestor");
  expect(await fs.readFile(path.join(canonical, "eligible-sibling.txt"), "utf8")).toBe(
    "independent guest change",
  );
  expect((await fs.stat(path.join(canonical, "empty-sibling"))).isDirectory()).toBe(true);
  await fs.mkdir(path.join(projection, "out/empty"));
  await prepared!.checkpoint();
  expect((await fs.stat(path.join(canonical, "out/empty"))).isDirectory()).toBe(true);
  await expectMissing(canonical, "out/image.bin");
  await fs.rm(path.join(projection, "out"), { recursive: true });
  await fs.writeFile(path.join(projection, "out"), "oversized replacement");
  await fs.truncate(path.join(projection, "out"), 64 * 1024 * 1024 + 1);
  await prepared!.checkpoint();
  expect((await fs.stat(path.join(canonical, "out/empty"))).isDirectory()).toBe(true);
  expect((await fs.stat(path.join(projection, "out"))).size).toBe(64 * 1024 * 1024 + 1);
}

export async function proveOversizedWorkspaceRecovery({
  owner,
  canonical,
  stateRoot,
  settled = false,
}: {
  owner: LocalWorkspaceOwner;
  canonical: string;
  stateRoot: string;
  settled?: boolean;
}) {
  const { cfg, prepareSandbox } = await prepareRecoverySandbox({ owner, canonical, stateRoot });
  const first = await prepareSandbox();
  expect(first).toBeDefined();
  const projection = first!.workspaceDir;
  const sourceText = "guest source remains recoverable\n";
  const oversizedBytes = 64 * 1024 * 1024 + 1;
  const readProjection = () => readLocalWorkspaceProjection(owner.worktree.id);
  const relativePath = ".artifacts/beta's build/package.tgz";
  const artifact = path.join(projection, relativePath);
  await fs.mkdir(path.dirname(artifact), { recursive: true });
  await fs.writeFile(artifact, "retained binary contents\n");
  await fs.truncate(artifact, oversizedBytes);
  await fs.writeFile(path.join(projection, "source.txt"), sourceText);
  if (settled) {
    await first!.checkpoint();
    expect(await readProjection()).toMatchObject({ pending_ref: null, pending_target: null });
    expect(await fs.readFile(path.join(canonical, "source.txt"), "utf8")).toBe(sourceText);
    await expect(fs.stat(path.join(canonical, relativePath))).rejects.toMatchObject({
      code: "ENOENT",
    });
  } else {
    await withLocalWorkspaceStore({ worktreeId: owner.worktree.id }, (store) =>
      store.update(store.get()!, {
        pending_ref: workerWorkspaceResultRef(randomUUID()),
        pending_target: "canonical",
      }),
    );
  }
  first![Symbol.dispose]();
  expect((await fs.stat(artifact)).size).toBe(oversizedBytes);
  expect(await fs.readFile(path.join(canonical, "source.txt"), "utf8")).toBe(
    settled ? sourceText : "original\n",
  );
  const { recoverLocalWorkspaceFile } = await import("./local-workspace-recovery.js");
  const recovery = {
    cfg,
    sessionKey: owner.sessionKey,
    path: relativePath,
    recoveryId: randomUUID(),
    assertCurrent: owner.assertCurrent,
  };
  const recover = (selectedPath = recovery.path) =>
    recoverLocalWorkspaceFile({ ...recovery, path: selectedPath });
  await expect(recover("../source.txt")).rejects.toThrow("unsafe path");
  await expect(recover("source.txt")).rejects.toThrow("already admitted");
  await fs.symlink(artifact, path.join(projection, "alias"));
  await expect(recover("alias")).rejects.toThrow();
  await fs.unlink(path.join(projection, "alias"));
  await fs.link(artifact, path.join(projection, "hardlink"));
  await expect(recover()).rejects.toThrow();
  await fs.unlink(path.join(projection, "hardlink"));
  const destination = path.join(
    stateRoot,
    "workspace-recovery",
    owner.worktree.id,
    recovery.recoveryId,
    relativePath,
  );
  await fs.mkdir(path.dirname(destination), { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    expect((await fs.stat(path.dirname(destination))).mode & 0o077).toBe(0);
  }
  await fs.writeFile(destination, "existing recovery contents");
  await expect(recover()).rejects.toThrow("Both file names exist");
  expect(await fs.readFile(destination, "utf8")).toBe("existing recovery contents");
  expect((await fs.stat(artifact)).size).toBe(oversizedBytes);
  await fs.unlink(destination);
  if (settled) {
    await fs.writeFile(path.join(projection, ".gitignore"), "dist/\n");
    const ignoredPath = "dist/cache.bin";
    const ignored = path.join(projection, ignoredPath);
    await fs.mkdir(path.dirname(ignored), { recursive: true });
    await fs.writeFile(ignored, "excluded build bytes\n");
    await fs.truncate(ignored, oversizedBytes);
    const ignoredHash = await fileDigest(ignored);
    const scan = await withLocalWorkspaceProjection(owner, (state) => state.inspectResult());
    expect(
      scan.kind === "scan" && scan.oversizedFiles?.some(([file]) => file === ignoredPath),
    ).toBe(false);
    const refusal = await recover(ignoredPath).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(await fileDigest(ignored)).toBe(ignoredHash);
    await expectMissing(
      stateRoot,
      path.join("workspace-recovery", owner.worktree.id, recovery.recoveryId, ignoredPath),
    );
    expect(refusal).toBeInstanceOf(Error);
    await fs.writeFile(path.join(projection, "small-new.txt"), "small");
    await expect(recover("small-new.txt")).rejects.toThrow("does not exceed");
    for (const patch of [
      { pending_ref: workerWorkspaceResultRef(randomUUID()), pending_target: null },
      { checkpoint_json: JSON.stringify({ kind: "scan" }) },
      { journal_json: "{}", journal_pack: new Uint8Array() },
    ]) {
      await withLocalWorkspaceStore({ worktreeId: owner.worktree.id }, (store) =>
        store.update(store.get()!, patch),
      );
      await expect(recover()).rejects.toThrow("existing receipts were preserved");
      expect((await fs.stat(artifact)).size).toBe(oversizedBytes);
      await expect(fs.stat(destination)).rejects.toMatchObject({ code: "ENOENT" });
      await withLocalWorkspaceStore({ worktreeId: owner.worktree.id }, (store) =>
        store.update(store.get()!, {
          pending_ref: null,
          pending_target: null,
          checkpoint_json: null,
          journal_json: null,
          journal_pack: null,
        }),
      );
    }
    const baseline = await withLocalWorkspaceProjection(owner, (state) => state.baselineDocument());
    const { workerWorkspaceResultStaging } = await import("./workspace-result-staging.js");
    const stagedResultRef = workerWorkspaceResultRef(randomUUID());
    await workerWorkspaceResultStaging.stageWorkerWorkspaceResult({
      root: owner.worktree.path,
      stagingRoot: projection,
      stagedResultRef,
      baseManifestRaw: baseline.rawManifest,
      baseManifestRef: baseline.manifestRef,
      currentManifestRaw: baseline.rawManifest,
      currentManifestRef: baseline.manifestRef,
      assertCurrent: owner.assertCurrent,
    });
    await withLocalWorkspaceStore({ worktreeId: owner.worktree.id }, (store) =>
      store.update(store.get()!, { pending_ref: stagedResultRef, pending_target: "canonical" }),
    );
    await expect(recover()).rejects.toThrow("existing receipts were preserved");
    expect((await fs.stat(artifact)).size).toBe(oversizedBytes);
    await expectMissing(stateRoot, path.relative(stateRoot, destination));
    await withLocalWorkspaceStore({ worktreeId: owner.worktree.id }, (store) =>
      store.update(store.get()!, { pending_ref: null, pending_target: null }),
    );
  }
  const { openOpenClawStateDatabase } = await import("../../state/openclaw-state-db.js");
  const { createWorkerSessionPlacementStore } = await import("./placement-store.js");
  const database = openOpenClawStateDatabase();
  const placements = createWorkerSessionPlacementStore({ database });
  const claim = await placements.claimTurn({
    agentId: owner.agentId,
    sessionKey: owner.sessionKey,
    sessionId: owner.sessionId,
    owner: { kind: "local" },
    claimId: randomUUID(),
    runId: randomUUID(),
  });
  const recovered = await recover();
  await placements.releaseTurn(claim);
  expect(recovered).toEqual({
    path: path.join(
      stateRoot,
      "workspace-recovery",
      owner.worktree.id,
      recovery.recoveryId,
      relativePath,
    ),
    bytes: oversizedBytes,
  });
  const originalBytes = Buffer.alloc(oversizedBytes);
  originalBytes.write("retained binary contents\n");
  expect((await fs.readFile(recovered.path)).equals(originalBytes)).toBe(true);
  expect(await recover()).toEqual(recovered);
  const relocated = recovered.path;
  await expect(fs.stat(artifact)).rejects.toMatchObject({ code: "ENOENT" });
  using resumed = await prepareSandbox();
  expect(resumed).toBeDefined();
  expect(await fs.readFile(path.join(canonical, "source.txt"), "utf8")).toBe(sourceText);
  expect((await fs.stat(relocated)).size).toBe(oversizedBytes);
  {
    await using recoveredFile = await fs.open(relocated, "r");
    const prefix = Buffer.alloc(25);
    await recoveredFile.read(prefix, 0, prefix.length, 0);
    expect(prefix.toString()).toBe("retained binary contents\n");
  }
  expect(await readProjection()).toMatchObject({
    pending_ref: null,
    pending_target: null,
  });
  if (settled) {
    await fs.writeFile(artifact, "retained local bytes during remote placement");
    await fs.truncate(artifact, oversizedBytes);
    await resumed!.checkpoint();
    const { advancePlacementFixtureToActive } = await import("./placement-test-fixtures.js");
    await advancePlacementFixtureToActive(
      placements,
      database,
      {
        agentId: owner.agentId,
        sessionKey: owner.sessionKey,
        sessionId: owner.sessionId,
        executionMode: "remote-exec",
      },
      { environmentId: randomUUID() },
    );
    const remoteRecovery = { ...recovery, recoveryId: randomUUID() };
    await expect(recoverLocalWorkspaceFile(remoteRecovery)).rejects.toThrow("placement");
    expect((await fs.stat(artifact)).size).toBe(oversizedBytes);
    await expectMissing(
      stateRoot,
      path.join("workspace-recovery", owner.worktree.id, remoteRecovery.recoveryId),
    );
    expect(await fileDigest(relocated)).toBe(
      createHash("sha256").update(originalBytes).digest("hex"),
    );
  }
}

export async function proveAggregateWorkspaceRecovery({
  owner,
  canonical,
  stateRoot,
}: {
  owner: LocalWorkspaceOwner;
  canonical: string;
  stateRoot: string;
}) {
  const { cfg, prepareSandbox } = await prepareRecoverySandbox({ owner, canonical, stateRoot });
  const { recoverLocalWorkspaceFile } = await import("./local-workspace-recovery.js");
  const admitted = "src/Existing/bin/input.txt";
  await fs.mkdir(path.join(canonical, "src/Existing/bin"), { recursive: true });
  await fs.writeFile(path.join(canonical, admitted), "original admitted input\n");
  await fs.writeFile(path.join(canonical, "src/Existing/Existing.csproj"), "<Project />\n");
  await requireGit(canonical, ["add", admitted, "src/Existing/Existing.csproj"]);
  const first = await prepareSandbox();
  const projection = first!.workspaceDir;
  // Real aggregate budget, individually valid files: no limit override can hide a staging bypass.
  // Use eligible output paths; .NET Debug/Release build directories are excluded.
  const artifactBytes = Math.ceil((768 * 1024 * 1024) / 13);
  const artifacts = Array.from(
    { length: 13 },
    (_, index) => "src/App/" + (index % 2 ? "obj" : "bin") + "/exports/output-" + index + ".dll",
  );
  const sourceText = "authored edit survives aggregate recovery\n";
  for (const relative of artifacts) {
    const file = path.join(projection, relative);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, "synthetic build output\n");
    await fs.truncate(file, artifactBytes);
  }
  await fs.writeFile(path.join(projection, "source.txt"), sourceText);
  await fs.writeFile(
    path.join(projection, "src/App/App.csproj"),
    '<Project Sdk="Microsoft.NET.Sdk" />\n',
  );
  await fs.mkdir(path.join(projection, "bin"));
  await fs.writeFile(path.join(projection, "bin/authored-script"), "authored executable\n");
  await fs.writeFile(path.join(projection, "src/App/bin/authored-tool"), "authored project tool\n");
  const omitted = path.join(projection, "unrelated-large.bin");
  await fs.writeFile(omitted, "uncopied file\n");
  await fs.truncate(omitted, 64 * 1024 * 1024 + 1);
  const failure = await first!.checkpoint().catch((error: unknown) => error);
  first![Symbol.dispose]();
  expect(failure).toBeInstanceOf(Error);
  expect(String(failure)).toContain("805306368 byte limit");
  expect(String(failure)).toContain("openclaw sandbox recover");
  const pending = (await readLocalWorkspaceProjection(owner.worktree.id))!.pending_ref;
  {
    using repair = await prepareSandbox();
    expect(repair?.workspaceDir).toBe(projection);
    expect((await readLocalWorkspaceProjection(owner.worktree.id))!.rejectedResult).toBeDefined();
  }
  expect((await readLocalWorkspaceProjection(owner.worktree.id))!.pending_ref).toBe(pending);
  expect(await fs.readFile(path.join(canonical, "source.txt"), "utf8")).toBe("original\n");
  const recovery = {
    cfg,
    sessionKey: owner.sessionKey,
    path: artifacts[0]!,
    recoveryId: randomUUID(),
    assertCurrent: owner.assertCurrent,
  };
  await expect(recoverLocalWorkspaceFile({ ...recovery, path: "source.txt" })).rejects.toThrow(
    "already admitted",
  );
  await expect(recoverLocalWorkspaceFile({ ...recovery, path: admitted })).rejects.toThrow(
    "already admitted",
  );
  const recovered = await recoverLocalWorkspaceFile(recovery).catch((error: unknown) => {
    throw new Error("Aggregate file relocation failed", { cause: error });
  });
  expect(recovered.bytes).toBe(artifactBytes);
  await expect(
    recoverLocalWorkspaceFile({ ...recovery, path: artifacts[1]!, recoveryId: randomUUID() }),
  ).rejects.toThrow("no aggregate overflow");
  expect((await readLocalWorkspaceProjection(owner.worktree.id))!.pending_ref).toBe(pending);
  expect(await recoverLocalWorkspaceFile(recovery)).toEqual(recovered);
  await expect(fs.stat(path.join(projection, artifacts[0]!))).rejects.toMatchObject({
    code: "ENOENT",
  });
  using resumed = await prepareSandbox().catch((error: unknown) => {
    throw new Error("Preparation after aggregate relocation failed", { cause: error });
  });
  expect(resumed).toBeDefined();
  await resumed!.checkpoint();
  expect(await fs.readFile(path.join(canonical, "source.txt"), "utf8")).toBe(sourceText);
  expect(await fs.readFile(path.join(canonical, "bin/authored-script"), "utf8")).toBe(
    "authored executable\n",
  );
  expect(await fs.readFile(path.join(canonical, admitted), "utf8")).toBe(
    "original admitted input\n",
  );
  expect(await fs.readFile(path.join(canonical, "src/App/bin/authored-tool"), "utf8")).toBe(
    "authored project tool\n",
  );
  for (const relative of artifacts.slice(1)) {
    expect((await fs.stat(path.join(canonical, relative))).size).toBe(artifactBytes);
  }
  expect((await fs.stat(omitted)).size).toBe(64 * 1024 * 1024 + 1);
  await expectMissing(canonical, "unrelated-large.bin");
  expect((await fs.stat(recovered.path)).size).toBe(artifactBytes);
  const originalBytes = Buffer.alloc(artifactBytes);
  originalBytes.write("synthetic build output\n");
  expect((await fs.readFile(recovered.path)).equals(originalBytes)).toBe(true);
  expect(await readLocalWorkspaceProjection(owner.worktree.id)).toMatchObject({
    pending_ref: null,
    pending_target: null,
  });
}

export async function proveAcceptedInventoryRecovery(
  owner: LocalWorkspaceOwner,
  retainedMembership: boolean,
) {
  const canonical = owner.worktree.path;
  const prepare = () => withLocalWorkspaceProjection(owner, (state) => state.prepare());
  const synchronize = () =>
    withLocalWorkspaceProjection(owner, (state) => state.synchronize("canonical"));
  const readProjection = () => readLocalWorkspaceProjection(owner.worktree.id);
  const git = (root: string, ...args: string[]) => requireGit(root, args);
  const projection = await prepare();
  const attachmentDirectory = stagedInputDirectory(randomUUID());
  const acceptedFiles = new Map([
    ["media/review/patch.txt", "accepted patch\n"],
    ["media/review/note.txt", "accepted verification\n"],
    ["skills/accepted.txt", "accepted skill\n"],
    [`${attachmentDirectory}/.gitignore`, STAGED_INPUT_GITIGNORE],
    [`${attachmentDirectory}/node_modules/input.txt`, "accepted attachment\n"],
  ]);
  for (const [relative, contents] of acceptedFiles) {
    await fs.mkdir(path.dirname(path.join(projection, relative)), { recursive: true });
    await writeText(projection, relative, contents);
  }
  await fs.mkdir(path.join(projection, "skills/accepted-empty"), { recursive: true });
  await synchronize();
  const saved = (await readProjection())!;
  expect(saved).toMatchObject({
    baseline_json: null,
    checkpoint_json: null,
    pending_ref: null,
    pending_target: null,
    journal_json: null,
  });
  expect(await git(canonical, "ls-files")).not.toContain("media/");
  const original = await withLocalWorkspaceProjection(owner, (state) => state.baselineDocument());
  await closeOpenClawStateDatabaseAsync();
  {
    using db = new DatabaseSync(resolveOpenClawStateSqlitePath());
    const records = decodeLocalWorkspaceTree(readLocalWorkspaceTree(db, saved.tree_root_digest!));
    const child = records.get("media/review")!.children!;
    const missing = records.get(child)!.treeRef;
    expect(
      db
        .prepare("DELETE FROM local_workspace_tree_packs WHERE tree_digest = ?")
        .run(localWorkspaceDigestBytes(missing)).changes,
    ).toBe(1);
  }
  const partial = "media/review/fingerprint.txt";
  await writeText(projection, partial, "partial fingerprint\n");
  if (retainedMembership) {
    await fs.unlink(path.join(projection, "skills/accepted.txt"));
    for (const directory of [canonical, projection]) {
      await fs.mkdir(path.join(directory, "skills/accepted-empty/node_modules"));
      await writeText(directory, "skills/accepted-empty/node_modules/cache.txt", "local cache\n");
    }
  }
  const recovered = await withLocalWorkspaceProjection(owner, (state) => state.baselineDocument());
  expect(recovered).toEqual(original);
  expect(await readProjection()).toMatchObject({
    baseline_ref: saved.baseline_ref,
    tree_root_digest: saved.tree_root_digest,
    source_paths_digest: saved.source_paths_digest,
  });
  await expectMissing(canonical, partial);
  await expectText(projection, partial, "partial fingerprint\n");
  for (const [relative, contents] of acceptedFiles) {
    await expectText(canonical, relative, contents);
    if (retainedMembership && relative === "skills/accepted.txt") {
      await expectMissing(projection, relative);
    } else {
      await expectText(projection, relative, contents);
    }
  }
  await expect(
    withLocalWorkspaceProjection(
      {
        ...owner,
        assertCurrent: () => {
          throw new Error("revoked");
        },
      },
      (state) => state.prepare(),
    ),
  ).rejects.toThrow("revoked");
  await expectMissing(canonical, partial);
  await prepare();
  await expectText(canonical, partial, "partial fingerprint\n");
  await writeText(projection, partial, "completed fingerprint\n");
  await synchronize();
  await expectText(canonical, partial, "completed fingerprint\n");
  if (retainedMembership) {
    await expectMissing(canonical, "skills/accepted.txt");
    expect((await fs.stat(path.join(canonical, "skills/accepted-empty"))).isDirectory()).toBe(true);
  }
  await expectMissing(projection, ".env.local");
}

export async function proveUnsafePathWorkspaceRecovery(
  owner: LocalWorkspaceOwner,
  setRevoked: (value: boolean) => void,
) {
  const canonical = owner.worktree.path;
  const prepare = () => withLocalWorkspaceProjection(owner, (state) => state.prepare());
  const synchronize = () =>
    withLocalWorkspaceProjection(owner, (state) => state.synchronize("canonical"));
  const readProjection = () => readLocalWorkspaceProjection(owner.worktree.id);
  const projection = await prepare();
  const rejected = path.join(projection, "legacy\\notes.txt");
  const corrected = path.join(projection, "legacy-notes.txt");
  const accepted = (await readProjection())!;
  await fs.writeFile(rejected, "retained sample\n");
  await fs.chmod(rejected, 0o644);
  await writeText(projection, "report.md", "retained report\n");
  try {
    await expect(synchronize()).rejects.toThrow("manifest contains an unsafe path");
    const pending = (await readProjection())!;
    expect(pending.pending_target).toBe("canonical");
    expect(pending.pending_ref).toBeTruthy();
    await writeText(canonical, "source.txt", "accepted human edit\n");

    expect(await prepare()).toBe(projection);
    expect(await readProjection()).toMatchObject({
      baseline_ref: accepted.baseline_ref,
      pending_ref: pending.pending_ref,
      pending_target: "canonical",
      journal_json: null,
    });
    await expectText(projection, "source.txt", "original\n");
    await expectText(canonical, "source.txt", "accepted human edit\n");
    await expect(synchronize()).rejects.toThrow("manifest contains an unsafe path");
    await expectMissing(canonical, "report.md");
    await expect(
      withLocalWorkspaceProjection({ ...owner, sessionId: randomUUID() }, (state) =>
        state.prepare(),
      ),
    ).rejects.toThrow("different session incarnation");
    setRevoked(true);
    await expect(prepare()).rejects.toThrow("revoked");
    setRevoked(false);

    await fs.rename(rejected, corrected);
    await synchronize();
    await expectText(canonical, "legacy-notes.txt", "retained sample\n");
    await expectText(canonical, "report.md", "retained report\n");
    await expectText(canonical, "source.txt", "accepted human edit\n");
    expect((await fs.stat(corrected)).mode & 0o777).toBe(0o644);
    expect((await readProjection())!.pending_ref).toBeNull();
    await prepare();
    await expectText(projection, "source.txt", "accepted human edit\n");
    await expectText(canonical, "source.txt", "accepted human edit\n");
  } finally {
    setRevoked(false);
    if (existsSync(rejected)) {
      await fs.rename(rejected, corrected);
    }
    await synchronize();
  }
}

export async function proveUnsafePathWorkspaceCollision(owner: LocalWorkspaceOwner) {
  const canonical = owner.worktree.path;
  const prepare = () => withLocalWorkspaceProjection(owner, (state) => state.prepare());
  const synchronize = () =>
    withLocalWorkspaceProjection(owner, (state) => state.synchronize("canonical"));
  const readProjection = () => readLocalWorkspaceProjection(owner.worktree.id);
  const projection = await prepare();
  const rejected = path.join(projection, "legacy\\notes.txt");
  const corrected = path.join(projection, "notes.txt");
  await fs.writeFile(rejected, "guest sample\n");
  try {
    await expect(synchronize()).rejects.toThrow("manifest contains an unsafe path");
    await writeText(canonical, "notes.txt", "human sample\n");
    expect(await prepare()).toBe(projection);
    await fs.rename(rejected, corrected);
    await expect(synchronize()).rejects.toThrow("conflict");
    await expect(prepare()).rejects.toThrow("conflict");
    await expectText(canonical, "notes.txt", "human sample\n");
    await expectText(projection, "notes.txt", "guest sample\n");
    expect((await readProjection())!.pending_ref).toBeTruthy();
  } finally {
    if (existsSync(rejected)) {
      await fs.rename(rejected, corrected);
    }
    await fs.rm(path.join(canonical, "notes.txt"), { force: true });
    await synchronize();
  }
}
