import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { afterEach, assert, expect, it, onTestFinished, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { createNodeWorkspaceTransferHttpCallback } from "./node-workspace-transfer-http.js";
import { createNodeWorkspaceTransferService } from "./node-workspace-transfer-service.js";
import { transferOwner } from "./node-workspace-transfer.test-support.js";
import {
  serializeWorkerWorkspaceManifest,
  type WorkerWorkspaceManifest,
} from "./workspace-manifest.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const environmentId = "environment-transfer";
const manifestRef = `sha256:${"a".repeat(64)}`;
const uploadRoute = {
  kind: "reconcile",
  direction: "upload",
  environmentId,
  baseManifestRef: manifestRef,
} as const;

async function repositoryTransfer(now: () => number) {
  const temporaryRoot = tempDirs.make("workspace-transfer-timeout-");
  const sessionId = "session-transfer";
  const service = createNodeWorkspaceTransferService({
    getOwner: () => transferOwner(sessionId),
    now,
    temporaryRoot,
  });
  onTestFinished(() => service.closeAll());
  await service.prepareRepository({
    environmentId,
    sessionId,
    ownerEpoch: 1,
    baseCommit: "b".repeat(40),
    baseManifestRef: manifestRef,
    isAuthorized: () => true,
  });
  return { service, temporaryRoot };
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it.each([undefined, 75, 900_000])(
  "keeps upload and download expiry at ten minutes with a %s ms I/O preference",
  async (preference) => {
    vi.stubEnv("OPENCLAW_TIMEOUTS", JSON.stringify({ "gateway.workspace.transfer": preference }));
    const issuedAt = 10_000;
    let now = issuedAt;
    const { service, temporaryRoot } = await repositoryTransfer(() => now);
    const manifest: WorkerWorkspaceManifest = { version: 1, baseCommit: null, entries: [] };
    const download = service.authorize({
      route: { kind: "manifest", direction: "download", environmentId, manifestRef },
      token: service.publishSnapshot(environmentId, {
        manifest,
        rawManifest: serializeWorkerWorkspaceManifest(manifest),
        manifestRef,
        root: temporaryRoot,
      }),
    });
    const upload = service.authorize({
      route: uploadRoute,
      token: service.prepareUpload(environmentId, manifestRef),
    });
    assert(download && upload);
    expect([download.capability.expiresAtMs, upload.capability.expiresAtMs]).toEqual([
      610_000, 610_000,
    ]);
    now = issuedAt + 600_000;
    expect([
      service.isAuthorizationCurrent(download),
      service.isAuthorizationCurrent(upload),
    ]).toEqual([false, false]);
  },
);

it.each([
  [undefined, 0, 600_000],
  [75, 0, 75],
  [900_000, 0, 600_000],
  [900_000, 599_500, 500],
] as const)(
  "ends a stalled upload at the earlier of I/O %s and remaining validity after %s ms",
  async (preference, elapsed, expected) => {
    vi.stubEnv("OPENCLAW_TIMEOUTS", JSON.stringify({ "gateway.workspace.transfer": preference }));
    let now = 10_000;
    const { service } = await repositoryTransfer(() => now);
    const token = service.prepareUpload(environmentId, manifestRef);
    now += elapsed;
    const req = new IncomingMessage(new Socket());
    const res = new ServerResponse(req);
    const admission = await createNodeWorkspaceTransferHttpCallback(service)({
      req,
      res,
      route: uploadRoute,
      bearer: token,
    });
    assert(admission.kind === "authorized");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(new DOMException("Deadline elapsed", "TimeoutError")), ms);
      return controller.signal;
    });
    const handling = admission.handle();
    try {
      now += expected - 1;
      await vi.advanceTimersByTimeAsync(expected - 1);
      expect(req.destroyed).toBe(false);
      now += 1;
      await vi.advanceTimersByTimeAsync(1);
      expect(req.destroyed).toBe(true);
      await handling;
      expect(res.headersSent).toBe(false);
      expect(() => service.prepareUpload(environmentId, manifestRef)).not.toThrow();
    } finally {
      req.destroy();
      res.destroy();
      await handling;
    }
  },
);
