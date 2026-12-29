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
import type { ConfiguredProviderRequest } from "../../config/types.provider-request.js";
import type { SecretInput } from "../../config/types.secrets.js";
import * as image from "../../image-generation/runtime.js";
import * as imageRuntime from "../../media-understanding/image-runtime.js";
import * as mediaRegistry from "../../media-understanding/provider-registry.js";
import type { MediaUnderstandingProvider } from "../../media-understanding/provider-types.js";
import * as media from "../../media-understanding/runtime.js";
import type { VideoDescriptionRequest } from "../../media-understanding/types.js";
import * as memory from "../../plugin-sdk/memory-core-bundled-runtime.js";
import { defaultRuntime } from "../../runtime.js";
import { clearSecretsRuntimeSnapshotState } from "../../secrets/runtime-state.js";
import { setupSecretsRuntimeSnapshotTestHooks } from "../../secrets/runtime.test-support.ts";
import {
  type OpenClawTestState,
  withOpenClawTestState,
} from "../../test-utils/openclaw-test-state.js";
import * as video from "../../video-generation/runtime.js";
import { registerCapabilityCli } from "../capability-cli.js";
import * as commandSecretRequest from "../command-secret-gateway-request.js";
import { runWithLocalStateOwner } from "../local-state-owner.js";
import { listUnderstandingProviders } from "./media-providers.js";

setupSecretsRuntimeSnapshotTestHooks();

type ProviderEgressParams = { cfg?: OpenClawConfig; config?: OpenClawConfig; agentDir?: string };

const auth: Array<{ source?: string; apiKey?: string }> = [];
const provider = "customacct";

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

it.each(["model", "image", "header", "separate", "key", "image-key"])(
  "uses %s auth",
  async (scope) =>
    withOpenClawTestState({ env: { [envKey]: apiKey, UNSET_VISION: undefined } }, async (state) => {
      const named = scope.endsWith("key");
      const imageDefault = scope === "image" || scope === "image-key";
      vi.mocked(media.describeImageFile).mockRestore();
      const requests: Parameters<typeof imageRuntime.describeImageWithModel>[0][] = [];
      vi.spyOn(imageRuntime, "describeImageWithModel").mockImplementation(async (request) => {
        requests.push({
          ...request,
          requestEndpoint: (await request.resolveRequestEndpoint?.()) ?? request.requestEndpoint,
        });
        return { text: "image received", model: "vision" };
      });
      const model = (id: string, secretId: string) => ({
        provider: "ollama",
        model: id,
        capabilities: ["image" as const],
        baseUrl: "http://127.0.0.1:11434",
        request: {
          headers: {
            "X-Vision": { source: "env" as const, provider: "default", id: secretId },
            ...(named ? { Authorization: "Bearer vision-front-proxy" } : {}),
          },
          auth: named
            ? {
                mode: "header" as const,
                headerName: "X-API-Key",
                value: { source: "env" as const, provider: "default", id: secretId },
              }
            : {
                mode: "authorization-bearer" as const,
                token: { source: "env" as const, provider: "default", id: secretId },
              },
        },
      });
      const vision = model("vision", envKey);
      const { baseUrl, request, ...entry } = vision;
      const selected = imageDefault
        ? entry
        : scope === "header"
          ? {
              ...vision,
              request: { headers: { ...request.headers, Authorization: `Bearer ${apiKey}` } },
            }
          : vision;
      const cfg: OpenClawConfig = {
        agents: { entries: { ops: { agentDir: state.agentDir("ops") } } },
        tools: {
          media: {
            models: [selected, model("unused", "UNSET_IMAGE_TEST_HEADER")],
            image: {
              baseUrl: scope === "separate" ? "http://127.0.0.1:11435" : baseUrl,
              request: imageDefault
                ? request
                : {
                    headers: {
                      [named ? "x-api-key" : "Authorization"]: {
                        source: "env",
                        provider: "default",
                        id: "UNSET_VISION",
                      },
                      "x-vision": { source: "env", provider: "default", id: "UNSET_VISION" },
                    },
                    auth: {
                      mode: "authorization-bearer",
                      token: {
                        source: "env",
                        provider: "default",
                        id: "UNSET_VISION",
                      },
                    },
                  },
            },
          },
        },
      };
      setRuntimeConfigSnapshot(structuredClone(cfg), structuredClone(cfg));
      const file = path.join(state.workspaceDir, "input.png");
      await writeFile(file, createSolidPngBuffer(2, 2, { r: 10, g: 20, b: 30 }));
      for (const requested of [undefined, "vision", "vision:latest"]) {
        const override = requested ? ["--model", `ollama/${requested}`] : [];
        await runLocalCapability(["image", "describe", "--file", file, ...override]);
        expect(requests.at(-1)).toEqual(
          expect.objectContaining({
            model: requested ?? "vision",
            requestEndpoint: {
              baseUrl: "http://127.0.0.1:11434",
              headers: {
                ...(named
                  ? { "X-API-Key": apiKey, Authorization: "Bearer vision-front-proxy" }
                  : { Authorization: `Bearer ${apiKey}` }),
                "X-Vision": apiKey,
              },
            },
          }),
        );
      }
    }),
);

