import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { isWorkerGitInspectionCommand } from "../../worker/workspace-git-policy.js";
import {
  manifestCaptureOutput,
  seedNodeWorkspaceRepositories,
  unchangedWorkspaceUpload,
  workspaceActions,
  workspaceCommandResult,
  workspaceSnapshot,
  workspaceTransfer,
} from "./node-worker-tunnel.test-support.js";
import { memoryWorkspaceJournal } from "./tunnel.test-support.js";
import { captureWorkspaceManifest } from "./workspace-manifest-worker.js";

const temporary = useAutoCleanupTempDirTracker(afterEach);

it.each([
  { supported: false, failUpload: true, workerCommit: false, inspection: true, headMoved: false },
  { supported: true, failUpload: true, workerCommit: false, inspection: true, headMoved: false },
  { supported: true, failUpload: false, workerCommit: false, inspection: true, headMoved: false },
  { supported: true, failUpload: false, workerCommit: false, inspection: true, headMoved: true },
  { supported: true, failUpload: false, workerCommit: false, inspection: false, headMoved: false },
  { supported: true, failUpload: false, workerCommit: true, inspection: true, headMoved: false },
  { supported: true, failUpload: false, workerCommit: true, inspection: false, headMoved: false },
])(
  "negotiates Git results and fences HEAD changes: %j",
  async ({ supported, failUpload, workerCommit, inspection, headMoved }) => {
    const localPath = temporary.make("node-result-local-");
    const remotePath = path.join(temporary.make("node-result-remote-"), "workspace");
    await fs.writeFile(path.join(localPath, "tracked.txt"), "same tree\n");
    const baseCommit = seedNodeWorkspaceRepositories(localPath, remotePath);
    const captured = await captureWorkspaceManifest({ root: localPath, baseCommit });
    const snapshot = workspaceSnapshot(localPath, captured.manifest);
    const baseManifestRef = snapshot.manifestRef;
    const workspace = {
      source: {
        kind: "local" as const,
        path: localPath,
        stagedResult: { ref: "refs/openclaw/worker-results/test", record: () => {} },
        journal: memoryWorkspaceJournal(),
      },
      remoteWorkspaceDir: remotePath,
      baseManifestRef,
    };
    const finished = new Error("upload failed");
    const inspectionUnavailable = new Error(
      "Workspace Git inspection is unavailable; update and reconnect the node host",
    );
    const commands: (readonly string[])[] = [];
    let manifestMoved = false;
    const revoke = vi.fn(async () => {});
    const actions = workspaceActions({
      supportsGitResults: async () => supported,
      supportsGitInspection: async () => inspection,
      restoredWorkspace: { ...workspace, manifestRef: baseManifestRef },
      workspaceTransfer: workspaceTransfer({
        prepareUpload: () => "upload-token",
        revoke,
        takeUpload: () => ({
          ...unchangedWorkspaceUpload(snapshot, temporary.make("node-result-staging-")),
          gitHistory: {
            baseCommit,
            headCommit: workerCommit ? "c".repeat(40) : baseCommit,
            descendsFromBase: true,
          },
        }),
      }),
      runWorkspaceCommand: async (command) => {
        commands.push(command.argv);
        if (!inspection && isWorkerGitInspectionCommand(command.argv)) {
          throw inspectionUnavailable;
        }
        if (command.transfer?.direction === "upload") {
          expect(command.transfer.resultVersion).toBe(supported ? 2 : undefined);
          if (failUpload) {
            throw finished;
          }
        }
        return workspaceCommandResult(remotePath, {
          stdout: command.transfer
            ? baseManifestRef
            : isWorkerGitInspectionCommand(command.argv)
              ? headMoved
                ? "b".repeat(40)
                : baseCommit
              : command.argv[0] === "git"
                ? "b".repeat(40)
                : manifestCaptureOutput(
                    manifestMoved ? "sha256:" + "b".repeat(64) : baseManifestRef,
                  ),
        });
      },
    });
    if (failUpload) {
      await expect(actions.reconcileWorkspace(workspace)).rejects.toBe(finished);
    } else if (workerCommit) {
      if (inspection) {
        await expect(actions.reconcileWorkspace(workspace)).rejects.toThrow("Git HEAD changed");
      } else {
        await expect(actions.reconcileWorkspace(workspace)).rejects.toBe(inspectionUnavailable);
        expect(await fs.readFile(path.join(localPath, "tracked.txt"), "utf8")).toBe("same tree\n");
      }
    } else {
      const result = await actions.reconcileWorkspace(workspace);
      const before = commands.length;
      if (headMoved) {
        await expect(result.verifyStable()).rejects.toThrow("Git HEAD changed");
      } else {
        await expect(result.verifyStable()).resolves.toBeUndefined();
      }
      expect(commands.slice(before).some((argv) => isWorkerGitInspectionCommand(argv))).toBe(
        inspection,
      );
      if (!inspection) {
        manifestMoved = true;
        await expect(result.verifyStable()).rejects.toThrow(
          "Cloud workspace changed during final reconciliation",
        );
      }
      await result.discardPreparedStagedResult?.();
    }
    expect(revoke).toHaveBeenCalledExactlyOnceWith("environment-1", "upload-token");
  },
);
