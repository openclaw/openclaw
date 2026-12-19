import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type {
  VideoGenerationProvider,
  VideoGenerationRequest,
} from "../video-generation/provider-types.js";
import { runCapability } from "./capability-cli.test-harness.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const OMNI = "google/gemini-omni-1.2-flash";

const mocks = await vi.hoisted(async () => ({
  runtime: (await import("./test-runtime-mock.js")).createInertRuntime(vi),
  cfg: {} as OpenClawConfig,
  providers: [] as VideoGenerationProvider[],
}));

vi.mock("../runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../runtime.js")>()),
  defaultRuntime: mocks.runtime,
  writeRuntimeJson: (runtime: { writeJson: (value: unknown) => void }, value: unknown) =>
    runtime.writeJson(value),
}));

// mock-isolation: The CLI reads fixture config instead of host config and account secrets.
vi.mock("./capability-cli/shared.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./capability-cli/shared.js")>()),
  resolveLocalCapabilityAgent: async () => ({
    cfg: mocks.cfg,
    agentId: "main",
    agentDir: "/tmp/agent-main",
  }),
}));

// mock-isolation: Synthetic providers replace plugin loading; candidate selection stays real.
vi.mock("../plugins/capability-provider-acquisition.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../plugins/capability-provider-acquisition.js")>()),
  withAcquiredPluginCapabilityProviders: async (
    _params: unknown,
    run: (providers: VideoGenerationProvider[], queries: unknown) => unknown,
  ) => await run(mocks.providers, {}),
}));

type Submission = { provider: string; model: string };

function videoProvider(
  id: string,
  submissions: Submission[],
  options: { defaultModel?: string; models: string[]; fail?: string },
): VideoGenerationProvider {
  return {
    id,
    ...(options.defaultModel ? { defaultModel: options.defaultModel } : {}),
    models: options.models,
    capabilities: { generate: { maxVideos: 1 } },
    isConfiguredAsync: async () => true,
    async generateVideo(req: VideoGenerationRequest) {
      if (req.model.startsWith("veo-")) {
        throw new Error(`${req.model} is retired; select ${OMNI}`);
      }
      submissions.push({ provider: id, model: req.model });
      if (options.fail) {
        throw new Error(options.fail);
      }
      return { videos: [{ buffer: Buffer.from(`${id}-video`), mimeType: "video/mp4" }] };
    },
  };
}

describe("capability cli video model selection", () => {
  let submissions: Submission[];

  beforeEach(() => {
    vi.clearAllMocks();
    submissions = [];
    mocks.providers = [
      videoProvider("acme", submissions, {
        defaultModel: "acme-video",
        models: ["acme-video", "studio/acme-video"],
        fail: "acme quota exhausted",
      }),
      videoProvider("google", submissions, {
        defaultModel: "gemini-omni-1.2-flash",
        models: ["gemini-omni-1.2-flash"],
      }),
    ];
  });

  async function generate(cfg: OpenClawConfig, ...args: string[]) {
    mocks.cfg = cfg;
    const output = path.join(tempDirs.make("openclaw-video-selection-"), "out.mp4");
    await runCapability(
      "video",
      "generate",
      "--prompt",
      "friendly lobster",
      "--output",
      output,
      ...args,
      "--json",
    );
    return output;
  }

  function errors(): string {
    return mocks.runtime.error.mock.calls.flat().map(String).join("\n");
  }

  it.each([
    ["object", { primary: "acme/acme-video" }],
    ["string", "acme/acme-video"],
    ["model name", "acme-video"],
  ] as const)("keeps a configured non-Google %s primary away from Google", async (_form, video) => {
    await expect(
      generate({ agents: { defaults: { mediaModels: { video } } } } as OpenClawConfig),
    ).rejects.toThrow("exit 1");

    expect(errors()).toContain("acme quota exhausted");
    expect(submissions).toEqual([{ provider: "acme", model: "acme-video" }]);
  });

  it("requires a provider for a shared saved model name before submission", async () => {
    mocks.providers.push(videoProvider("other", submissions, { models: ["acme-video"] }));
    await expect(
      generate({ agents: { defaults: { mediaModels: { video: "acme-video" } } } }),
    ).rejects.toThrow("exit 1");
    expect(errors()).toContain("acme/acme-video or other/acme-video");
    expect(submissions).toEqual([]);
  });

  it("does not replace an unknown saved model with a credentialed provider", async () => {
    await expect(
      generate({ agents: { defaults: { mediaModels: { video: "missing-model" } } } }),
    ).rejects.toThrow("exit 1");
    expect(errors()).toContain("Unknown configured model: missing-model");
    expect(errors()).toContain("provider/model");
    expect(submissions).toEqual([]);
  });

  it("does not move a configured retired Veo primary to Omni", async () => {
    await expect(
      generate({
        agents: {
          defaults: { mediaModels: { video: { primary: "google/veo-3.1-generate-preview" } } },
        },
      }),
    ).rejects.toThrow("exit 1");

    expect(errors()).toContain("veo-3.1-generate-preview is retired");
    expect(submissions).toEqual([]);
  });

  it.each([
    ["acme/acme-video", OMNI, "acme-video"],
    ["acme-video", "gemini-omni-1.2-flash", "acme-video"],
    ["studio/acme-video", OMNI, "studio/acme-video"],
  ])("tries %s before configured fallback %s", async (primary, fallback, expectedModel) => {
    const output = await generate({
      agents: {
        defaults: { mediaModels: { video: { primary, fallbacks: [fallback] } } },
      },
    });

    expect(submissions).toEqual([
      { provider: "acme", model: expectedModel },
      { provider: "google", model: "gemini-omni-1.2-flash" },
    ]);
    expect(mocks.runtime.writeJson.mock.calls[0]?.[0]).toMatchObject({ provider: "google" });
    await expect(fs.readFile(output, "utf8")).resolves.toBe("google-video");
  });

  it.each([
    ["no video config", {}],
    [
      "timeout-only video config",
      { agents: { defaults: { mediaModels: { video: { timeoutMs: 60_000 } } } } },
    ],
  ] as const)("auto-selects credentialed providers with %s", async (_label, cfg) => {
    await generate(cfg as OpenClawConfig);

    expect(submissions).toEqual([
      { provider: "acme", model: "acme-video" },
      { provider: "google", model: "gemini-omni-1.2-flash" },
    ]);
  });

  it("passes a 4K video resolution through to the selected provider", async () => {
    const google = videoProvider("google", submissions, { models: ["gemini-omni-1.2-flash"] });
    google.capabilities.generate = { maxVideos: 1, supportsResolution: true, resolutions: ["4K"] };
    const submit = vi.spyOn(google, "generateVideo");
    mocks.providers = [google];

    await generate({}, "--model", OMNI, "--resolution", "4k");

    expect(submit).toHaveBeenCalledWith(expect.objectContaining({ resolution: "4K" }));
  });

  it("keeps an explicit non-Google --model single-candidate", async () => {
    await expect(generate({}, "--model", "acme/acme-video")).rejects.toThrow("exit 1");

    expect(errors()).toContain("acme quota exhausted");
    expect(submissions).toEqual([{ provider: "acme", model: "acme-video" }]);
  });
});
