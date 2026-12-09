import { once } from "node:events";
import fs from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../config/runtime-snapshot.js";
import * as fsSafe from "../infra/fs-safe.js";
import { resolvePreferredOpenClawTmpDir } from "../infra/tmp-openclaw-dir.js";
import * as playback from "../media/playback-transcode.js";
import { handleControlUiAssistantMediaRequest } from "./control-ui-assistant-media-http.js";
import * as httpAuth from "./http-auth-utils.js";
import { makeMockHttpResponse } from "./test-http-response.js";

const runFfprobe = vi.hoisted(() => vi.fn<() => Promise<string>>());
vi.mock("../media/ffmpeg-exec.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../media/ffmpeg-exec.js")>()),
  runFfprobe,
}));
const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const transcodeMetadata = { available: true, playback: "transcode", durationMs: 1000 };
function audioProbe(duration: string, codec = "mp3") {
  return JSON.stringify({
    format: { duration },
    streams: [{ index: 0, codec_type: "audio", codec_name: codec }],
  });
}
async function abandon(requests: ReturnType<typeof startMediaRequest>[]) {
  const closed = Promise.all(requests.map(({ res }) => once(res, "close")));
  for (const { res } of requests) {
    res.destroy();
  }
  await closed;
}
function observeOpenedFiles(
  onOpen?: (opened: fsSafe.OpenResult, files: fsSafe.OpenResult[]) => void,
) {
  const files: fsSafe.OpenResult[] = [];
  const openFile = fsSafe.openLocalFileSafely;
  vi.spyOn(fsSafe, "openLocalFileSafely").mockImplementation(async (params) => {
    const opened = await openFile(params);
    files.push(opened);
    onOpen?.(opened, files);
    return opened;
  });
  return files;
}
beforeEach(() => setRuntimeConfigSnapshot({}));
afterEach(() => {
  clearRuntimeConfigSnapshot();
  vi.restoreAllMocks();
  runFfprobe.mockReset();
});

function startMediaRequest(
  filePath: string,
  mode: "meta" | "playback" | "bytes" = "meta",
  ticket?: string,
) {
  const response = makeMockHttpResponse();
  const { res } = response;
  res.req.url = `/__openclaw__/assistant-media?${mode}=1&source=${encodeURIComponent(filePath)}${ticket ? `&mediaTicket=${encodeURIComponent(ticket)}` : ""}`;
  if (!ticket) {
    res.req.headers.authorization = "Bearer test-token";
  }
  res.req.method = "GET";
  Object.defineProperty(res.req.socket, "remoteAddress", { value: "127.0.0.1" });
  const handled = handleControlUiAssistantMediaRequest(res.req, res, {
    auth: { mode: "token", token: "test-token", allowTailscale: false },
  });
  return { ...response, handled };
}

async function readMetadataResponse({ res, end, handled }: ReturnType<typeof startMediaRequest>) {
  expect(await handled).toBe(true);
  expect(res.statusCode).toBe(200);
  const payload: unknown = JSON.parse(String(end.mock.calls[0]?.[0] ?? ""));
  return payload;
}

async function readMetadata(filePath: string) {
  return await readMetadataResponse(startMediaRequest(filePath));
}

async function expectPlaybackResponses(
  requests: ReturnType<typeof startMediaRequest>[],
  expected: typeof transcodeMetadata & { mimeType?: string } = transcodeMetadata,
) {
  for (const request of requests) {
    expect(await readMetadataResponse(request)).toMatchObject(expected);
  }
}

async function createBlockedMedia(count: number, codec = "pcm_s16le") {
  const started = createDeferred();
  const gate = createDeferred();
  let active = 0;
  let peak = 0;
  runFfprobe.mockImplementation(async () => {
    peak = Math.max(peak, ++active);
    if (runFfprobe.mock.calls.length === 2) {
      started.resolve();
    }
    await gate.promise;
    active--;
    return audioProbe("1", codec);
  });
  const root = tempDirs.make("ui-media-meta-", resolvePreferredOpenClawTmpDir());
  const paths = Array.from({ length: count }, (_, index) =>
    path.join(root, `${index}.${codec === "mp3" ? "mp3" : "caf"}`),
  );
  await Promise.all(
    paths.map((filePath) =>
      fs.writeFile(filePath, codec === "mp3" ? "ID3audio-fixture" : "caff-original"),
    ),
  );
  const requests: ReturnType<typeof startMediaRequest>[] = [];
  const start = (...args: Parameters<typeof startMediaRequest>) => {
    const request = startMediaRequest(...args);
    requests.push(request);
    return request;
  };
  return {
    paths: await Promise.all(paths.map((filePath) => fs.realpath(filePath))),
    requests,
    start,
    release: gate.resolve,
    get peak() {
      return peak;
    },
    async occupySlots() {
      paths.slice(0, 2).forEach((filePath) => start(filePath));
      await started.promise;
    },
    async [Symbol.asyncDispose]() {
      gate.resolve();
      await Promise.allSettled(requests.map(({ handled }) => handled));
    },
  };
}

