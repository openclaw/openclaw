import { writeFile } from "node:fs/promises";
import path from "node:path";
import { Command } from "commander";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resolveRemoteEmbeddingBearerClient } from "../../../packages/memory-host-sdk/src/host/embeddings-remote-client.js";
import { createSolidPngBuffer } from "../../../test/helpers/image-fixtures.js";
import { resolveAgentDir } from "../../agents/agent-scope-config.js";
import { resolveApiKeyForProviderCore } from "../../agents/model-auth.js";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import * as image from "../../image-generation/runtime.js";
import * as imageRuntime from "../../media-understanding/image-runtime.js";
import * as mediaRegistry from "../../media-understanding/provider-registry.js";
import * as media from "../../media-understanding/runtime.js";
import * as memory from "../../plugin-sdk/memory-core-bundled-runtime.js";
import { defaultRuntime } from "../../runtime.js";
import { clearSecretsRuntimeSnapshotState } from "../../secrets/runtime-state.js";
import { setupSecretsRuntimeSnapshotTestHooks } from "../../secrets/runtime.test-support.ts";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import * as video from "../../video-generation/runtime.js";
import { registerCapabilityCli } from "../capability-cli.js";
import * as commandSecretRequest from "../command-secret-gateway-request.js";
import { runWithLocalStateOwner } from "../local-state-owner.js";
import { listUnderstandingProviders } from "./media-providers.js";

setupSecretsRuntimeSnapshotTestHooks();

type ProviderEgressParams = { cfg?: OpenClawConfig; config?: OpenClawConfig; agentDir?: string };

const auth: Array<{ source?: string; apiKey?: string }> = [];
const provider = "customacct";

// Resolve real saved-account auth at each mocked provider's egress boundary.
function withEgressAuth<T>(result: T) {
  return vi.fn(async (params: ProviderEgressParams) => {
    const { source, apiKey } = await resolveApiKeyForProviderCore({
      provider,
      cfg: params.cfg ?? params.config,
      agentDir: params.agentDir,
    });
    auth.push({ source, apiKey });
    return result;
  });
}

beforeEach(() => {
  vi.spyOn(defaultRuntime, "writeJson").mockImplementation(() => {});
  const generated = { provider, model: "test-model", attempts: [], ignoredOverrides: [] };
  vi.spyOn(image, "generateImage").mockImplementation(withEgressAuth({ ...generated, images: [] }));
  vi.spyOn(video, "generateVideo").mockImplementation(withEgressAuth({ ...generated, videos: [] }));
  for (const method of ["describeImageFile", "describeVideoFile", "transcribeAudioFile"] as const) {
    vi.spyOn(media, method).mockImplementation(withEgressAuth({ text: "synthetic-ok" }));
  }
  vi.spyOn(memory, "createEmbeddingProvider").mockImplementation(
    withEgressAuth<Awaited<ReturnType<typeof memory.createEmbeddingProvider>>>({
      requestedProvider: "customacct",
      provider: {
        id: "customacct",
        model: "test-model",
        embed: async () => [0.5],
        embedBatch: async (inputs) => inputs.map(() => [0.5]),
      },
    }),
  );
});
afterEach(() => vi.restoreAllMocks());

vi.mock("../cli-utils.js", () => ({
  runCommandWithRuntime: vi.fn(async (_runtime: unknown, run: () => Promise<void>) => await run()),
}));

const envKey = "OPENCLAW_TEST_CAPABILITY_ACCOUNT_KEY";
const apiKey = "synthetic-capability-account-key"; // pragma: allowlist secret

it("offline memory embeddings use the saved reference, not the ambient provider key", async () =>
  withOpenClawTestState(
    { env: { [envKey]: apiKey, OPENAI_API_KEY: "other-fixture-key" } },
    async (state) => {
      await state.writeAuthProfiles({
        version: 1,
        profiles: {
          "openai:saved": {
            type: "api_key",
            provider: "openai",
            keyRef: { source: "env", provider: "default", id: envKey },
          },
        },
      });
      await runWithLocalStateOwner({
        method: "memory.cli",
        params: {},
        target: "memory stores",
        runLocal: async () => {
          const options = {
            config: {},
            agentDir: resolveAgentDir({}, "main"),
            model: "text-embedding-3-small",
          };
          const client = () =>
            resolveRemoteEmbeddingBearerClient({
              provider: "openai",
              capability: "embedding",
              defaultBaseUrl: "https://api.openai.com/v1",
              options,
            });
          expect((await client()).headers.Authorization).toBe(`Bearer ${apiKey}`);
          delete process.env[envKey];
          await expect(client()).rejects.toMatchObject({ code: "SECRET_SURFACE_UNAVAILABLE" });
        },
      });
    },
  ));