it.each(["openai", "image-proxy"])(
  "does not resolve unused named image auth for %s",
  async (providerId) =>
    withOpenClawTestState({ env: { UNSET_VISION: undefined } }, async (state) => {
      const cfg: OpenClawConfig = {
        agents: { entries: { ops: { agentDir: state.agentDir("ops") } } },
        models: {
          providers: {
            [providerId]: {
              api: "openai-completions",
              baseUrl: "https://provider.example.test/v1",
              apiKey: "provider-key",
              models: [
                {
                  id: "vision",
                  name: "vision",
                  reasoning: false,
                  input: ["text", "image"],
                  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                  contextWindow: 8192,
                  maxTokens: 1024,
                },
              ],
            },
          },
        },
        tools: {
          media: {
            image: {
              baseUrl: "https://unused-vision.example.test",
              request: {
                auth: {
                  mode: "header",
                  headerName: "X-API-Key",
                  value: { source: "env", provider: "default", id: "UNSET_VISION" },
                },
              },
            },
            models: [{ provider: providerId, model: "vision", capabilities: ["image"] }],
          },
        },
      };
      setRuntimeConfigSnapshot(structuredClone(cfg), structuredClone(cfg));
      vi.spyOn(imageRuntime, "describeImageWithModel").mockResolvedValue({
        text: "provider image received",
        model: "vision",
      });
      vi.spyOn(mediaRegistry, "buildMediaUnderstandingRegistry").mockReturnValue(
        new Map<string, MediaUnderstandingProvider>([
          [
            providerId,
            {
              id: providerId,
              capabilities: ["image"],
              ...(providerId === "openai"
                ? {
                    describeImage: (
                      request: Parameters<typeof imageRuntime.describeImageWithModel>[0],
                    ) => imageRuntime.describeImageWithModel(request),
                  }
                : {}),
            },
          ],
        ]),
      );
      const file = path.join(state.workspaceDir, "input.png");
      await writeFile(file, createSolidPngBuffer(2, 2, { r: 10, g: 20, b: 30 }));
      await runLocalCapability([
        "image",
        "describe",
        "--file",
        file,
        "--model",
        `${providerId}/vision`,
      ]);
      expect(imageRuntime.describeImageWithModel).toHaveBeenCalledWith(
        expect.objectContaining({ provider: providerId, model: "vision" }),
      );
      expect(vi.mocked(defaultRuntime.writeJson).mock.lastCall?.[0]).toMatchObject({
        ok: true,
        outputs: [{ text: "provider image received" }],
      });
    }),
);