function observeMetadataRequests() {
  const resolveMetadata = playback.resolvePlaybackMetadataForSource;
  let changed = createDeferred();
  let count = 0;
  vi.spyOn(playback, "resolvePlaybackMetadataForSource").mockImplementation((params) => {
    const result = resolveMetadata(params);
    count++;
    changed.resolve();
    changed = createDeferred();
    return result;
  });
  return async (target: number) => {
    for (;;) {
      if (count >= target) {
        return;
      }
      await changed.promise;
    }
  };
}

it("shares audio metadata probes, retries failures, and reinspects replacements", async () => {
  runFfprobe.mockRejectedValueOnce(new Error("ffprobe unavailable"));
  runFfprobe.mockResolvedValue(audioProbe("2.345"));
  const root = tempDirs.make("ui-media-audio-meta-", resolvePreferredOpenClawTmpDir());
  const filePath = path.join(root, "voice.mp3");
  const contents = Buffer.from("ID3audio-fixture");
  await fs.writeFile(filePath, contents);
  expect(await readMetadata(filePath)).not.toHaveProperty("durationMs");
  expect(runFfprobe).toHaveBeenCalledOnce();
  for (let batch = 0; batch < 2; batch++) {
    const metadata = await Promise.all(Array.from({ length: 10 }, () => readMetadata(filePath)));
    for (const entry of metadata) {
      expect(entry).toMatchObject({
        available: true,
        mimeType: "audio/mpeg",
        playback: "native",
        sizeBytes: contents.byteLength,
        durationMs: 2345,
      });
    }
    expect(runFfprobe).toHaveBeenCalledTimes(2);
  }

  const original = await fs.stat(filePath);
  const replacement = path.join(root, "replacement.mp3");
  await fs.writeFile(replacement, contents);
  await fs.utimes(replacement, original.atime, original.mtime);
  await fs.rename(replacement, filePath);
  runFfprobe.mockResolvedValue(audioProbe("4.567"));
  expect(await readMetadata(filePath)).toMatchObject({ available: true, durationMs: 4567 });
  expect(runFfprobe).toHaveBeenCalledTimes(3);
  expect(runFfprobe).toHaveBeenCalledWith(expect.any(Array), {
    stdinFileDescriptor: expect.any(Number),
  });
});

it("shows explicit scratch expiry for local image cards after the original file disappears", async () => {
  const root = tempDirs.make("ui-media-expiry-", resolvePreferredOpenClawTmpDir());
  const file = path.join(root, ".openclaw", "tmp", "proof", "image.svg");
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>');
  const metadata = await readMetadata(file);
  expect(metadata).toMatchObject({ available: true, mediaTicket: expect.any(String) });
  const ticket = (metadata as { mediaTicket: string }).mediaTicket;
  await fs.unlink(file);
  expect(await readMetadata(file)).toMatchObject({
    available: false,
    code: "artifact-file-expired",
    reason: "file expired (scratch cleaned after 24 h)",
    retryable: false,
  });
  const download = startMediaRequest(file, "bytes", ticket);
  expect(await download.handled).toBe(true);
  expect(download.res.statusCode).toBe(410);
  expect(download.end).toHaveBeenCalledWith("file expired (scratch cleaned after 24 h)");
});

it("retains exotic playback metadata while distinct files fill the inspection slots", async () => {
  await using batch = await createBlockedMedia(3);
  const { paths, requests } = batch;
  const queuedPath = paths[2]!;
  const openedFiles = observeOpenedFiles();
  await batch.occupySlots();
  const observed = observeMetadataRequests();
  batch.start(paths[2]!);
  batch.start(paths[2]!);
  await observed(2);
  expect(runFfprobe).toHaveBeenCalledTimes(2);
  for (const opened of openedFiles.filter((entry) => entry.realPath === queuedPath)) {
    expect(opened.handle.fd).toBe(-1);
  }
  batch.release();
  await expectPlaybackResponses(requests, { ...transcodeMetadata, mimeType: "audio/x-caf" });
  expect(runFfprobe).toHaveBeenCalledTimes(3);
  expect(batch.peak).toBe(2);
});