async function runLocalCapability(argv: string[], agent = "ops"): Promise<void> {
  const capability = new Command();
  const args = ["infer", ...argv, "--agent", agent, "--json"];
  await registerCapabilityCli(capability, ["node", "openclaw", ...args]);
  await capability.parseAsync(args, { from: "user" });
}

it("authenticates the default image model without requiring an unused model's secret", async () =>
  withOpenClawTestState({ env: { [envKey]: apiKey } }, async (state) => {
    vi.mocked(media.describeImageFile).mockRestore();
    const describe = vi
      .spyOn(imageRuntime, "describeImageWithModel")
      .mockResolvedValue({ text: "image received", model: "vision" });
    const model = (id: string, secretId: string) => ({
      provider: "ollama",
      model: id,
      capabilities: ["image" as const],
      baseUrl: "http://127.0.0.1:11434",
      request: {
        headers: { "X-Vision": { source: "env" as const, provider: "default", id: secretId } },
        auth: {
          mode: "authorization-bearer" as const,
          token: { source: "env" as const, provider: "default", id: secretId },
        },
      },
    });
    const cfg: OpenClawConfig = {
      agents: { entries: { ops: { agentDir: state.agentDir("ops") } } },
      tools: {
        media: { models: [model("vision", envKey), model("unused", "UNSET_IMAGE_TEST_HEADER")] },
      },
    };
    setRuntimeConfigSnapshot(structuredClone(cfg), structuredClone(cfg));
    const file = path.join(state.workspaceDir, "input.png");
    await writeFile(file, createSolidPngBuffer(2, 2, { r: 10, g: 20, b: 30 }));
    await runLocalCapability(["image", "describe", "--file", file]);
    expect(describe).toHaveBeenCalledWith(
      expect.objectContaining({
        model: "vision",
        requestEndpoint: {
          baseUrl: "http://127.0.0.1:11434",
          headers: { Authorization: `Bearer ${apiKey}`, "X-Vision": apiKey },
        },
      }),
    );
  }));

