import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, vi } from "vitest";
import { createDeferred, withinTest } from "../../../test/helpers/promise.js";
import { createEnteredGate } from "../../agents/entered-gate.test-support.js";
import { requireGit } from "../../agents/worktrees/git.js";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import { sha256File } from "../../infra/directory-durability.js";
import { stagedInputDirectory, STAGED_INPUT_GITIGNORE } from "../../media/staged-inputs.js";
import { closeOpenClawStateDatabaseAsync } from "../../state/openclaw-state-db.js";
import { resolveOpenClawStateSqlitePath } from "../../state/openclaw-state-db.paths.js";
import { decodeLocalWorkspaceTree, localWorkspaceDigestBytes } from "./local-workspace-cas.js";
import { readLocalWorkspaceTree } from "./local-workspace-cas.kernel.js";
import {
  checkpointLocalWorkspace,
  withLocalWorkspaceProjection,
} from "./local-workspace-projection.js";
import { withLocalWorkspaceStore } from "./local-workspace-store.js";
import { readLocalWorkspaceProjection } from "./local-workspace-store.test-support.js";
import type { LocalWorkspaceOwner } from "./local-workspace-types.js";
import { WORKSPACE_HISTORY_NOTE_TRANSCRIPT_TYPE } from "./workspace-conflicts.js";
import { MAX_WORKSPACE_INVENTORY_TOTAL_BYTES } from "./workspace-inventory-limits.js";
import { workerWorkspaceResultRef } from "./workspace-result-staging.js";

type WorkspaceRecoveryFixture = {
  owner: LocalWorkspaceOwner;
  canonical: string;
  stateRoot: string;
};

const oversizedBytes = 64 * 1024 * 1024 + 1;

async function writeOversizedFile(file: string, content: string) {
  await fs.writeFile(file, content);
  await fs.truncate(file, oversizedBytes);
}

const fileDigest = async (file: string) => (await sha256File(file)).digest;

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

async function prepareRecoverySandbox({ owner, canonical, stateRoot }: WorkspaceRecoveryFixture) {
  const { prepareLocalSandboxWorkspace } = await import("../../agents/sandbox/local-workspace.js");
  const { resolveSandboxConfigForAgent } = await import("../../agents/sandbox/config.js");
  const { replaceSessionEntry, readLatestSessionTranscriptReport } =
    await import("../../config/sessions/session-accessor.js");
  const cfg = {
    worktreeAcceleration: false,
    session: { store: path.join(stateRoot, "sessions.json") },
  };
  setRuntimeConfigSnapshot(cfg);
  const scope = {
    agentId: owner.agentId,
    sessionKey: owner.sessionKey,
    sessionId: owner.sessionId,
    storePath: cfg.session.store,
  };
  await replaceSessionEntry(scope, {
    sessionId: owner.sessionId,
    updatedAt: 1,
    worktree: {
      id: owner.worktree.id,
      branch: owner.worktree.branch,
      repoRoot: owner.worktree.repoRoot,
    },
  });
  const prepareSandbox = () =>
    prepareLocalSandboxWorkspace({
      cfg,
      agentId: owner.agentId,
      sessionKey: owner.sessionKey,
      workspaceDir: canonical,
      sandbox: resolveSandboxConfigForAgent(cfg, owner.agentId),
    });
  const readNotice = () =>
    readLatestSessionTranscriptReport(scope, [WORKSPACE_HISTORY_NOTE_TRANSCRIPT_TYPE]);
  return { cfg, scope, prepareSandbox, readNotice };
}

const guestSourceText = "guest source remains recoverable\n";
const artifactPath = ".artifacts/beta's build/package.tgz";

async function prepareOversizedArtifact(fixture: WorkspaceRecoveryFixture) {
  const sandbox = await prepareRecoverySandbox(fixture);
  const first = await sandbox.prepareSandbox();
  expect(first).toBeDefined();
  const projection = first!.workspaceDir;
  const artifact = path.join(projection, artifactPath);
  await fs.mkdir(path.dirname(artifact), { recursive: true });
  await writeOversizedFile(artifact, "retained binary contents\n");
  const readProjection = () => readLocalWorkspaceProjection(fixture.owner.worktree.id);
  return { ...sandbox, first, projection, artifact, readProjection };
}

