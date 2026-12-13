import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as base64 from "@openclaw/media-core/base64";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { cancelTrackedResponse } from "../../test/helpers/provider-http.js";
import { makeStallingStream } from "../infra/http-body.test-support.js";
import { stubFetchResponse } from "../test-utils/camera-url-test-helpers.js";
import { withTempDir } from "../test-utils/temp-dir.js";

type FsOpen = typeof import("node:fs/promises").open;
type FsWriteFile = typeof import("node:fs/promises").writeFile;

vi.mock("@openclaw/media-core/base64", { spy: true });

const fsMocks = vi.hoisted(() => ({
  actualOpen: undefined as FsOpen | undefined,
  actualWriteFile: undefined as FsWriteFile | undefined,
  open: vi.fn<FsOpen>(),
  writeFile: vi.fn<FsWriteFile>(),
}));

vi.mock("node:fs/promises", async () => {
  const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  fsMocks.actualOpen = actual.open;
  fsMocks.actualWriteFile = actual.writeFile;
  fsMocks.open.mockImplementation(actual.open);
  fsMocks.writeFile.mockImplementation(actual.writeFile);
  return { ...actual, open: fsMocks.open, writeFile: fsMocks.writeFile };
});

const fetchGuardMocks = vi.hoisted(() => ({
  fetchWithSsrFGuard: vi.fn(
    async (params: { url: string; timeoutMs?: number; requireHttps?: boolean }) => {
      return {
        response: await globalThis.fetch(params.url),
        finalUrl: params.url,
        release: async () => {},
      };
    },
  ),
}));

vi.mock("../infra/net/fetch-guard.js", () => ({
  fetchWithSsrFGuard: fetchGuardMocks.fetchWithSsrFGuard,
}));

let camera: typeof import("./nodes-camera.js");
let screen: typeof import("./nodes-screen.js");

async function withCameraTempDir<T>(run: (dir: string) => Promise<T>): Promise<T> {
  return await withTempDir("openclaw-test-", run);
}

const cameraHost = "198.51.100.42";
const clipMetadata = { format: "mp4", durationMs: 200, hasAudio: false };
const snapPayload = { format: "jpg", width: 1, height: 1 };
const cameraUrl = (name: string) => `https://${cameraHost}/${name}`;
const writeUrl = (filePath: string, name: string) =>
  camera.writeCameraPayloadToFile({
    filePath,
    payload: { url: cameraUrl(name) },
    expectedHost: cameraHost,
  });

async function expectOutput(
  dir: string,
  out: string,
  content: string | Buffer,
  options: { mode?: number; context?: string } = {},
) {
  await expect(fs.readFile(out), options.context).resolves.toEqual(
    typeof content === "string" ? Buffer.from(content) : content,
  );
  if (process.platform !== "win32") {
    expect((await fs.stat(out)).mode & 0o777, options.context).toBe(options.mode ?? 0o640);
  }
  expect(await fs.readdir(dir), options.context).toEqual([path.basename(out)]);
}