it("lists and transcribes with the Deepgram model's local bearer SecretRef without a native key", async () =>
  withOpenClawTestState(
    { env: { [envKey]: apiKey, DEEPGRAM_API_KEY: undefined, UNSET_AUDIO_TEST_TOKEN: undefined } },
    async (state) => {
      const localRef = { source: "env" as const, provider: "default", id: envKey };
      const audioModel = (name: string, token: SecretInput) => ({
        provider: "deepgram",
        baseUrl: "https://proxy.example/v1",
        model: name,
        capabilities: ["audio" as const],
        request: {
          auth: {
            mode: "authorization-bearer" as const,
            token,
          },
        },
      });
      const cfg: OpenClawConfig = {
        agents: { entries: { ops: { agentDir: state.agentDir("ops") } } },
        tools: {
          media: {
            models: [
              audioModel("unused", { ...localRef, id: "UNSET_AUDIO_TEST_TOKEN" }),
              audioModel("nova-3", localRef),
            ],
          },
        },
      };
      setRuntimeConfigSnapshot(structuredClone(cfg), structuredClone(cfg));
      const gateway = vi
        .spyOn(commandSecretRequest, "callGatewaySecretsResolve")
        .mockRejectedValue(new Error("Offline fixture"));
      vi.spyOn(mediaRegistry, "buildMediaUnderstandingRegistry").mockReturnValue(
        new Map([
          [
            "deepgram",
            {
              id: "deepgram",
              capabilities: ["audio"],
              transcribeAudio: async ({ model, request }) => {
                expect(model).toBe("nova-3");
                expect(request?.auth).toEqual({ mode: "authorization-bearer", token: apiKey });
                return { text: "fixture transcript", model };
              },
            },
          ],
        ]),
      );
      expect(await listUnderstandingProviders("audio", cfg, "ops")).toMatchObject([
        { id: "deepgram", available: true, selected: true },
      ]);
      const file = path.join(state.workspaceDir, "input.wav");
      await writeFile(file, Buffer.alloc(4096));
      const transcribe = () =>
        runLocalCapability(["audio", "transcribe", "--file", file, "--model", "deepgram/nova-3"]);
      await transcribe();
      expect(vi.mocked(defaultRuntime.writeJson).mock.lastCall?.[0]).toEqual(
        expect.objectContaining({
          ok: true,
          outputs: [{ path: file, text: "fixture transcript", kind: "audio.transcription" }],
        }),
      );

      gateway.mockResolvedValue({
        assignments: [
          {
            pathSegments: ["tools", "media", "models", "1", "request", "auth", "token"],
            value: apiKey,
          },
        ],
      });
      await transcribe();
      expect(await listUnderstandingProviders("audio", cfg, "ops")).toMatchObject([
        { id: "deepgram", available: true, selected: true },
      ]);

      delete process.env[envKey];
      await expect(transcribe()).rejects.toThrow(/No API key found for provider "deepgram"/);

      const disabled = {
        tools: { media: { audio: { enabled: false }, models: [audioModel("nova-3", apiKey)] } },
      };
      expect(await listUnderstandingProviders("audio", disabled, "ops")).toMatchObject([
        { id: "deepgram", available: false, selected: false },
      ]);
    },
  ));

type OfflineMedia = "audio" | "video";

async function prepareOfflineMedia(
  state: OpenClawTestState,
  capability: OfflineMedia,
  cfg: OpenClawConfig,
  fixture: MediaUnderstandingProvider,
) {
  setRuntimeConfigSnapshot(structuredClone(cfg), structuredClone(cfg));
  vi.spyOn(commandSecretRequest, "callGatewaySecretsResolve").mockRejectedValue(
    new Error("Offline fixture"),
  );
  vi.spyOn(mediaRegistry, "buildMediaUnderstandingRegistry").mockReturnValue(
    new Map([[fixture.id, fixture]]),
  );
  const audio = capability === "audio";
  const file = path.join(state.workspaceDir, audio ? "input.wav" : "input.mp4");
  await writeFile(file, Buffer.alloc(4096));
  const run = (override: string[]) =>
    runLocalCapability([
      capability,
      audio ? "transcribe" : "describe",
      "--file",
      file,
      ...override,
    ]);
  return { file, run };
}