async function observeWorkspaceNotice(owner: LocalWorkspaceOwner) {
  const sessions = await import("../../config/sessions/session-accessor.js");
  const append = sessions.appendSessionTranscriptReport;
  const written = createDeferred<ReturnType<typeof append>>();
  const spy = vi.spyOn(sessions, "appendSessionTranscriptReport").mockImplementation((...args) => {
    const result = append(...args);
    const [target, report] = args;
    if (
      target.sessionId === owner.sessionId &&
      report.kind === "custom" &&
      report.customTypes.includes(WORKSPACE_HISTORY_NOTE_TRANSCRIPT_TYPE)
    ) {
      written.resolve(result);
    }
    return result;
  });
  return {
    async wait(signal: AbortSignal) {
      expect((await withinTest(written.promise, signal)).ok).toBe(true);
    },
    [Symbol.dispose]() {
      spy.mockRestore();
    },
  };
}

export async function proveOversizedWorkspaceOmission(
  fixture: WorkspaceRecoveryFixture,
  signal: AbortSignal,
) {
  const { owner, canonical } = fixture;
  const { cfg, prepareSandbox, readNotice, first, projection, artifact, readProjection } =
    await prepareOversizedArtifact(fixture);
  const originalHash = await fileDigest(artifact);
  const eligible = path.join(projection, "exact-limit.bin");
  await fs.writeFile(eligible, "at the limit");
  await fs.truncate(eligible, oversizedBytes - 1);
  async function checkpointWithNotice(workspace: NonNullable<typeof first>) {
    using notice = await observeWorkspaceNotice(owner);
    await workspace.checkpoint();
    await notice.wait(signal);
  }
  await checkpointWithNotice(first!);
  expect(await readProjection()).toMatchObject({ pending_ref: null, pending_target: null });
  expect(await fileDigest(path.join(canonical, "exact-limit.bin"))).toBe(
    await fileDigest(eligible),
  );
  const expectNotice = async (detail: string) => {
    const notice = await readNotice();
    expect(notice.ok && notice.value?.content).toContain(artifactPath);
    expect(notice.ok && notice.value?.content).toContain(detail);
  };
  await expectNotice("64 MiB");
  const quiescence = await import("../../agents/sandbox/local-workspace-quiescence.js");
  using pause = vi.spyOn(quiescence, "quiesceLocalWorkspace");
  using reused = await prepareSandbox();
  expect(reused?.workspaceDir).toBe(projection);
  expect(pause).not.toHaveBeenCalled();
  const retire = vi.fn();
  await expect(
    withLocalWorkspaceProjection(owner, (state) => state.expire(retire)),
  ).rejects.toThrow("unaccepted edits");
  expect(retire).not.toHaveBeenCalled();
  await expect(
    withLocalWorkspaceProjection(owner, (state) => state.archiveSnapshot("HEAD")),
  ).rejects.toThrow("changed before archive");
  expect(await fileDigest(artifact)).toBe(originalHash);
  const { recoverLocalWorkspaceFile } = await import("./local-workspace-recovery.js");
  await fs.truncate(eligible, oversizedBytes);
  await expect(
    recoverLocalWorkspaceFile({
      cfg,
      sessionKey: owner.sessionKey,
      path: "exact-limit.bin",
      recoveryId: randomUUID(),
      assertCurrent: owner.assertCurrent,
    }),
  ).rejects.toThrow("already admitted");
  await fs.unlink(eligible);
  await writeText(projection, "source.txt", guestSourceText);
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
  await expectMissing(canonical, "exact-limit.bin");
  await expectText(canonical, "source.txt", guestSourceText);
  expect((await fs.stat(artifact)).size).toBe(oversizedBytes);
  await expectMissing(canonical, artifactPath);
  expect(await readProjection()).toMatchObject({ pending_ref: null, pending_target: null });
  const source = path.join(projection, "source.txt");
  await fs.truncate(source, oversizedBytes);
  const sourceHash = await fileDigest(source);
  await writeText(projection, "next.txt", "next command\n");
  await checkpointWithNotice(resumed!);
  await expectText(canonical, "source.txt", guestSourceText);
  await expectText(canonical, "next.txt", "next command\n");
  expect(await fileDigest(source)).toBe(sourceHash);
  expect(await fileDigest(artifact)).toBe(originalHash);
  await expectNotice("source.txt");
  await fs.writeFile(source, "small again\n");
  await fs.writeFile(artifact, "small artifact\n");
  await resumed!.checkpoint();
  await expectText(canonical, "source.txt", "small again\n");
  await expectText(canonical, artifactPath, "small artifact\n");
  expect(await readProjection()).toMatchObject({ pending_ref: null, pending_target: null });
  await fs.truncate(source, oversizedBytes);
  await resumed!.checkpoint();
  await writeText(canonical, "source.txt", "concurrent canonical edit\n");
  await expect(prepareSandbox()).rejects.toThrow("conflict");
  expect((await fs.stat(source)).size).toBe(oversizedBytes);
  await expectText(canonical, "source.txt", "concurrent canonical edit\n");
  await fs.writeFile(source, "concurrent canonical edit\n");
  using resolved = await prepareSandbox();
  expect(resolved).toBeDefined();
  expect(await readProjection()).toMatchObject({ pending_ref: null, pending_target: null });
}