describe("nodes camera helpers", () => {
  beforeAll(async () => {
    camera = await import("./nodes-camera.js");
    screen = await import("./nodes-screen.js");
  });

  beforeEach(() => {
    vi.clearAllMocks();
    if (!fsMocks.actualOpen || !fsMocks.actualWriteFile) {
      throw new Error("expected actual filesystem implementations");
    }
    fsMocks.open.mockImplementation(fsMocks.actualOpen);
    fsMocks.writeFile.mockReset().mockImplementation(fsMocks.actualWriteFile);
  });

  it.each([
    ["snap", { format: "jpg", base64: "aGk=", width: 10, height: 20 }],
    ["clip", { format: "mp4", base64: "AAEC", durationMs: 1234, hasAudio: true }],
  ] as const)("parses camera.%s payload", (kind, payload) => {
    const parse = kind === "snap" ? camera.parseCameraSnapPayload : camera.parseCameraClipPayload;
    const expected = structuredClone(payload);
    expect(parse(payload)).toEqual(expected);
  });

  it.each([
    ["snap", { format: "jpg" }],
    ["clip", { format: "mp4", base64: "AAEC", durationMs: 1234 }],
  ] as const)("rejects invalid camera.%s payload", (kind, payload) => {
    const parse = kind === "snap" ? camera.parseCameraSnapPayload : camera.parseCameraClipPayload;
    expect(() => parse(payload)).toThrow(`invalid camera.${kind} payload`);
  });

  it.each([
    [{ url: "http://198.51.100.42/photo.jpg" }, /only https/i],
    [{ url: "https://198.51.100.43/photo.jpg" }, /must match node host/i],
    [{ url: cameraUrl("photo.jpg"), base64: "not-base64!" }, /invalid base64/i],
  ] as const)("rejects invalid camera.snap URL payload %j", (payload, expectedError) => {
    expect(() =>
      camera.parseCameraSnapPayload({ ...snapPayload, ...payload }, { expectedHost: cameraHost }),
    ).toThrow(expectedError);
  });

  it.each([
    { facing: "both", platform: "linux", deviceId: "/dev/video2" },
    { platform: "macos" },
    { platform: "macos", deviceId: "camera-device" },
  ] as const)("keeps unknown facing for %j", (options) => {
    expect(camera.resolveCameraSnapTargets(options)).toEqual([{ artifactFacing: "unknown" }]);
  });

  it("keeps explicit facing requests for positioned camera platforms", () => {
    for (const facing of ["front", "back"] as const) {
      expect(camera.resolveCameraSnapTargets({ facing, platform: "macos" })).toEqual([
        { requestFacing: facing, artifactFacing: facing },
      ]);
    }
    expect(camera.resolveCameraSnapTargets({ facing: "both", platform: "macos" })).toEqual([
      { requestFacing: "front", artifactFacing: "front" },
      { requestFacing: "back", artifactFacing: "back" },
    ]);
    expect(() =>
      camera.resolveCameraSnapTargets({
        facing: "both",
        platform: "macos",
        deviceId: "camera-device",
      }),
    ).toThrow("facing=both is not allowed when deviceId is set");
  });

  it("labels Linux clips as unknown without sending unsupported facing", () => {
    expect(camera.resolveCameraClipTarget({ facing: "back", platform: "linux" })).toEqual({
      artifactFacing: "unknown",
    });
    expect(camera.resolveCameraClipTarget({ facing: "back", platform: "macos" })).toEqual({
      requestFacing: "back",
      artifactFacing: "back",
    });
  });

  it("rejects media format path traversal", () => {
    for (const makePath of [
      () => camera.cameraTempPath({ kind: "snap", ext: "../escaped", tmpDir: "/tmp", id: "id1" }),
      () => screen.screenRecordTempPath({ ext: "mp4/../../escaped", tmpDir: "/tmp", id: "id1" }),
      () => screen.screenSnapshotTempPath({ ext: "png/../../escaped", tmpDir: "/tmp", id: "id1" }),
    ]) {
      expect(makePath).toThrow(/invalid media format/i);
    }
  });

  it("rejects camera clip url payloads without node remoteIp", async () => {
    stubFetchResponse(new Response("url-clip", { status: 200 }));
    await expect(
      camera.writeCameraClipPayloadToFile({
        payload: { ...clipMetadata, url: cameraUrl("clip.mp4") },
        facing: "back",
      }),
    ).rejects.toThrow(/node remoteip/i);
  });

  it("preserves decoded output across generated partial-write failures", async () => {
    const actualWriteFile = fsMocks.actualWriteFile;
    if (!actualWriteFile) {
      throw new Error("expected actual fs.writeFile implementation");
    }
    const modes = process.platform === "win32" ? [0o600] : [0o600, 0o640, 0o644];
    await withCameraTempDir(async (dir) => {
      const out = path.join(dir, "x.bin");
      for (const length of [1, 2, 3, 16, 257]) {
        const payload = Buffer.from(
          Array.from({ length }, (_, index) => (length * 17 + index * 31) % 256),
        );
        const original = Buffer.from(
          Array.from({ length: length + 5 }, (_, index) => (length + index * 13 + 97) % 256),
        );
        const encodedPayload = payload.toString("base64");
        const encoded = length % 2 ? encodedPayload : ` ${encodedPayload.replace(/[=]+$/u, "")}\n`;
        for (const written of new Set([0, Math.floor(length / 2), length])) {
          for (const mode of modes) {
            const context = `length=${length}, written=${written}, mode=${mode.toString(8)}`;
            await fs.writeFile(out, original);
            if (process.platform !== "win32") {
              await fs.chmod(out, mode);
            }
            const failure = new Error("injected partial file write");
            let writes = 0;
            fsMocks.writeFile.mockImplementationOnce(async (file, data, options) => {
              expect(data, context).toEqual(payload);
              await actualWriteFile(file, payload.subarray(0, written), options);
              writes++;
              throw failure;
            });
            try {
              await expect(screen.writeScreenRecordToFile(out, encoded), context).rejects.toBe(
                failure,
              );
              expect(writes, context).toBe(1);
              await expectOutput(dir, out, original, { mode, context });
            } finally {
              fsMocks.writeFile.mockReset().mockImplementation(actualWriteFile);
            }
            await screen.writeScreenRecordToFile(out, encoded);
            await expectOutput(dir, out, payload, { mode, context });
          }
        }
      }
    });
  });

  it("rejects oversized base64 payloads before writing", async () => {
    await withCameraTempDir(async (dir) => {
      const out = path.join(dir, "x.bin");
      vi.mocked(base64.estimateBase64DecodedBytes).mockReturnValueOnce(250 * 1024 * 1024 + 1);
      await expect(camera.writeBase64ToFile(out, "aGk=")).rejects.toThrow(/exceeds max/i);
      await expect(fs.stat(out)).rejects.toMatchObject({ code: "ENOENT" });
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("fully publishes url chunks after a positive short write", async () => {
    const chunks = [Buffer.from("positive short "), Buffer.from("write")];
    const expected = Buffer.concat(chunks);
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) {
          controller.enqueue(chunk);
        }
        controller.close();
      },
    });
    stubFetchResponse(new Response(stream, { status: 200 }));

    await withCameraTempDir(async (dir) => {
      const out = path.join(dir, "short-write.bin");
      await fs.writeFile(out, "existing-camera");
      const stagingRoot = `${await fs.realpath(dir)}${path.sep}`;
      const originalOpen = fsMocks.actualOpen;
      if (!originalOpen) {
        throw new Error("expected actual fs.open implementation");
      }
      let shortWriteObserved = false;
      fsMocks.open.mockImplementation(async (...args) => {
        const handle = await originalOpen(...args);
        if (typeof args[0] !== "string" || !args[0].startsWith(stagingRoot) || args[1] !== "wx") {
          return handle;
        }

        let injectShortWrite = true;
        const injectedHandle = Object.create(handle) as typeof handle;
        injectedHandle.close = handle.close.bind(handle);
        injectedHandle.write = (async (
          buffer: Uint8Array,
          offset = 0,
          length = buffer.byteLength - offset,
        ) => {
          const writeLength = injectShortWrite ? Math.max(1, Math.floor(length / 2)) : length;
          injectShortWrite = false;
          shortWriteObserved ||= writeLength < length;
          return await handle.write(buffer, offset, writeLength);
        }) as typeof handle.write;
        injectedHandle.writeFile = (async (data: string | NodeJS.ArrayBufferView) => {
          const buffer =
            typeof data === "string"
              ? Buffer.from(data)
              : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
          let offset = 0;
          while (offset < buffer.byteLength) {
            const { bytesWritten } = await injectedHandle.write(
              buffer,
              offset,
              buffer.byteLength - offset,
            );
            offset += bytesWritten;
          }
        }) as typeof handle.writeFile;
        return injectedHandle;
      });

      await writeUrl(out, "short-write.bin");
      expect(fetchGuardMocks.fetchWithSsrFGuard).toHaveBeenCalledWith(
        expect.objectContaining({ requireHttps: true, timeoutMs: 15 * 60_000 }),
      );
      expect(shortWriteObserved).toBe(true);
      await expect(fs.readFile(out)).resolves.toEqual(expected);
      await expect(fs.stat(out)).resolves.toMatchObject({ size: expected.byteLength });
      expect(await fs.readdir(dir)).toEqual(["short-write.bin"]);
    });
  });

  it.each([false, true])(
    "preserves output on URL write failure when cancellation rejects=%s",
    async (cancelFails) => {
      let canceled = false;
      const stream = makeStallingStream([Buffer.from("partial-camera")], () => {
        canceled = true;
        if (cancelFails) {
          throw new Error("injected cancel failure");
        }
      });
      stubFetchResponse(new Response(stream, { status: 200 }));
      await withCameraTempDir(async (dir) => {
        const out = path.join(dir, "failed-write.bin");
        await fs.writeFile(out, "existing-camera");
        await fs.chmod(out, 0o640);
        const originalOpen = fsMocks.actualOpen;
        if (!originalOpen) {
          throw new Error("expected actual fs.open implementation");
        }
        let stagingHandle: Awaited<ReturnType<FsOpen>> | undefined;
        fsMocks.open.mockImplementationOnce(async (...args) => {
          stagingHandle = await originalOpen(...args);
          vi.spyOn(stagingHandle, "writeFile").mockRejectedValue(
            new Error("injected write failure"),
          );
          return stagingHandle;
        });

        await expect(writeUrl(out, "failed-write.bin")).rejects.toThrow(
          /injected (write|cancel) failure/,
        );
        expect(canceled).toBe(true);
        expect(stream.locked).toBe(false);
        expect(stagingHandle?.fd).toBe(-1);
        await expectOutput(dir, out, "existing-camera");
      });
    },
  );

  it("rejects an empty URL response body", async () => {
    stubFetchResponse(new Response(null, { status: 200 }));
    await expect(writeUrl("/tmp/ignored", "empty.bin")).rejects.toThrow(/empty response body/i);
  });

  it.each([
    [{ status: 503, statusText: "Service Unavailable" }, /503/i],
    [{ status: 200, headers: { "content-length": String(999_999_999) } }, /exceeds max/i],
    [{ status: 200, headers: { "content-length": "0x3" } }, /invalid content-length/i],
  ] as const)("cancels rejected url response body: %j", async (init, expectedMessage) => {
    const tracked = cancelTrackedResponse(init);
    stubFetchResponse(tracked.response);

    await expect(writeUrl("/tmp/ignored", "down.bin")).rejects.toThrow(expectedMessage);
    expect(tracked.wasCanceled()).toBe(true);
  });

  it("cancels response bodies when a redirect changes host", async () => {
    const tracked = cancelTrackedResponse({ status: 200 });
    fetchGuardMocks.fetchWithSsrFGuard.mockResolvedValueOnce({
      response: tracked.response,
      finalUrl: "https://198.51.100.43/clip.mp4",
      release: async () => {},
    });

    await expect(writeUrl("/tmp/ignored", "clip.mp4")).rejects.toThrow(/redirect host/i);
    expect(tracked.wasCanceled()).toBe(true);
  });

  it.each([
    ["broken.bin", new Error("stream exploded"), /stream exploded/i],
    ["empty.bin", undefined, /empty download/i],
  ] as const)(
    "preserves existing output when URL stream %s fails",
    async (name, error, message) => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          if (error) {
            controller.enqueue(new TextEncoder().encode("partial"));
            controller.error(error);
          } else {
            controller.close();
          }
        },
      });
      stubFetchResponse(new Response(stream, { status: 200 }));
      await withCameraTempDir(async (dir) => {
        const out = path.join(dir, name);
        const sentinel = Buffer.from("existing-camera");
        await fs.writeFile(out, sentinel);
        await fs.chmod(out, 0o640);
        await expect(writeUrl(out, name)).rejects.toThrow(message);
        await expectOutput(dir, out, sentinel);
      });
    },
  );
});

