import fs from "node:fs/promises";
import path from "node:path";
import { withTempDir } from "openclaw/plugin-sdk/test-env";
import { afterEach, expect, it, vi } from "vitest";
import { buildComfyConfig, registerComfyProviders } from "./test-helpers.js";

const { fetchMock } = vi.hoisted(() => ({ fetchMock: vi.fn() }));
vi.mock("openclaw/plugin-sdk/ssrf-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/ssrf-runtime")>()),
  fetchWithSsrFGuard: fetchMock,
}));
const providers = registerComfyProviders();
const workflow = { "6": { inputs: { text: "" } }, "9": { inputs: { label: "kept\uFEFFvalue" } } };
const capabilities = ["image", "music", "video"] as const;
afterEach(() => fetchMock.mockReset());

async function generate(
  capability: (typeof capabilities)[number],
  source: Record<string, unknown>,
) {
  const request = {
    provider: "comfy",
    model: "workflow",
    prompt: "a lobster",
    cfg: buildComfyConfig({ mode: "local", promptNodeId: "6", outputNodeId: "9", ...source }),
  };
  return capability === "image"
    ? providers.image.generateImage(request)
    : capability === "music"
      ? providers.music.generateMusic(request)
      : providers.video.generateVideo(request);
}

it.each(
  capabilities.flatMap((capability) =>
    ["plain", "bom", "inline"].map((source) => ({ capability, source })),
  ),
)("submits unchanged $source workflow content for $capability", async ({ capability, source }) => {
  const kind = capability === "music" ? "audio" : capability === "video" ? "videos" : "images";
  fetchMock
    .mockResolvedValueOnce({ response: Response.json({ prompt_id: "job" }), release: vi.fn() })
    .mockResolvedValueOnce({
      response: Response.json({
        job: { outputs: { "9": { [kind]: [{ filename: "asset.png" }] } } },
      }),
      release: vi.fn(),
    })
    .mockResolvedValueOnce({
      response: new Response("asset", { headers: { "content-type": "application/octet-stream" } }),
      release: vi.fn(),
    });
  await withTempDir("comfy-workflow-input-", async (dir) => {
    const workflowPath = path.join(dir, "workflow.json");
    await fs.writeFile(
      workflowPath,
      `${source === "bom" ? "\uFEFF" : ""}${JSON.stringify(workflow)}`,
    );
    await generate(capability, source === "inline" ? { workflow } : { workflowPath });
    const body = fetchMock.mock.calls[0]?.[0].init.body;
    expect(JSON.parse(body)).toMatchObject({
      prompt: { ...workflow, "6": { inputs: { text: "a lobster" } } },
    });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(workflow["6"].inputs.text).toBe("");
  });
});

it.each([
  "[]",
  "{",
  `\uFEFF\uFEFF${JSON.stringify(workflow)}`,
  ` \uFEFF${JSON.stringify(workflow)}`,
  JSON.stringify(workflow).replace("{", "{\uFEFF"),
])("keeps invalid workflow input rejected before submission: %j", async (text) => {
  await withTempDir("comfy-workflow-invalid-", async (dir) => {
    const workflowPath = path.join(dir, "workflow.json");
    await fs.writeFile(workflowPath, text);
    await expect(generate("image", { workflowPath })).rejects.toThrow();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