export async function provePublicationWorkspaceOmission(fixture: WorkspaceRecoveryFixture) {
  const { owner, canonical } = fixture;
  const { prepareSandbox } = await prepareRecoverySandbox(fixture);
  using prepared = await prepareSandbox();
  const projection = prepared!.workspaceDir;
  await requireGit(owner.worktree.repoRoot, ["config", "--unset-all", "credential.helper"]);
  const artifact = path.join(projection, "new-large.bin");
  await writeOversizedFile(artifact, "retained publication output");
  const source = path.join(projection, "source.txt");
  await fs.truncate(source, oversizedBytes);
  const digest = await fileDigest(source);
  await writeText(projection, "small-sibling.txt", "publication sibling\n");
  const { captureGitHubPublicationWorkspaceSnapshot } =
    await import("../github-publication-git-transport.js");
  await expect(
    captureGitHubPublicationWorkspaceSnapshot({
      cwd: canonical,
      assertCurrent: owner.assertCurrent,
    }),
  ).rejects.toThrow("64 MiB");
  await expectText(canonical, "source.txt", "original\n");
  await expectMissing(canonical, "small-sibling.txt");
  await expectMissing(canonical, "new-large.bin");
  expect(await fileDigest(source)).toBe(digest);
  const { withSettledLocalWorkspace } = await import("./local-workspace-projection.js");
  const archive = vi.fn(async () => true);
  await expect(
    withSettledLocalWorkspace(
      { worktree: owner.worktree, assertCurrent: owner.assertCurrent, retireRuntime: "archive" },
      archive,
    ),
  ).rejects.toThrow("64 MiB");
  expect(archive).not.toHaveBeenCalled();
  expect(await fileDigest(source)).toBe(digest);
  await fs.writeFile(source, "small again\n");
  await fs.writeFile(artifact, "small artifact\n");
  await prepared!.checkpoint();
}