describe("nodes screen helpers", () => {
  it("parses screen.record payload", () => {
    const payload = {
      format: "mp4",
      base64: "Zm9v",
      durationMs: 1000,
      fps: 12,
      screenIndex: 0,
      hasAudio: true,
    };
    const expected = structuredClone(payload);
    expect(screen.parseScreenRecordPayload(payload)).toEqual(expected);
  });

  it("drops invalid optional fields instead of throwing", () => {
    const payload = screen.parseScreenRecordPayload({
      format: "mp4",
      base64: "Zm9v",
      durationMs: "nope",
      fps: null,
      screenIndex: "0",
      hasAudio: 1,
    });
    expect(payload).toMatchObject({
      durationMs: undefined,
      fps: undefined,
      screenIndex: undefined,
      hasAudio: undefined,
    });
  });

  it("rejects invalid screen.record payload", () => {
    expect(() => screen.parseScreenRecordPayload({ format: "mp4" })).toThrow(
      /invalid screen\.record payload/i,
    );
  });

  it("maps a snapshot output path to the encoding the node should produce", () => {
    const suffixes = ["png", "PNG", "jpg", "jpeg", "", "webp"];
    expect(
      suffixes.map((ext) =>
        screen.screenSnapshotFormatForPath(`/workspace/shot${ext ? "." + ext : ""}`),
      ),
    ).toEqual(["png", "png", "jpeg", "jpeg", undefined, undefined]);
  });

  it("builds screen snapshot temp path from the reported format", () => {
    for (const ext of ["jpg", "png"]) {
      expect(screen.screenSnapshotTempPath({ ext, tmpDir: "/tmp", id: "id1" })).toBe(
        path.join("/tmp", `openclaw-screen-snapshot-id1.${ext}`),
      );
    }
  });
});