it("uses the selected Deepgram proxy bearer for transcription and readiness", async () =>
  withOpenClawTestState(
    {
      env: {
        [envKey]: apiKey,
        UNSET_AUDIO_TEST_TOKEN: undefined,
        GATEWAY_ONLY_AUDIO_FIXTURE: undefined,
        DEEPGRAM_API_KEY: undefined,
      },
    },
    async (state) => {
      const audioModel = (name: string, id: string) => ({
        provider: "deepgram",
        model: name,
        capabilities: ["audio" as const],
        baseUrl: "https://proxy.example/v1",
        request: {
          auth: {
            mode: "authorization-bearer" as const,
            token: { source: "env" as const, provider: "default", id },
          },
        },
      });
      const nova = audioModel("nova-3", envKey);
      vi.mocked(media.transcribeAudioFile).mockRestore();
      const gateway = vi
        .spyOn(commandSecretRequest, "callGatewaySecretsResolve")
        .mockImplementation(async ({ targetIds, allowedPaths }) => {
          const pathSegments = ["tools", "media", "models", "1", "request", "auth", "token"];
          if (
            targetIds.size === 1 &&
            targetIds.has("tools.media.models[].request.auth.token") &&
            allowedPaths?.has("tools.media.models[1].request.auth.token")
          ) {
            return { assignments: [{ pathSegments, value: apiKey }] };
          }
          throw new Error("Unsupported target in fixture Gateway");
        });
      vi.spyOn(mediaRegistry, "buildMediaUnderstandingRegistry").mockReturnValue(
        new Map([
          [
            "deepgram",
            {
              id: "deepgram",
              capabilities: ["audio"],
              defaultModels: { audio: "nova-3" },
              transcribeAudio: async ({ model, request }) => {
                expect(model).toBe("nova-3");
                expect(request?.auth).toEqual({ mode: "authorization-bearer", token: apiKey });
                return { text: "fixture transcript", model };
              },
            },
          ],
        ]),
      );
      const file = path.join(state.workspaceDir, "input.wav");
      await writeFile(file, Buffer.alloc(4096));
      const deepgram = { baseUrl: nova.baseUrl, request: nova.request, models: [] };
      const pinned = {
        models: [
          audioModel("unused", "UNSET_AUDIO_TEST_TOKEN"),
          audioModel(nova.model, "GATEWAY_ONLY_AUDIO_FIXTURE"),
        ],
      };
      const automatic = { audio: { enabled: true } };
      const capability = {
        audio: { baseUrl: "https://proxy.example/default", request: nova.request },
        models: [{ provider: "deepgram", model: nova.model, baseUrl: nova.baseUrl }],
      };
      for (const settings of [pinned, automatic, capability]) {
        gateway.mockClear();
        const cfg: OpenClawConfig = {
          agents: { entries: { ops: { agentDir: state.agentDir("ops") } } },
          tools: { media: settings },
          ...(settings === automatic ? { models: { providers: { deepgram } } } : {}),
        };
        setRuntimeConfigSnapshot(structuredClone(cfg), structuredClone(cfg));
        await runLocalCapability([
          "audio",
          "transcribe",
          "--file",
          file,
          ...(settings === automatic ? [] : ["--model", "deepgram/nova-3"]),
        ]);
        expect(vi.mocked(defaultRuntime.writeJson).mock.lastCall?.[0]).toMatchObject({
          outputs: [{ text: "fixture transcript" }],
        });
        expect(await listUnderstandingProviders("audio", cfg, "ops")).toMatchObject([
          { id: "deepgram", available: true, selected: true },
        ]);
        if (settings !== pinned) {
          expect(gateway).not.toHaveBeenCalled();
        }
      }
      const disabled = {
        models: { providers: { deepgram } },
        tools: { media: { audio: { enabled: false } } },
      };
      expect(await listUnderstandingProviders("audio", disabled, "ops")).toMatchObject([
        { id: "deepgram", available: false, selected: false },
      ]);
    },
  ));

it.each([
  ["image", "generate", "--prompt", "a red square"],
  ["image", "describe", "--file", "input.png"],
  ["embedding", "create", "--text", "hello", "--provider", "customacct"],
  ["audio", "transcribe", "--file", "input.wav"],
  ["video", "generate", "--prompt", "a red square"],
  ["video", "describe", "--file", "input.mp4"],
])("infer %s %s uses only the durable owner’s saved credential", async (...argv) =>
  withOpenClawTestState({ env: { [envKey]: apiKey } }, async (state) => {
    const agentDir = state.agentDir("ops");
    const cfg: OpenClawConfig = {
      agents: { defaults: { workspace: state.workspaceDir }, entries: { ops: { agentDir } } },
    };
    setRuntimeConfigSnapshot(structuredClone(cfg), structuredClone(cfg));
    auth.length = 0;
    await state.writeAuthProfiles(
      {
        version: 1,
        profiles: {
          "customacct:saved": {
            type: "api_key",
            provider: "customacct",
            keyRef: { source: "env", provider: "default", id: envKey },
          },
        },
      },
      "ops",
    );
    await runLocalCapability(argv);
    expect(auth).toEqual([{ source: "profile:customacct:saved", apiKey }]);
    cfg.agents = { ...cfg.agents, entries: { restored: { agentDir } } };
    for (const activeSnapshot of [true, false]) {
      if (!activeSnapshot) {
        clearSecretsRuntimeSnapshotState();
      }
      setRuntimeConfigSnapshot(structuredClone(cfg), structuredClone(cfg));
      await expect(runLocalCapability(argv, "restored")).rejects.toThrow(
        "belongs to agent ops; requested agent restored",
      );
      expect(auth).toHaveLength(1);
    }
  }),
);