export async function proveRecurrentWorkspaceOmission(
  fixture: WorkspaceRecoveryFixture,
  signal: AbortSignal,
) {
  const { scope, prepareSandbox } = await prepareRecoverySandbox(fixture);
  const sessions = await import("../../config/sessions/session-accessor.js");
  const { isRecord } = await import("@openclaw/normalization-core/record-coerce");
  const readNotices = async () =>
    (await sessions.loadTranscriptEvents(scope)).filter(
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
  await fs.truncate(source, oversizedBytes);
  const reportNote = vi
    .fn<NonNullable<LocalWorkspaceOwner["reportNote"]>>()
    .mockRejectedValue(new Error("notice unavailable"));
  await writeText(projection, "saved.txt", "saved");
  await checkpointLocalWorkspace({ ...fixture.owner, reportNote });
  expect(reportNote).toHaveBeenCalledOnce();
  await expectText(fixture.canonical, "saved.txt", "saved");
  {
    using notice = await observeWorkspaceNotice(fixture.owner);
    await first!.checkpoint();
    await notice.wait(signal);
  }
  const firstNotices = await readNotices();
  expect(firstNotices).toMatchObject([{ content: expect.stringContaining("source.txt") }]);
  first![Symbol.dispose]();
  using prepared = await prepareSandbox();
  expect(await readNotices()).toEqual(firstNotices);
  const writes = await import("../../config/sessions/session-accessor.sqlite-scope.js");
  const { prepareSqliteScope, runExclusiveSqliteSessionWrite } = writes;
  const gate = createEnteredGate();
  const queued = createDeferred();
  using regrown = await observeWorkspaceNotice(fixture.owner);
  const holder = runExclusiveSqliteSessionWrite(
    await prepareSqliteScope(scope),
    gate.wait,
    "session.transcript.batch",
  );
  try {
    await withinTest(gate.entered, signal);
    await withinTest(prepared!.checkpoint(), signal);
    await fs.writeFile(source, original);
    await withinTest(prepared!.checkpoint(), signal);
    expect(await readNotices()).toEqual(firstNotices);
    using _ = { [Symbol.dispose]: prepared!.retain() };
    prepared![Symbol.dispose]();
    await fs.truncate(source, oversizedBytes);
    await writeText(projection, "saved.txt", "second edit");
    using lookups = vi.spyOn(sessions, "readLatestSessionTranscriptReport");
    using writer = vi.spyOn(writes, "runExclusiveSqliteSessionWrite");
    writer.mockImplementation((...args) => {
      const result = runExclusiveSqliteSessionWrite(...args);
      if (args[2] === "session.transcript.report") {
        queued.resolve();
      }
      return result;
    });
    await withinTest(Promise.all([prepared!.checkpoint(), queued.promise]), signal);
    await withinTest(prepared!.checkpoint(), signal);
    expect(lookups).toHaveBeenCalledTimes(1);
    await withLocalWorkspaceStore(
      { worktreeId: fixture.owner.worktree.id, signal },
      async (store) => {
        expect(store.get()?.pending_ref).toBeNull();
        await expectText(fixture.canonical, "saved.txt", "second edit");
      },
    );
  } finally {
    gate.release();
    await holder;
  }
  await regrown.wait(signal);
  expect(await readNotices()).toMatchObject([
    ...firstNotices,
    { content: expect.stringContaining("source.txt") },
  ]);
}

export async function proveHostWorkspaceOmission(fixture: WorkspaceRecoveryFixture) {
  const { canonical } = fixture;
  const { prepareSandbox } = await prepareRecoverySandbox(fixture);
  await writeText(canonical, "out", "accepted ancestor");
  await requireGit(canonical, ["add", "out"]);
  const initial = await prepareSandbox();
  const projection = initial!.workspaceDir;
  initial![Symbol.dispose]();
  await fs.rm(path.join(canonical, "out"));
  await fs.mkdir(path.join(canonical, "out"));
  const large = path.join(canonical, "out/image.bin");
  await writeOversizedFile(large, "host retained");
  const digest = await fileDigest(large);
  await requireGit(canonical, ["add", "out"]);
  await writeText(canonical, "source.txt", "eligible host edit");
  await requireGit(canonical, ["add", "source.txt"]);
  await expect(prepareSandbox()).rejects.toThrow("64 MiB");
  await expectText(projection, "out", "accepted ancestor");
  await expectText(projection, "source.txt", "original\n");
  expect(await fileDigest(large)).toBe(digest);
  await fs.rm(path.join(canonical, "out"), { recursive: true });
  await writeText(canonical, "out", "accepted ancestor");
  await requireGit(canonical, ["add", "out"]);
  using prepared = await prepareSandbox();
  await expectText(projection, "source.txt", "eligible host edit");
  await fs.rm(path.join(projection, "out"));
  await fs.mkdir(path.join(projection, "out"));
  await writeOversizedFile(path.join(projection, "out/image.bin"), "guest retained");
  await fs.mkdir(path.join(projection, "empty-sibling"), { recursive: true });
  await writeText(projection, "eligible-sibling.txt", "independent guest change");
  await prepared!.checkpoint();
  await expectText(canonical, "out", "accepted ancestor");
  await expectText(canonical, "eligible-sibling.txt", "independent guest change");
  expect((await fs.stat(path.join(canonical, "empty-sibling"))).isDirectory()).toBe(true);
  await fs.mkdir(path.join(projection, "out/empty"));
  await prepared!.checkpoint();
  expect((await fs.stat(path.join(canonical, "out/empty"))).isDirectory()).toBe(true);
  await expectMissing(canonical, "out/image.bin");
  await fs.rm(path.join(projection, "out"), { recursive: true });
  await writeOversizedFile(path.join(projection, "out"), "oversized replacement");
  await prepared!.checkpoint();
  expect((await fs.stat(path.join(canonical, "out/empty"))).isDirectory()).toBe(true);
  expect((await fs.stat(path.join(projection, "out"))).size).toBe(oversizedBytes);
}

export async function proveOversizedWorkspaceRecovery(
  fixture: WorkspaceRecoveryFixture & { settled: boolean },
) {
  const { owner, canonical, stateRoot, settled } = fixture;
  const { cfg, prepareSandbox, first, projection, artifact, readProjection } =
    await prepareOversizedArtifact(fixture);
  await writeText(projection, "source.txt", guestSourceText);
  if (settled) {
    await first!.checkpoint();
    expect(await readProjection()).toMatchObject({ pending_ref: null, pending_target: null });
    await expectMissing(canonical, artifactPath);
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
  await expectText(canonical, "source.txt", settled ? guestSourceText : "original\n");
  const { recoverLocalWorkspaceFile } = await import("./local-workspace-recovery.js");
  const recovery = {
    cfg,
    sessionKey: owner.sessionKey,
    path: artifactPath,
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
    artifactPath,
  );
  {
    await writeText(projection, ".gitignore", "dist/\n");
    const ignoredPath = "dist/cache.bin";
    const ignored = path.join(projection, ignoredPath);
    await fs.mkdir(path.dirname(ignored), { recursive: true });
    await writeOversizedFile(ignored, "excluded build bytes\n");
    const ignoredHash = await fileDigest(ignored);
    await expect(recover(ignoredPath)).rejects.toThrow("currently left out");
    expect(await fileDigest(ignored)).toBe(ignoredHash);
    await expectMissing(
      stateRoot,
      path.join("workspace-recovery", owner.worktree.id, recovery.recoveryId, ignoredPath),
    );
  }
  if (settled) {
    await writeText(projection, "small-new.txt", "small");
    await expect(recover("small-new.txt")).rejects.toThrow("does not exceed");
    await withLocalWorkspaceStore({ worktreeId: owner.worktree.id }, (store) =>
      store.update(store.get()!, {
        pending_ref: workerWorkspaceResultRef(randomUUID()),
        pending_target: null,
      }),
    );
    await expect(recover()).rejects.toThrow("existing receipts were preserved");
    await expectMissing(stateRoot, path.relative(stateRoot, destination));
    await withLocalWorkspaceStore({ worktreeId: owner.worktree.id }, (store) =>
      store.update(store.get()!, { pending_ref: null }),
    );
  } else {
    const growing = path.join(projection, "growing.bin");
    await writeOversizedFile(growing, "retained output");
    await fs.truncate(growing, MAX_WORKSPACE_INVENTORY_TOTAL_BYTES + 1);
    const moved = await recover("growing.bin");
    expect((await fs.stat(moved.path)).size).toBe(MAX_WORKSPACE_INVENTORY_TOTAL_BYTES + 1);
    await expectMissing(projection, "growing.bin");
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
  expect(recovered).toEqual({ path: destination, bytes: oversizedBytes });
  const originalBytes = Buffer.alloc(oversizedBytes);
  originalBytes.write("retained binary contents\n");
  expect((await fs.readFile(recovered.path)).equals(originalBytes)).toBe(true);
  expect(await recover()).toEqual(recovered);
  const relocated = recovered.path;
  await expect(fs.stat(artifact)).rejects.toMatchObject({ code: "ENOENT" });
  using resumed = await prepareSandbox();
  expect(resumed).toBeDefined();
  await expectText(canonical, "source.txt", guestSourceText);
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
    await writeOversizedFile(artifact, "retained local bytes during remote placement");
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

export async function proveAggregateWorkspaceRecovery(fixture: WorkspaceRecoveryFixture) {
  const { owner, canonical } = fixture;
  const { cfg, prepareSandbox } = await prepareRecoverySandbox(fixture);
  const { recoverLocalWorkspaceFile } = await import("./local-workspace-recovery.js");
  const admitted = "src/Existing/bin/input.txt";
  await fs.mkdir(path.join(canonical, "src/Existing/bin"), { recursive: true });
  await fs.writeFile(path.join(canonical, admitted), "original admitted input\n");
  await fs.writeFile(path.join(canonical, "src/Existing/Existing.csproj"), "<Project />\n");
  await requireGit(canonical, ["add", admitted, "src/Existing/Existing.csproj"]);
  const first = await prepareSandbox();
  expect(first!.unsaved).toBe(false);
  const projection = first!.workspaceDir;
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
  await writeOversizedFile(omitted, "uncopied file\n");
  const failure = await first!.checkpoint().catch((error: unknown) => error);
  first![Symbol.dispose]();
  expect(failure).toBeInstanceOf(Error);
  expect(String(failure)).toContain("805306368 byte limit");
  expect(String(failure)).toContain("openclaw sandbox recover");
  const pending = (await readLocalWorkspaceProjection(owner.worktree.id))!.pending_ref;
  {
    using repair = await prepareSandbox();
    expect(repair?.workspaceDir).toBe(projection);
    expect(repair?.unsaved).toBe(true);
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
  await writeText(projection, ".gitignore", "dist/\n");
  await fs.mkdir(path.join(projection, "dist"));
  await writeText(projection, "dist/cache.bin", "excluded");
  await expect(recoverLocalWorkspaceFile({ ...recovery, path: "dist/cache.bin" })).rejects.toThrow(
    "no aggregate overflow",
  );
  await expectText(projection, "dist/cache.bin", "excluded");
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
  expect((await fs.stat(omitted)).size).toBe(oversizedBytes);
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
  await writeOversizedFile(rejected, "retained sample\n");
  await expect(checkpointLocalWorkspace(owner)).rejects.toThrow("Rename invalid paths");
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

export async function proveLocalWorkspaceNoteOwner(fixture: WorkspaceRecoveryFixture) {
  const { owner, canonical } = fixture;
  const { cfg, scope, readNotice } = await prepareRecoverySandbox(fixture);
  const { resolveLocalWorkspaceOwner } = await import("./local-workspace-projection.js");
  const { loadTranscriptEvents, patchSessionEntryCore } =
    await import("../../config/sessions/session-accessor.js");
  const { withSessionTranscriptWriteAssertion } =
    await import("../../config/sessions/transcript-write-context.js");
  const resolveOwner = () =>
    resolveLocalWorkspaceOwner({
      cfg,
      agentId: owner.agentId,
      sessionKey: owner.sessionKey,
      workspaceDir: canonical,
    });
  using selected = await resolveOwner();
  expect(selected).toBeDefined();
  const secret = ["sk", "proj-recovery-abcdefghijklmnopqrstuvwxyz"].join("-");
  await selected!.reportNote!(
    `Skipped files:\n- downloads/${secret}\n- outputs/visible.bin`,
    "first",
  );
  const report = await readNotice();
  expect(report.ok).toBe(true);
  expect(JSON.stringify(report)).not.toContain(secret);
  expect(report.ok && report.value?.content).toContain("\n- outputs/visible.bin");
  await patchSessionEntryCore(scope, () => ({ activeWriterRunId: "replacement-writer" }));
  const before = await loadTranscriptEvents(scope);
  await expect(
    withSessionTranscriptWriteAssertion(
      {
        ...scope,
        expectedWriterRunId: "replacement-writer",
        expectedOwner: {
          lifecycleRevision: undefined,
          activeWriterRunId: "replacement-writer",
        },
      },
      () => {},
      () => selected!.reportNote!("stale writer must not append", "stale"),
    ),
  ).rejects.toThrow("writer claim changed");
  expect(await loadTranscriptEvents(scope)).toEqual(before);
  using current = await resolveOwner();
  await current!.reportNote!("current writer may append", "current");
  expect(await readNotice()).toMatchObject({
    ok: true,
    value: { content: "current writer may append" },
  });
}
