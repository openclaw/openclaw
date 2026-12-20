import { expectExplicitVideoGenerationCapabilities } from "openclaw/plugin-sdk/provider-test-contracts";
import { oversizedJsonResponse } from "openclaw/plugin-sdk/test-fixtures";
import { generateVideo as generateRuntimeVideo } from "openclaw/plugin-sdk/video-generation-runtime";
import { beforeEach, expect, it, vi } from "vitest";
import {
  buildComfyConfig,
  fetchGuardJson,
  fetchGuardResponse,
  parseComfyJsonBody,
  registerComfyProviders,
} from "./test-helpers.js";

const { fetchWithSsrFGuardMock } = vi.hoisted(() => ({
  fetchWithSsrFGuardMock: vi.fn(),
}));

vi.mock("openclaw/plugin-sdk/ssrf-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/ssrf-runtime")>()),
  fetchWithSsrFGuard: fetchWithSsrFGuardMock,
}));

const comfyProviders = registerComfyProviders();

const videoOutput = (filename = "generated.mp4") => ({ filename, subfolder: "", type: "output" });

function generateLocalVideo(
  outputs: Record<string, unknown>,
  download: ReturnType<typeof fetchGuardResponse>,
  withImage = false,
) {
  if (withImage) {
    fetchWithSsrFGuardMock.mockResolvedValueOnce(fetchGuardJson({ name: "reference.png" }));
  }
  fetchWithSsrFGuardMock
    .mockResolvedValueOnce(fetchGuardJson({ prompt_id: "local-video" }))
    .mockResolvedValueOnce(fetchGuardJson({ "local-video": { outputs } }))
    .mockResolvedValueOnce(download);
  return generateRuntimeVideo(
    {
      modelOverride: "comfy/workflow",
      durationSeconds: 10,
      inputImages: withImage ? [{ buffer: Buffer.from("png"), mimeType: "image/png" }] : undefined,
      prompt: "animate a lobster",
      cfg: buildComfyConfig({
        video: {
          workflow: { "6": { inputs: { text: "" } }, "9": { inputs: { frames: 24 } } },
          inputImageNodeId: "9",
          promptNodeId: "6",
        },
      }),
    },
    { getProvider: () => comfyProviders.video, listProviders: () => [comfyProviders.video] },
  );
}

beforeEach(() => {
  fetchWithSsrFGuardMock.mockReset();
});

it("declares explicit mode capabilities", () => {
  expectExplicitVideoGenerationCapabilities(comfyProviders.video);
});

it.each([
  ["filename", "generated.mp4", "video/mp4", false],
  ["name", "generated.WEBM", "video/webm", true],
] as const)(
  "returns %s=%s video entries from mixed images buckets",
  async (key, fileName, mimeType, withImage) => {
    const result = await generateLocalVideo(
      { "2": { images: [videoOutput("generated.png")] }, "4": { images: [{ [key]: fileName }] } },
      fetchGuardResponse("video-data", mimeType),
      withImage,
    );

    expect(result.videos).toEqual([
      expect.objectContaining({
        buffer: Buffer.from("video-data"),
        mimeType,
        fileName,
        metadata: { nodeId: "4", promptId: "local-video" },
      }),
    ]);
    expect(result.metadata?.outputNodeIds).toEqual(["4"]);
    const submission = withImage ? 2 : 1;
    expect(parseComfyJsonBody(fetchWithSsrFGuardMock, submission)).toMatchObject({
      prompt: { "9": { inputs: { frames: 24 } } },
    });
    expect(result.ignoredOverrides).toEqual([{ key: "durationSeconds", value: 10 }]);
    expect(fetchWithSsrFGuardMock).toHaveBeenCalledTimes(submission + 2);
  },
);

it.each([
  ["text/html; charset=utf-8", "<html>sign in</html>"],
  ["video/mp4", ""],
])("rejects malformed video output (%s)", async (contentType, body) => {
  await expect(
    generateLocalVideo({ "9": { gifs: [videoOutput()] } }, fetchGuardResponse(body, contentType)),
  ).rejects.toThrow("Comfy video output download: malformed video response");
});

it("releases a rejected video output download without draining its body", async () => {
  const streamed = oversizedJsonResponse({ chunkCount: 32, chunkSize: 1024 * 1024 });
  const release = vi.fn(async () => {});
  await expect(
    generateLocalVideo(
      { "9": { gifs: [videoOutput()] } },
      { response: streamed.response, release },
    ),
  ).rejects.toThrow("Comfy video output download: malformed video response");

  expect(streamed.wasCanceled()).toBe(true);
  expect(streamed.getReadCount()).toBeLessThanOrEqual(1);
  expect(release).toHaveBeenCalledOnce();
});