it.each([
  ["audio", "literal"],
  ["audio", "ref"],
  ["video", "literal"],
  ["video", "ref"],
] as const)("resolves %s secrets with a %s header", async (capability, header) =>
  withOpenClawTestState(
    { env: { [envKey]: apiKey, UNSET_MEDIA_TEST_TOKEN: undefined } },
    async (state) => {
      const audio = capability === "audio";
      const mediaProvider = audio ? "openai" : "google";
      vi.mocked(audio ? media.transcribeAudioFile : media.describeVideoFile).mockRestore();
      const model = (name: string, id: string) => ({
        provider: mediaProvider,
        model: name,
        capabilities: [capability],
        request: {
          tls: {},
          headers: {
            Authorization: {
              source: "env" as const,
              provider: "default",
              id: "UNSET_MEDIA_TEST_TOKEN",
            },
            "X-Empty": "   ",
            "x-proxy-key": "stale-model-header",
            "X-Proxy-Key":
              header === "literal" ? apiKey : { source: "env" as const, provider: "default", id },
          },
          auth:
            header === "literal"
              ? { mode: "header" as const, headerName: "X-Auth-Key", value: apiKey }
              : {
                  mode: "authorization-bearer" as const,
                  token: { source: "env" as const, provider: "default", id },
                },
        },
      });
      const cfg: OpenClawConfig = {
        agents: { entries: { ops: { agentDir: state.agentDir("ops") } } },
        models: {
          providers: {
            [mediaProvider]: {
              baseUrl: "https://proxy.example",
              apiKey: "fixture-provider-key",
              models: [],
            },
          },
        },
        tools: {
          media: {
            [capability]: {
              request: {
                tls: { ca: "fixture-section-ca" },
                headers: {
                  authorization: {
                    source: "env",
                    provider: "default",
                    id: "UNSET_MEDIA_TEST_TOKEN",
                  },
                  "x-empty": {
                    source: "env",
                    provider: "default",
                    id: "UNSET_MEDIA_TEST_TOKEN",
                  },
                  "x-proxy-key": {
                    source: "env",
                    provider: "default",
                    id: "UNSET_MEDIA_TEST_TOKEN",
                  },
                  "X-Inherited": { source: "env", provider: "default", id: envKey },
                },
                auth: {
                  mode: "authorization-bearer",
                  token: { source: "env", provider: "default", id: "UNSET_MEDIA_TEST_TOKEN" },
                },
              },
            },
            models: [model("selected", envKey), model("unused", "UNSET_MEDIA_TEST_TOKEN")],
          },
        },
      };
      const understand = async ({ request }: VideoDescriptionRequest) => {
        expect(request?.headers).toEqual({ "X-Proxy-Key": apiKey, "X-Inherited": apiKey });
        expect(request?.auth).toEqual(
          header === "literal"
            ? { mode: "header", headerName: "X-Auth-Key", value: apiKey }
            : { mode: "authorization-bearer", token: apiKey },
        );
        expect(request?.tls).toEqual({ ca: "fixture-section-ca" });
        return { text: "fixture media text" };
      };
      const { file, run } = await prepareOfflineMedia(state, capability, cfg, {
        id: mediaProvider,
        capabilities: [capability],
        transcribeAudio: understand,
        describeVideo: understand,
      });
      for (const override of [[], ["--model", `${mediaProvider}/selected`]]) {
        await run(override);
        expect(vi.mocked(defaultRuntime.writeJson).mock.lastCall?.[0]).toEqual(
          expect.objectContaining({
            ok: true,
            model: "selected",
            outputs: [
              {
                path: file,
                text: "fixture media text",
                kind: audio ? "audio.transcription" : "video.description",
              },
            ],
          }),
        );
      }
    },
  ),
);