it.each(["overflow", "abandoned"] as const)(
  "bounds and reclaims a full %s inspection queue",
  async (queue) => {
    await using batch = await createBlockedMedia(35);
    const { paths, requests } = batch;
    await batch.occupySlots();
    const observed = observeMetadataRequests();
    const queued = paths.slice(2, 34).map((filePath) => batch.start(filePath));
    await observed(32);
    if (queue === "abandoned") {
      await abandon(queued);
      await Promise.all(queued.map(({ handled }) => handled));
    } else {
      batch.start(paths[2]!);
    }
    const later = batch.start(paths[34]!);
    await observed(queue === "abandoned" ? 33 : 34);
    expect(runFfprobe).toHaveBeenCalledTimes(2);
    batch.release();
    if (queue === "abandoned") {
      await expectPlaybackResponses([...requests.slice(0, 2), later]);
      expect(runFfprobe).toHaveBeenCalledTimes(3);
    } else {
      const metadata = await Promise.all(requests.map(readMetadataResponse));
      expect(metadata.at(-1)).toMatchObject({
        available: false,
        code: "attachment-unavailable",
        retryable: true,
        reason: expect.stringMatching(/busy/i),
      });
      for (const entry of metadata.slice(0, -1)) {
        expect(entry).toMatchObject(transcodeMetadata);
      }
      expect(runFfprobe).toHaveBeenCalledTimes(34);
      expect(await readMetadata(paths[34]!)).toMatchObject(transcodeMetadata);
      expect(runFfprobe).toHaveBeenCalledTimes(35);
    }
  },
);

it.each(["meta", "playback"] as const)(
  "skips abandoned %s inspections while serving later requests",
  async (mode) => {
    const metadata = mode === "meta";
    await using batch = await createBlockedMedia(metadata ? 5 : 4, metadata ? "pcm_s16le" : "mp3");
    const { paths, requests } = batch;
    await batch.occupySlots();
    const playbackRequested = createDeferred();
    if (!metadata) {
      const resolveTranscode = playback.resolvePlaybackTranscode;
      vi.spyOn(playback, "resolvePlaybackTranscode").mockImplementation((params) => {
        const result = resolveTranscode(params);
        playbackRequested.resolve();
        return result;
      });
    }
    const observed = observeMetadataRequests();
    const abandoned = batch.start(paths[2]!, mode);
    const retired = [abandoned];
    const live = requests.slice(0, 2);
    if (metadata) {
      const sharedAbandoned = batch.start(paths[3]!);
      const sharedLive = batch.start(paths[3]!);
      retired.push(sharedAbandoned);
      live.push(sharedLive);
    } else {
      await playbackRequested.promise;
    }
    const later = batch.start(paths.at(-1)!);
    live.push(later);
    await observed(metadata ? 4 : 1);
    await abandon(retired);
    batch.release();
    await expectPlaybackResponses(live, {
      ...transcodeMetadata,
      playback: metadata ? "transcode" : "native",
    });
    await Promise.all(retired.map(({ handled }) => handled));
    if (!metadata) {
      expect(await abandoned.handled).toBe(true);
      expect(abandoned.end).not.toHaveBeenCalled();
    }
    expect(runFfprobe).toHaveBeenCalledTimes(metadata ? 4 : 3);
  },
);

it.each(["while queued", "during safe-open"] as const)(
  "rechecks reader authority %s and retains work for an authorized shared viewer",
  async (revocation) => {
    await using batch = await createBlockedMedia(5);
    const { paths: realPaths, requests } = batch;
    const revokedRequests = new Set<IncomingMessage>();
    const authorize = httpAuth.authorizeControlUiReadRequestOrReply;
    vi.spyOn(httpAuth, "authorizeControlUiReadRequestOrReply").mockImplementation(
      async (params) => {
        const authorized = await authorize(params);
        return authorized
          ? {
              ...authorized,
              hasCurrentClientAuthority: () =>
                !revokedRequests.has(params.req) && authorized.hasCurrentClientAuthority(),
            }
          : authorized;
      },
    );
    let revokeDuringOpen: (() => void) | undefined;
    const openedFiles = observeOpenedFiles((opened, files) => {
      if (
        opened.realPath === realPaths[3] &&
        files.filter((entry) => entry.realPath === realPaths[3]).length === 2
      ) {
        revokeDuringOpen?.();
      }
    });
    await batch.occupySlots();
    const observed = observeMetadataRequests();
    const allowed = batch.start(realPaths[2]!);
    const revoked = batch.start(realPaths[3]!);
    const sharedRevoked = batch.start(realPaths[4]!);
    const sharedAllowed = batch.start(realPaths[4]!);
    await observed(4);
    revokedRequests.add(sharedRevoked.res.req);
    const revoke = () => revokedRequests.add(revoked.res.req);
    if (revocation === "while queued") {
      revoke();
    } else {
      revokeDuringOpen = revoke;
    }
    batch.release();
    await expectPlaybackResponses([...requests.slice(0, 2), allowed, sharedAllowed]);
    for (const request of [revoked, sharedRevoked]) {
      expect(await request.handled).toBe(true);
      expect(request.res.statusCode).toBe(404);
    }
    expect(openedFiles.filter((entry) => entry.realPath === realPaths[3])).toHaveLength(
      revocation === "while queued" ? 1 : 2,
    );
    expect(runFfprobe).toHaveBeenCalledTimes(4);
    for (const opened of openedFiles) {
      expect(opened.handle.fd).toBe(-1);
    }
  },
);