async function checkOfflineMediaAuth(
  state: OpenClawTestState,
  capability: OfflineMedia,
  options: {
    section?: ConfiguredProviderRequest;
    model?: ConfiguredProviderRequest;
    check: (resolvedAuth: NonNullable<VideoDescriptionRequest["request"]>["auth"]) => void;
    sectionBearer?: boolean;
  },
) {
  const audio = capability === "audio";
  const mediaProvider = audio ? "deepgram" : "moonshot";
  const model = audio ? "nova-3" : "moonshot-video";
  const baseUrl = "https://proxy.example/v1";
  const cfg: OpenClawConfig = {
    agents: { entries: { ops: { agentDir: state.agentDir("ops") } } },
    models: {
      providers: { [mediaProvider]: { baseUrl, apiKey: "literal-provider-key", models: [] } },
    },
    tools: {
      media: {
        ...(options.section ? { [capability]: { request: options.section } } : {}),
        models: [
          {
            provider: mediaProvider,
            baseUrl,
            model,
            capabilities: [capability],
            ...(options.model ? { request: options.model } : {}),
          },
        ],
      },
    },
  };
  const text = options.sectionBearer
    ? audio
      ? "fixture transcript"
      : "fixture description"
    : "fixture media text";
  const ran = vi.fn(async () => ({ text, model }));
  const makeRunner =
    () =>
    async ({ request }: VideoDescriptionRequest) => {
      options.check(request?.auth);
      return ran();
    };
  const { run } = await prepareOfflineMedia(state, capability, cfg, {
    id: mediaProvider,
    capabilities: [capability],
    ...(!options.sectionBearer || audio ? { transcribeAudio: makeRunner() } : {}),
    ...(!options.sectionBearer || !audio ? { describeVideo: makeRunner() } : {}),
  });
  await run(["--model", `${mediaProvider}/${model}`]);
  expect(ran).toHaveBeenCalled();
}

function checkSectionBearer(state: OpenClawTestState, capability: OfflineMedia) {
  return checkOfflineMediaAuth(state, capability, {
    sectionBearer: true,
    section: {
      auth: {
        mode: "authorization-bearer",
        token: { source: "env", provider: "default", id: envKey },
      },
    },
    check: (resolvedAuth) =>
      expect(resolvedAuth).toEqual({ mode: "authorization-bearer", token: apiKey }),
  });
}

it("resolves audio section request bearer SecretRef for infer audio transcribe", async () =>
  withOpenClawTestState({ env: { [envKey]: apiKey, DEEPGRAM_API_KEY: undefined } }, (state) =>
    checkSectionBearer(state, "audio"),
  ));

it("resolves video section request bearer SecretRef for infer video describe", async () =>
  withOpenClawTestState({ env: { [envKey]: apiKey } }, (state) =>
    checkSectionBearer(state, "video"),
  ));

it.each([
  ["audio", "section"],
  ["audio", "model"],
  ["video", "section"],
  ["video", "model"],
] as const)(
  "resolves %s header-mode auth.value SecretRef on the %s request without a gateway",
  async (capability, place) =>
    withOpenClawTestState({ env: { [envKey]: apiKey } }, (state) => {
      const request = {
        auth: {
          mode: "header" as const,
          headerName: "X-Auth-Key",
          value: { source: "env" as const, provider: "default", id: envKey },
        },
      };
      return checkOfflineMediaAuth(state, capability, {
        ...(place === "model" ? { model: request } : { section: request }),
        check: (resolvedAuth) =>
          expect(resolvedAuth).toEqual({ mode: "header", headerName: "X-Auth-Key", value: apiKey }),
      });
    }),
);

it.each([["audio"], ["video"]] as const)(
  "skips the discarded %s section header SecretRef when the selected model overrides auth",
  async (capability) =>
    withOpenClawTestState({ env: { [envKey]: apiKey } }, (state) => {
      const unsetSectionRef: SecretInput = {
        source: "env",
        provider: "default",
        id: `${envKey}_UNSET_SECTION`,
      };
      return checkOfflineMediaAuth(state, capability, {
        section: { auth: { mode: "header", headerName: "X-Auth-Key", value: unsetSectionRef } },
        model: { auth: { mode: "authorization-bearer", token: "literal-model-token" } },
        check: (resolvedAuth) =>
          expect(resolvedAuth).toMatchObject({
            mode: "authorization-bearer",
            token: "literal-model-token",
          }),
      });
    }),
);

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
